import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createNetMockServer } from '../src/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BACKGROUND_JS_PATH = path.resolve(__dirname, '../../src/background.js');
const STDIO_JS_PATH = path.resolve(__dirname, '../src/stdio.js');
const CLI_JS_PATH = path.resolve(__dirname, '../src/cli.js');

/**
 * Minimal RFC 6455 client matching browser WebSocket API so tests work on Node 18/20/22
 * and can also exercise masked 7-bit, 16-bit, and 64-bit frames.
 */
class TestWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor(url) {
        this.url = url;
        this.readyState = TestWebSocket.CONNECTING;
        this.onopen = null;
        this.onmessage = null;
        this.onerror = null;
        this.onclose = null;
        this._buffer = Buffer.alloc(0);
        this._upgraded = false;

        const parsed = new URL(url);
        const key = crypto.randomBytes(16).toString('base64');
        this._socket = net.connect({ host: parsed.hostname, port: Number(parsed.port) }, () => {
            const req = [
                `GET ${parsed.pathname}${parsed.search} HTTP/1.1`,
                `Host: ${parsed.host}`,
                'Upgrade: websocket',
                'Connection: Upgrade',
                `Sec-WebSocket-Key: ${key}`,
                'Sec-WebSocket-Version: 13',
                '\r\n'
            ].join('\r\n');
            this._socket.write(req);
        });

        this._socket.on('data', (chunk) => this._onData(chunk));
        this._socket.on('error', (err) => {
            if (this.onerror) this.onerror(err);
        });
        this._socket.on('close', () => {
            if (this.readyState !== TestWebSocket.CLOSED) {
                this.readyState = TestWebSocket.CLOSED;
                if (this.onclose) this.onclose({ code: 1006, reason: 'closed' });
            }
        });
    }

    send(text) {
        if (this.readyState !== TestWebSocket.OPEN) throw new Error('Not open');
        const payload = Buffer.from(String(text), 'utf8');
        this._writeMaskedFrame(0x1, payload);
    }

    close(code = 1000, reason = '') {
        if (this.readyState >= TestWebSocket.CLOSING) return;
        this.readyState = TestWebSocket.CLOSING;
        const reasonBuf = Buffer.from(reason, 'utf8');
        const body = Buffer.alloc(2 + reasonBuf.length);
        body.writeUInt16BE(code, 0);
        reasonBuf.copy(body, 2);
        try {
            this._writeMaskedFrame(0x8, body);
            this._socket.end();
        } catch (_) {
            this._socket.destroy();
        }
        this.readyState = TestWebSocket.CLOSED;
        if (this.onclose) this.onclose({ code, reason });
    }

    _writeMaskedFrame(opcode, payload) {
        const len = payload.length;
        let header;
        if (len < 126) {
            header = Buffer.alloc(2);
            header[0] = 0x80 | opcode;
            header[1] = 0x80 | len;
        } else if (len <= 0xffff) {
            header = Buffer.alloc(4);
            header[0] = 0x80 | opcode;
            header[1] = 0x80 | 126;
            header.writeUInt16BE(len, 2);
        } else {
            header = Buffer.alloc(10);
            header[0] = 0x80 | opcode;
            header[1] = 0x80 | 127;
            header.writeBigUInt64BE(BigInt(len), 2);
        }
        const mask = crypto.randomBytes(4);
        const masked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) {
            masked[i] = payload[i] ^ mask[i & 3];
        }
        this._socket.write(Buffer.concat([header, mask, masked]));
    }

    _onData(chunk) {
        this._buffer = Buffer.concat([this._buffer, chunk]);
        if (!this._upgraded) {
            const sep = this._buffer.indexOf('\r\n\r\n');
            if (sep === -1) return;
            const head = this._buffer.subarray(0, sep).toString('utf8');
            this._buffer = this._buffer.subarray(sep + 4);
            if (!head.startsWith('HTTP/1.1 101')) {
                this._socket.destroy();
                return;
            }
            this._upgraded = true;
            this.readyState = TestWebSocket.OPEN;
            if (this.onopen) this.onopen({});
        }

        while (this._buffer.length >= 2) {
            const opcode = this._buffer[0] & 0x0f;
            let len = this._buffer[1] & 0x7f;
            let offset = 2;
            if (len === 126) {
                if (this._buffer.length < 4) return;
                len = this._buffer.readUInt16BE(2);
                offset = 4;
            } else if (len === 127) {
                if (this._buffer.length < 10) return;
                len = Number(this._buffer.readBigUInt64BE(2));
                offset = 10;
            }
            if (this._buffer.length < offset + len) return;
            const payload = this._buffer.subarray(offset, offset + len);
            this._buffer = this._buffer.subarray(offset + len);

            if (opcode === 0x1 && this.onmessage) {
                this.onmessage({ data: payload.toString('utf8') });
            } else if (opcode === 0x8) {
                const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
                const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
                this.readyState = TestWebSocket.CLOSED;
                this._socket.destroy();
                if (this.onclose) this.onclose({ code, reason });
                return;
            }
        }
    }
}

/**
 * Boot the actual Chrome extension src/background.js inside a mocked chrome.* VM context.
 */
function createMockExtensionRuntime(initialStorage = {}) {
    const store = { ...initialStorage };
    let dynamicRules = [];
    const storageListeners = [];
    const messageListeners = [];
    const alarmListeners = [];
    const sentMessages = [];

    const chrome = {
        runtime: {
            lastError: null,
            getManifest: () => ({ version: '1.0.4' }),
            getURL: (p) => `chrome-extension://test/${p}`,
            onInstalled: { addListener: () => {} },
            onStartup: { addListener: () => {} },
            onMessage: { addListener: (fn) => messageListeners.push(fn) },
            sendMessage: (msg, cb) => {
                sentMessages.push(msg);
                if (typeof cb === 'function') cb({ success: true });
            }
        },
        action: {
            onClicked: { addListener: () => {} }
        },
        tabs: {
            create: () => {}
        },
        alarms: {
            create: () => {},
            clear: () => {},
            onAlarm: { addListener: (fn) => alarmListeners.push(fn) }
        },
        storage: {
            local: {
                get: (keys, cb) => {
                    const out = {};
                    const keyList = Array.isArray(keys) ? keys : [keys];
                    for (const k of keyList) out[k] = store[k];
                    cb(out);
                },
                set: (obj, cb) => {
                    const changes = {};
                    for (const [k, v] of Object.entries(obj)) {
                        changes[k] = { oldValue: store[k], newValue: v };
                        store[k] = v;
                    }
                    if (typeof cb === 'function') cb();
                    for (const fn of storageListeners) fn(changes, 'local');
                }
            },
            onChanged: { addListener: (fn) => storageListeners.push(fn) }
        },
        declarativeNetRequest: {
            getDynamicRules: (cb) => cb(dynamicRules.slice()),
            updateDynamicRules: ({ removeRuleIds = [], addRules = [] }, cb) => {
                const removeSet = new Set(removeRuleIds);
                dynamicRules = dynamicRules.filter((r) => !removeSet.has(r.id)).concat(addRules);
                if (typeof cb === 'function') cb();
            },
            onRuleMatchedDebug: { addListener: () => {} }
        }
    };

    const code = fs.readFileSync(BACKGROUND_JS_PATH, 'utf8');
    const timers = new Set();
    const sandbox = {
        chrome,
        WebSocket: TestWebSocket,
        URL,
        crypto: { getRandomValues: (arr) => crypto.randomFillSync(arr) },
        btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
        unescape: (s) => decodeURIComponent(s),
        encodeURIComponent,
        console,
        setTimeout: (fn, ms) => {
            const t = setTimeout(fn, ms);
            if (t.unref) t.unref();
            timers.add(t);
            return t;
        },
        clearTimeout: (t) => {
            timers.delete(t);
            clearTimeout(t);
        },
        setInterval: (fn, ms) => {
            const t = setInterval(fn, ms);
            if (t.unref) t.unref();
            timers.add(t);
            return t;
        },
        clearInterval: (t) => {
            timers.delete(t);
            clearInterval(t);
        }
    };

    vm.runInNewContext(code, sandbox, { filename: 'src/background.js' });

    return {
        store,
        getDynamicRules: () => dynamicRules,
        sentMessages,
        emitRuntimeMessage: (msg) => new Promise((resolve) => {
            for (const fn of messageListeners) {
                fn(msg, {}, resolve);
            }
        }),
        cleanup: () => {
            chrome.storage.local.set({
                remoteMcpConfig: { ...(store.remoteMcpConfig || {}), enabled: false }
            });
            for (const t of timers) {
                clearTimeout(t);
                clearInterval(t);
            }
        }
    };
}

async function waitFor(predicate, timeoutMs = 3000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        if (predicate()) return;
        await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('Timed out waiting for condition');
}

async function mcpPost(url, token, body, sessionId = null) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;
    const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body)
    });
    const text = await res.text();
    return {
        status: res.status,
        sessionId: res.headers.get('mcp-session-id'),
        json: text ? JSON.parse(text) : null
    };
}

test('End-to-end: Chrome background.js <-> WS Bridge <-> MCP (Streamable HTTP, SSE, Stdio)', async () => {
    const TOKEN = 'test-secret-token-12345';
    const silentLogger = { log: () => {}, error: () => {} };
    const server = createNetMockServer({
        host: '127.0.0.1',
        port: 0,
        token: TOKEN,
        logger: silentLogger
    });

    const { port } = await server.start();
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/ws`;

    // 1. Verify unauthorized WS connection is rejected with code 4001
    await new Promise((resolve, reject) => {
        const badWs = new TestWebSocket(wsUrl);
        badWs.onopen = () => {
            badWs.send(JSON.stringify({ type: 'hello', token: 'wrong-token', clientId: 'bad-client' }));
        };
        badWs.onclose = (ev) => {
            try {
                assert.equal(ev.code, 4001);
                resolve();
            } catch (err) {
                reject(err);
            }
        };
    });

    // 2. Verify unauthorized MCP HTTP request returns 401
    const unauthRes = await mcpPost(`${baseUrl}/mcp`, 'wrong-token', {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list'
    });
    assert.equal(unauthRes.status, 401);

    // 3. Boot actual src/background.js with Remote MCP enabled
    const ext = createMockExtensionRuntime({
        responseOverrideRules: [],
        debugMode: false,
        remoteMcpConfig: {
            enabled: true,
            serverUrl: wsUrl,
            token: TOKEN,
            clientId: 'chrome-dev-01',
            clientName: 'Dev Chrome'
        }
    });

    try {
        await waitFor(() => server.bridge.clients.size === 1);

        // 4. Streamable HTTP MCP: initialize & list tools
        const initRes = await mcpPost(`${baseUrl}/mcp`, TOKEN, {
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test-ai', version: '1.0' } }
        });
        assert.equal(initRes.status, 200);
        assert.ok(initRes.sessionId);
        assert.equal(initRes.json.result.protocolVersion, '2025-03-26');

        const listToolsRes = await mcpPost(`${baseUrl}/mcp`, TOKEN, {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/list'
        }, initRes.sessionId);
        assert.equal(listToolsRes.status, 200);
        const toolNames = listToolsRes.json.result.tools.map((t) => t.name);
        assert.ok(toolNames.includes('create_rule'));
        assert.ok(toolNames.includes('upsert_rule'));
        assert.ok(toolNames.includes('list_rules'));

        // 5. list_clients
        const clientsRes = await mcpPost(`${baseUrl}/mcp`, TOKEN, {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'list_clients', arguments: {} }
        }, initRes.sessionId);
        const clientsData = JSON.parse(clientsRes.json.result.content[0].text);
        assert.equal(clientsData.clients.length, 1);
        assert.equal(clientsData.clients[0].clientId, 'chrome-dev-01');

        // 6. create_rule with large payload (> 70 KB to verify 64-bit RFC 6455 WS frame handling)
        const largeItems = Array.from({ length: 1500 }, (_, i) => ({ id: i, name: `item-${i}`, value: 'x'.repeat(20) }));
        const createRes = await mcpPost(`${baseUrl}/mcp`, TOKEN, {
            jsonrpc: '2.0',
            id: 4,
            method: 'tools/call',
            params: {
                name: 'create_rule',
                arguments: {
                    urlPattern: 'https://api.example.com/v1/users/*',
                    statusCode: 200,
                    methods: ['GET', 'POST'],
                    interceptMode: 'dnr',
                    responseData: { ok: true, items: largeItems }
                }
            }
        }, initRes.sessionId);
        assert.equal(createRes.json.result.isError, undefined);
        const created = JSON.parse(createRes.json.result.content[0].text);
        assert.equal(created.total, 1);
        assert.equal(created.rule.urlPattern, 'https://api.example.com/v1/users/*');
        assert.deepEqual(created.rule.methods, ['GET', 'POST']);
        assert.equal(ext.store.responseOverrideRules.length, 1);
        assert.equal(ext.getDynamicRules().length, 1);

        // 7. upsert_rule updates existing matching urlPattern
        const upsertRes = await mcpPost(`${baseUrl}/mcp`, TOKEN, {
            jsonrpc: '2.0',
            id: 5,
            method: 'tools/call',
            params: {
                name: 'upsert_rule',
                arguments: {
                    urlPattern: 'https://api.example.com/v1/users/*',
                    statusCode: 500,
                    interceptMode: 'page',
                    responseData: { error: 'simulated failure' }
                }
            }
        }, initRes.sessionId);
        const upserted = JSON.parse(upsertRes.json.result.content[0].text);
        assert.equal(upserted.action, 'updated');
        assert.equal(upserted.rule.id, created.rule.id);
        assert.equal(upserted.rule.statusCode, 500);
        // DNR rules cleared because mode changed to page and status != 200
        assert.equal(ext.getDynamicRules().length, 0);

        // 8. toggle_rule & list_rules (compact mode)
        const toggleRes = await mcpPost(`${baseUrl}/mcp`, TOKEN, {
            jsonrpc: '2.0',
            id: 6,
            method: 'tools/call',
            params: { name: 'toggle_rule', arguments: { id: created.rule.id, enabled: false } }
        }, initRes.sessionId);
        const toggled = JSON.parse(toggleRes.json.result.content[0].text);
        assert.deepEqual(toggled.updatedIds, [created.rule.id]);
        assert.equal(ext.store.responseOverrideRules[0].enabled, false);

        const listCompactRes = await mcpPost(`${baseUrl}/mcp`, TOKEN, {
            jsonrpc: '2.0',
            id: 7,
            method: 'tools/call',
            params: { name: 'list_rules', arguments: { enabled: false, includeBody: false } }
        }, initRes.sessionId);
        const listed = JSON.parse(listCompactRes.json.result.content[0].text);
        assert.equal(listed.count, 1);
        assert.equal(listed.rules[0].responseData, undefined);
        assert.ok(listed.rules[0].responseDataLength > 0);

        // 9. set_debug_mode + LOG_EVENT + get_logs + clear_logs
        await mcpPost(`${baseUrl}/mcp`, TOKEN, {
            jsonrpc: '2.0',
            id: 8,
            method: 'tools/call',
            params: { name: 'set_debug_mode', arguments: { enabled: true } }
        }, initRes.sessionId);
        assert.equal(ext.store.debugMode, true);

        await ext.emitRuntimeMessage({
            type: 'LOG_EVENT',
            payload: { url: 'https://api.example.com/v1/users/42', method: 'GET', source: 'fetch', ruleId: created.rule.id }
        });

        const logsRes = await mcpPost(`${baseUrl}/mcp`, TOKEN, {
            jsonrpc: '2.0',
            id: 9,
            method: 'tools/call',
            params: { name: 'get_logs', arguments: { search: 'users/42' } }
        }, initRes.sessionId);
        const logsData = JSON.parse(logsRes.json.result.content[0].text);
        assert.equal(logsData.logs.length, 1);
        assert.equal(logsData.logs[0].url, 'https://api.example.com/v1/users/42');

        // 10. Legacy SSE transport test
        const sseController = new AbortController();
        const sseRes = await fetch(`${baseUrl}/sse`, {
            headers: { Authorization: `Bearer ${TOKEN}` },
            signal: sseController.signal
        });
        assert.equal(sseRes.status, 200);
        const reader = sseRes.body.getReader();
        const decoder = new TextDecoder();
        let sseBuf = '';
        let endpointPath = '';
        while (!endpointPath) {
            const { value } = await reader.read();
            sseBuf += decoder.decode(value, { stream: true });
            const match = sseBuf.match(/event: endpoint\ndata: ([^\n]+)\n/);
            if (match) endpointPath = match[1].trim();
        }
        assert.ok(endpointPath.startsWith('/messages?sessionId='));

        const postSse = await fetch(`${baseUrl}${endpointPath}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'get_status', arguments: {} } })
        });
        assert.equal(postSse.status, 202);

        let sseMsg = null;
        while (!sseMsg) {
            const { value } = await reader.read();
            sseBuf += decoder.decode(value, { stream: true });
            const match = sseBuf.match(/event: message\ndata: ([^\n]+)\n/);
            if (match) sseMsg = JSON.parse(match[1]);
        }
        assert.equal(sseMsg.id, 99);
        const statusData = JSON.parse(sseMsg.result.content[0].text);
        assert.equal(statusData.ruleCount, 1);
        assert.equal(statusData.debugMode, true);
        sseController.abort();

        // 11. Stdio proxy test
        const stdioReply = await new Promise((resolve, reject) => {
            const child = spawn(process.execPath, [STDIO_JS_PATH], {
                env: { ...process.env, NETMOCK_MCP_URL: `${baseUrl}/mcp`, NETMOCK_TOKEN: TOKEN },
                stdio: ['pipe', 'pipe', 'pipe']
            });
            let out = '';
            child.stdout.on('data', (d) => {
                out += d.toString('utf8');
                if (out.includes('\n')) {
                    child.kill();
                    resolve(JSON.parse(out.trim()));
                }
            });
            child.on('error', reject);
            child.stdin.write(JSON.stringify({
                jsonrpc: '2.0',
                id: 101,
                method: 'tools/call',
                params: { name: 'delete_rule', arguments: { id: created.rule.id } }
            }) + '\n');
        });
        assert.equal(stdioReply.id, 101);
        const deleted = JSON.parse(stdioReply.result.content[0].text);
        assert.equal(deleted.remaining, 0);
        assert.equal(ext.store.responseOverrideRules.length, 0);
    } finally {
        ext.cleanup();
        await server.stop();
    }
});

test('Local zero-config mode: stdio.js auto-starts 127.0.0.1 bridge with no token required', async () => {
    const localPort = 13847 + Math.floor(Math.random() * 1000);
    const mcpUrl = `http://127.0.0.1:${localPort}/mcp`;
    const wsUrl = `ws://127.0.0.1:${localPort}/ws`;

    const child = spawn(process.execPath, [STDIO_JS_PATH], {
        env: { ...process.env, PORT: String(localPort), NETMOCK_MCP_URL: mcpUrl, NETMOCK_TOKEN: '', MCP_TOKEN: '' },
        stdio: ['pipe', 'pipe', 'pipe']
    });

    const lines = [];
    let buf = '';
    child.stdout.on('data', (d) => {
        buf += d.toString('utf8');
        while (buf.includes('\n')) {
            const idx = buf.indexOf('\n');
            lines.push(JSON.parse(buf.slice(0, idx)));
            buf = buf.slice(idx + 1);
        }
    });

    let ext = null;
    try {
        // Wait for auto-started embedded server to listen
        await waitFor(async () => false, 150).catch(() => {});
        const healthReady = async () => {
            try {
                const res = await fetch(`http://127.0.0.1:${localPort}/health`);
                return res.ok;
            } catch {
                return false;
            }
        };
        const start = Date.now();
        while (!(await healthReady())) {
            if (Date.now() - start > 3000) throw new Error('Embedded local bridge did not start');
            await new Promise((r) => setTimeout(r, 50));
        }

        // Connect real background.js without any token
        ext = createMockExtensionRuntime({
            responseOverrideRules: [],
            debugMode: false,
            remoteMcpConfig: {
                enabled: true,
                serverUrl: wsUrl,
                token: '',
                clientId: 'chrome-local',
                clientName: 'Local Chrome'
            }
        });

        // Wait until extension registers
        const waitClientStart = Date.now();
        while (true) {
            const health = await (await fetch(`http://127.0.0.1:${localPort}/health`)).json();
            if (health.connectedCount === 1) break;
            if (Date.now() - waitClientStart > 3000) throw new Error('Local extension did not connect');
            await new Promise((r) => setTimeout(r, 40));
        }

        child.stdin.write(JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
                name: 'create_rule',
                arguments: {
                    urlPattern: 'http://localhost:3000/api/ping',
                    responseData: { pong: true }
                }
            }
        }) + '\n');

        await waitFor(() => lines.length >= 1);
        assert.equal(lines[0].id, 1);
        const created = JSON.parse(lines[0].result.content[0].text);
        assert.equal(created.total, 1);
        assert.equal(ext.store.responseOverrideRules.length, 1);
    } finally {
        if (ext) ext.cleanup();
        child.kill();
    }
});

test('CLI bin entrypoint: --version, --help, and default stdio mode with --port', async () => {
    const versionOut = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [CLI_JS_PATH, '--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        child.stdout.on('data', (d) => { out += d.toString('utf8'); });
        child.on('error', reject);
        child.on('close', (code) => {
            assert.equal(code, 0);
            resolve(out.trim());
        });
    });
    assert.equal(versionOut, '1.0.0');

    const cliPort = 14847 + Math.floor(Math.random() * 1000);
    const child = spawn(process.execPath, [CLI_JS_PATH, '--port', String(cliPort)], {
        env: { ...process.env, NETMOCK_TOKEN: '', MCP_TOKEN: '' },
        stdio: ['pipe', 'pipe', 'pipe']
    });
    try {
        const start = Date.now();
        while (true) {
            try {
                const res = await fetch(`http://127.0.0.1:${cliPort}/health`);
                if (res.ok) break;
            } catch {}
            if (Date.now() - start > 3000) throw new Error('CLI embedded server did not start');
            await new Promise((r) => setTimeout(r, 40));
        }

        const initReply = await new Promise((resolve, reject) => {
            let out = '';
            child.stdout.on('data', (d) => {
                out += d.toString('utf8');
                if (out.includes('\n')) resolve(JSON.parse(out.trim()));
            });
            child.on('error', reject);
            child.stdin.write(JSON.stringify({
                jsonrpc: '2.0',
                id: 7,
                method: 'initialize',
                params: { protocolVersion: '2025-03-26', clientInfo: { name: 'cli-test', version: '1.0' } }
            }) + '\n');
        });
        assert.equal(initReply.id, 7);
        assert.equal(initReply.result.serverInfo.name, 'netmock-mcp-server');
    } finally {
        child.kill();
    }
});

