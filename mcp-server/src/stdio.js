#!/usr/bin/env node
/**
 * Stdio MCP entrypoint for local AI clients (Cursor, Claude Desktop/Code, Antigravity, Cline, etc.).
 * - If a NetMock MCP HTTP/WS daemon is already running at NETMOCK_MCP_URL, forwards requests to it.
 * - Otherwise, when pointing to localhost/127.0.0.1, automatically starts an embedded
 *   NetMock WS+HTTP bridge on 127.0.0.1:<port> so you don't need to start a separate daemon manually.
 */
import readline from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNetMockServer } from './index.js';

function isLocalUrl(urlStr) {
    try {
        const u = new URL(urlStr);
        return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
    } catch {
        return false;
    }
}

async function isDaemonReachable(urlStr) {
    try {
        const healthUrl = new URL('/health', urlStr).toString();
        const res = await fetch(healthUrl, { signal: AbortSignal.timeout(800) });
        return res.ok;
    } catch {
        return false;
    }
}

export function startStdioBridge(options = {}) {
    const port = Number(options.port || process.env.PORT || 3847);
    const mcpUrl = options.mcpUrl || process.env.NETMOCK_MCP_URL || `http://127.0.0.1:${port}/mcp`;
    const mcpToken = options.token !== undefined
        ? options.token
        : (process.env.MCP_TOKEN || process.env.NETMOCK_TOKEN || '');
    const autoStart = options.autoStart !== undefined
        ? !!options.autoStart
        : process.env.NETMOCK_AUTO_START !== 'false';

    let sessionId = null;
    let embeddedServer = null;
    let readyPromise = null;

    async function ensureBackendReady() {
        if (!autoStart || !isLocalUrl(mcpUrl)) return;
        if (embeddedServer) return;
        if (await isDaemonReachable(mcpUrl)) return;

        const parsed = new URL(mcpUrl);
        const targetPort = Number(parsed.port || port);
        const stderrLogger = {
            log: (...args) => console.error(...args),
            error: (...args) => console.error(...args)
        };

        try {
            const server = createNetMockServer({
                host: '127.0.0.1',
                port: targetPort,
                localMode: true,
                token: options.token !== undefined ? options.token : (process.env.NETMOCK_TOKEN || ''),
                mcpToken,
                logger: stderrLogger
            });
            await server.start();
            embeddedServer = server;
        } catch (err) {
            if (err && err.code === 'EADDRINUSE') {
                return;
            }
            throw err;
        }
    }

    function getReady() {
        if (!readyPromise) {
            readyPromise = ensureBackendReady();
        }
        return readyPromise;
    }

    async function forwardMessage(msg) {
        await getReady();

        const headers = {
            'Content-Type': 'application/json',
            Accept: 'application/json'
        };
        if (mcpToken) {
            headers.Authorization = `Bearer ${mcpToken}`;
        }
        if (sessionId) {
            headers['Mcp-Session-Id'] = sessionId;
        }

        const res = await fetch(mcpUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(msg)
        });

        const nextSid = res.headers.get('mcp-session-id');
        if (nextSid) sessionId = nextSid;

        if (res.status === 202 || res.status === 204) {
            return null;
        }

        const text = await res.text();
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}: ${text}`);
        }
        return text ? JSON.parse(text) : null;
    }

    // Proactively start embedded local bridge immediately so Chrome extension can connect right away
    getReady().catch((err) => {
        console.error('[NetMock MCP Stdio] Failed to initialize local bridge:', err && err.message ? err.message : err);
    });

    const rl = readline.createInterface({
        input: process.stdin,
        crlfDelay: Infinity
    });

    rl.on('line', async (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;

        let msg;
        try {
            msg = JSON.parse(trimmed);
        } catch (_) {
            process.stdout.write(JSON.stringify({
                jsonrpc: '2.0',
                id: null,
                error: { code: -32700, message: 'Parse error' }
            }) + '\n');
            return;
        }

        try {
            const reply = await forwardMessage(msg);
            if (reply !== null) {
                process.stdout.write(JSON.stringify(reply) + '\n');
            }
        } catch (err) {
            if (msg.id !== undefined && msg.id !== null) {
                process.stdout.write(JSON.stringify({
                    jsonrpc: '2.0',
                    id: msg.id,
                    error: { code: -32603, message: err && err.message ? err.message : String(err) }
                }) + '\n');
            }
        }
    });

    const shutdown = () => {
        if (embeddedServer) {
            embeddedServer.stop().finally(() => process.exit(0));
        } else {
            process.exit(0);
        }
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    rl.on('close', shutdown);
}

const isMain = process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
if (isMain) {
    startStdioBridge();
}
