import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachWebSocketServer } from './ws-server.js';
import { ExtensionBridge, safeTokenEqual } from './bridge.js';
import { handleMcpMessage } from './mcp-handler.js';

const MAX_HTTP_BODY_BYTES = 16 * 1024 * 1024;

function readRequestBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_HTTP_BODY_BYTES) {
                reject(new Error('Request body too large'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        ...extraHeaders
    });
    res.end(body);
}

function setCorsHeaders(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key, Mcp-Session-Id, Accept');
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
}

function extractRequestToken(req, parsedUrl) {
    const auth = req.headers.authorization;
    if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
        return auth.slice(7).trim();
    }
    const apiKey = req.headers['x-api-key'];
    if (typeof apiKey === 'string' && apiKey.trim()) {
        return apiKey.trim();
    }
    return parsedUrl.searchParams.get('token') || '';
}

export function createNetMockServer(options = {}) {
    const cliLocal = process.argv.includes('--local');
    const localMode = options.localMode !== undefined
        ? !!options.localMode
        : (cliLocal || process.env.LOCAL_MODE === 'true');
    const host = options.host || (localMode ? '127.0.0.1' : (process.env.HOST || '0.0.0.0'));
    const port = options.port !== undefined ? Number(options.port) : Number(process.env.PORT || 3847);
    const wsPath = options.wsPath || process.env.WS_PATH || '/ws';
    const mcpPath = options.mcpPath || process.env.MCP_PATH || '/mcp';
    const ssePath = options.ssePath || process.env.SSE_PATH || '/sse';
    const messagesPath = options.messagesPath || process.env.MESSAGES_PATH || '/messages';
    const token = options.token !== undefined ? options.token : (process.env.NETMOCK_TOKEN || '');
    const mcpToken = options.mcpToken !== undefined ? options.mcpToken : (process.env.MCP_TOKEN || token);
    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    const allowNoToken = options.allowNoToken !== undefined
        ? !!options.allowNoToken
        : (process.env.ALLOW_INSECURE_NO_TOKEN === 'true' || (localMode && isLoopback && !token));
    const mcpAllowUnauthenticated = options.mcpAllowUnauthenticated !== undefined
        ? !!options.mcpAllowUnauthenticated
        : (process.env.MCP_ALLOW_UNAUTHENTICATED === 'true' || allowNoToken);
    const logger = options.logger || console;

    if (!allowNoToken && !token) {
        throw new Error(
            'NETMOCK_TOKEN environment variable is required. Set NETMOCK_TOKEN=<strong-secret> (or pass --local to bind 127.0.0.1 only).'
        );
    }

    const bridge = new ExtensionBridge({
        token,
        allowNoToken,
        rpcTimeoutMs: options.rpcTimeoutMs || Number(process.env.RPC_TIMEOUT_MS || 15000),
        logger
    });

    const streamableSessions = new Set();
    const sseSessions = new Map(); // sessionId -> { res, keepalive }

    function checkMcpAuth(req, res, parsedUrl) {
        if (mcpAllowUnauthenticated || !mcpToken) return true;
        const provided = extractRequestToken(req, parsedUrl);
        if (!safeTokenEqual(provided, mcpToken)) {
            sendJson(res, 401, {
                jsonrpc: '2.0',
                id: null,
                error: { code: -32001, message: 'Unauthorized: invalid or missing MCP token' }
            });
            return false;
        }
        return true;
    }

    const httpServer = http.createServer(async (req, res) => {
        setCorsHeaders(res);

        if (req.method === 'OPTIONS') {
            res.writeHead(204);
            res.end();
            return;
        }

        const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
        const pathname = parsedUrl.pathname;

        // Health endpoint
        if (pathname === '/health' && req.method === 'GET') {
            sendJson(res, 200, {
                status: 'ok',
                connectedCount: bridge.clients.size,
                clients: bridge.listClients()
            });
            return;
        }

        // MCP Streamable HTTP endpoint (2025-03-26)
        if (pathname === mcpPath) {
            if (!checkMcpAuth(req, res, parsedUrl)) return;

            if (req.method === 'DELETE') {
                const sid = req.headers['mcp-session-id'];
                if (typeof sid === 'string') streamableSessions.delete(sid);
                res.writeHead(204);
                res.end();
                return;
            }

            if (req.method === 'GET') {
                // Keep-alive SSE stream for clients that open a GET stream on /mcp
                res.writeHead(200, {
                    'Content-Type': 'text/event-stream; charset=utf-8',
                    'Cache-Control': 'no-cache, no-transform',
                    Connection: 'keep-alive'
                });
                res.write(': ok\n\n');
                const timer = setInterval(() => {
                    res.write(': ping\n\n');
                }, 25000);
                req.on('close', () => clearInterval(timer));
                return;
            }

            if (req.method !== 'POST') {
                sendJson(res, 405, { error: 'Method Not Allowed' });
                return;
            }

            let rawBody;
            try {
                rawBody = await readRequestBody(req);
            } catch (err) {
                sendJson(res, 413, { jsonrpc: '2.0', id: null, error: { code: -32700, message: err.message } });
                return;
            }

            let payload;
            try {
                payload = JSON.parse(rawBody);
            } catch (_) {
                sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
                return;
            }

            let sessionId = req.headers['mcp-session-id'];
            const extraHeaders = {};

            if (Array.isArray(payload)) {
                const responses = [];
                for (const item of payload) {
                    if (item && item.method === 'initialize' && !sessionId) {
                        sessionId = crypto.randomUUID();
                        streamableSessions.add(sessionId);
                        extraHeaders['Mcp-Session-Id'] = sessionId;
                    }
                    const reply = await handleMcpMessage(bridge, item);
                    if (reply !== null) responses.push(reply);
                }
                if (responses.length === 0) {
                    res.writeHead(202, extraHeaders);
                    res.end();
                    return;
                }
                sendJson(res, 200, responses, extraHeaders);
                return;
            }

            if (payload && payload.method === 'initialize') {
                sessionId = crypto.randomUUID();
                streamableSessions.add(sessionId);
                extraHeaders['Mcp-Session-Id'] = sessionId;
            } else if (typeof sessionId === 'string' && sessionId) {
                extraHeaders['Mcp-Session-Id'] = sessionId;
            }

            const reply = await handleMcpMessage(bridge, payload);
            if (reply === null) {
                res.writeHead(202, extraHeaders);
                res.end();
                return;
            }

            sendJson(res, 200, reply, extraHeaders);
            return;
        }

        // Legacy MCP HTTP+SSE endpoint (2024-11-05)
        if (pathname === ssePath && req.method === 'GET') {
            if (!checkMcpAuth(req, res, parsedUrl)) return;

            const sessionId = crypto.randomUUID();
            res.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache, no-transform',
                Connection: 'keep-alive',
                'X-Accel-Buffering': 'no'
            });

            const endpointUrl = `${messagesPath}?sessionId=${encodeURIComponent(sessionId)}`;
            res.write(`event: endpoint\ndata: ${endpointUrl}\n\n`);

            const keepalive = setInterval(() => {
                res.write(': ping\n\n');
            }, 25000);

            sseSessions.set(sessionId, { res, keepalive });
            req.on('close', () => {
                clearInterval(keepalive);
                sseSessions.delete(sessionId);
            });
            return;
        }

        if (pathname === messagesPath && req.method === 'POST') {
            const sessionId = parsedUrl.searchParams.get('sessionId') || '';
            const sse = sseSessions.get(sessionId);
            const providedToken = extractRequestToken(req, parsedUrl);
            if (!sse || providedToken) {
                if (!checkMcpAuth(req, res, parsedUrl)) return;
            }
            if (!sse) {
                sendJson(res, 404, { error: 'Unknown or expired SSE sessionId' });
                return;
            }

            let rawBody;
            try {
                rawBody = await readRequestBody(req);
            } catch (err) {
                sendJson(res, 413, { error: err.message });
                return;
            }

            let payload;
            try {
                payload = JSON.parse(rawBody);
            } catch (_) {
                sendJson(res, 400, { error: 'Invalid JSON' });
                return;
            }

            const reply = await handleMcpMessage(bridge, payload);
            if (reply !== null) {
                sse.res.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
            }
            res.writeHead(202);
            res.end('Accepted');
            return;
        }

        sendJson(res, 404, { error: 'Not Found' });
    });

    attachWebSocketServer(httpServer, {
        path: wsPath,
        onConnection: (ws, req, parsedUrl) => bridge.handleConnection(ws, req, parsedUrl)
    });

    return {
        httpServer,
        bridge,
        async start() {
            await new Promise((resolve, reject) => {
                httpServer.once('error', reject);
                httpServer.listen(port, host, () => {
                    httpServer.off('error', reject);
                    resolve();
                });
            });
            const address = httpServer.address();
            const actualPort = typeof address === 'object' && address ? address.port : port;
            logger.log(`[NetMock MCP Server] Listening on http://${host}:${actualPort}`);
            logger.log(`  - Extension WebSocket: ws://${host}:${actualPort}${wsPath}`);
            logger.log(`  - MCP Streamable HTTP: http://${host}:${actualPort}${mcpPath}`);
            logger.log(`  - MCP Legacy SSE:      http://${host}:${actualPort}${ssePath}`);
            logger.log(`  - Health Check:        http://${host}:${actualPort}/health`);
            return { host, port: actualPort };
        },
        async stop() {
            for (const { res, keepalive } of sseSessions.values()) {
                clearInterval(keepalive);
                try { res.end(); } catch (_) {}
            }
            sseSessions.clear();
            bridge.closeAll();
            await new Promise((resolve) => httpServer.close(() => resolve()));
        }
    };
}

const isMain = process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
if (isMain) {
    const server = createNetMockServer();
    server.start().catch((err) => {
        console.error('[NetMock MCP Server] Failed to start:', err.message);
        process.exit(1);
    });

    const shutdown = () => {
        server.stop().finally(() => process.exit(0));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}
