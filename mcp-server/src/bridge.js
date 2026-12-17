import crypto from 'node:crypto';

export function safeTokenEqual(provided, expected) {
    if (typeof provided !== 'string' || typeof expected !== 'string') return false;
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

export class ExtensionBridge {
    constructor(options = {}) {
        this.token = options.token || '';
        this.allowNoToken = !!options.allowNoToken;
        this.rpcTimeoutMs = options.rpcTimeoutMs || 15000;
        this.authTimeoutMs = options.authTimeoutMs || 10000;
        this.staleTimeoutMs = options.staleTimeoutMs || 90000;
        this.logger = options.logger || console;

        this.clients = new Map(); // clientId -> ClientSession
        this._cleanupTimer = setInterval(() => this._pruneStaleClients(), 30000);
        if (this._cleanupTimer.unref) this._cleanupTimer.unref();
    }

    closeAll() {
        clearInterval(this._cleanupTimer);
        for (const session of this.clients.values()) {
            this._rejectPending(session, 'Server shutting down');
            session.ws.close(1001, 'Server shutting down');
        }
        this.clients.clear();
    }

    handleConnection(ws, req, parsedUrl) {
        const queryToken = parsedUrl.searchParams.get('token') || '';
        let authenticatedSession = null;

        const authTimer = setTimeout(() => {
            if (!authenticatedSession) {
                ws.close(4001, 'Handshake timeout');
            }
        }, this.authTimeoutMs);

        ws.on('message', (raw) => {
            let msg;
            try {
                msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
            } catch (_) {
                return;
            }
            if (!msg || typeof msg !== 'object') return;

            if (!authenticatedSession) {
                if (msg.type !== 'hello') {
                    ws.close(4001, 'Expected hello message');
                    return;
                }

                const providedToken = typeof msg.token === 'string' && msg.token ? msg.token : queryToken;
                if (!this.allowNoToken && !safeTokenEqual(providedToken, this.token)) {
                    ws.send(JSON.stringify({ type: 'hello_ack', ok: false, error: 'Invalid token' }));
                    ws.close(4001, 'Invalid token');
                    return;
                }

                clearTimeout(authTimer);
                const clientId = String(msg.clientId || '').trim() || `chrome-${crypto.randomBytes(4).toString('hex')}`;
                const clientName = String(msg.clientName || clientId).trim();

                const existing = this.clients.get(clientId);
                if (existing && existing.ws !== ws) {
                    this._rejectPending(existing, 'Replaced by a newer connection with same clientId');
                    existing.replaced = true;
                    existing.ws.close(1000, 'Replaced by new connection');
                }

                const now = Date.now();
                authenticatedSession = {
                    clientId,
                    clientName,
                    version: String(msg.version || 'unknown'),
                    ruleCount: Number(msg.ruleCount) || 0,
                    enabledRuleCount: Number(msg.enabledRuleCount) || 0,
                    debugMode: !!msg.debugMode,
                    connectedAt: now,
                    lastHeartbeatAt: now,
                    remoteAddress: req.headers['x-forwarded-for'] || req.socket.remoteAddress || '',
                    ws,
                    pending: new Map(),
                    replaced: false
                };

                this.clients.set(clientId, authenticatedSession);
                ws.send(JSON.stringify({
                    type: 'hello_ack',
                    ok: true,
                    clientId,
                    serverTime: now
                }));
                this.logger.log(`[NetMock Bridge] Connected: ${clientId} (${clientName})`);
                return;
            }

            authenticatedSession.lastHeartbeatAt = Date.now();

            if (msg.type === 'ping') {
                ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
                return;
            }

            if (msg.type === 'pong') {
                return;
            }

            if (msg.type === 'state_sync') {
                if (typeof msg.ruleCount === 'number') authenticatedSession.ruleCount = msg.ruleCount;
                if (typeof msg.enabledRuleCount === 'number') authenticatedSession.enabledRuleCount = msg.enabledRuleCount;
                if (typeof msg.debugMode === 'boolean') authenticatedSession.debugMode = msg.debugMode;
                return;
            }

            if (msg.type === 'rpc_response' && msg.id) {
                const pending = authenticatedSession.pending.get(msg.id);
                if (!pending) return;
                clearTimeout(pending.timer);
                authenticatedSession.pending.delete(msg.id);
                if (msg.ok) {
                    pending.resolve(msg.result);
                } else {
                    pending.reject(new Error(msg.error || 'Extension RPC error'));
                }
            }
        });

        ws.on('close', () => {
            clearTimeout(authTimer);
            if (!authenticatedSession) return;
            this._rejectPending(authenticatedSession, 'Extension disconnected');
            const current = this.clients.get(authenticatedSession.clientId);
            if (current === authenticatedSession) {
                this.clients.delete(authenticatedSession.clientId);
                this.logger.log(`[NetMock Bridge] Disconnected: ${authenticatedSession.clientId}`);
            }
        });

        ws.on('error', () => {
            clearTimeout(authTimer);
        });
    }

    listClients() {
        return Array.from(this.clients.values()).map((s) => ({
            clientId: s.clientId,
            clientName: s.clientName,
            version: s.version,
            ruleCount: s.ruleCount,
            enabledRuleCount: s.enabledRuleCount,
            debugMode: s.debugMode,
            connectedAt: s.connectedAt,
            lastHeartbeatAt: s.lastHeartbeatAt
        }));
    }

    resolveSession(clientId) {
        if (clientId) {
            const session = this.clients.get(clientId);
            if (!session) {
                const available = Array.from(this.clients.keys());
                throw new Error(
                    available.length > 0
                        ? `Client "${clientId}" is not connected. Connected clients: ${available.join(', ')}`
                        : `Client "${clientId}" is not connected. No NetMock Chrome extension is currently online.`
                );
            }
            return session;
        }

        const all = Array.from(this.clients.values());
        if (all.length === 0) {
            throw new Error('No NetMock Chrome extension is currently connected. Enable Remote MCP in the NetMock extension dashboard first.');
        }
        if (all.length > 1) {
            const list = all.map((c) => `${c.clientId} (${c.clientName})`).join(', ');
            throw new Error(`Multiple NetMock Chrome extensions are connected (${list}). Specify clientId or call list_clients first.`);
        }
        return all[0];
    }

    call(clientId, method, params = {}) {
        const session = this.resolveSession(clientId);
        const id = crypto.randomUUID();

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                session.pending.delete(id);
                reject(new Error(`RPC timeout (${this.rpcTimeoutMs}ms) waiting for extension "${session.clientId}" on ${method}`));
            }, this.rpcTimeoutMs);

            session.pending.set(id, { resolve, reject, timer });

            const sent = session.ws.send(JSON.stringify({
                type: 'rpc_request',
                id,
                method,
                params
            }));

            if (!sent) {
                clearTimeout(timer);
                session.pending.delete(id);
                reject(new Error(`Failed to send RPC to extension "${session.clientId}" (socket not open)`));
            }
        });
    }

    _rejectPending(session, message) {
        for (const [, pending] of session.pending) {
            clearTimeout(pending.timer);
            pending.reject(new Error(message));
        }
        session.pending.clear();
    }

    _pruneStaleClients() {
        const now = Date.now();
        for (const [clientId, session] of this.clients.entries()) {
            if (now - session.lastHeartbeatAt > this.staleTimeoutMs) {
                this.logger.log(`[NetMock Bridge] Pruning stale client: ${clientId}`);
                this._rejectPending(session, 'Client heartbeat timed out');
                session.ws.terminate();
                this.clients.delete(clientId);
            }
        }
    }
}
