// 存储规则与设置
let responseOverrideRules = [];
let debugMode = false;
const logs = [];
const LOG_LIMIT = 200;
const SUPPORTED_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

// Remote MCP WebSocket 配置与状态
const MCP_ALARM_NAME = 'netmock-mcp-keepalive';
const MCP_HEARTBEAT_INTERVAL_MS = 20000;
const MCP_PONG_TIMEOUT_MS = 10000;
const MCP_MAX_BACKOFF_MS = 30000;
const MCP_AUTH_ERROR_BACKOFF_MS = 60000;

let remoteMcpConfig = {
    enabled: false,
    serverUrl: '',
    token: '',
    clientId: '',
    clientName: ''
};

let mcpSocket = null;
let mcpHeartbeatTimer = null;
let mcpPongTimer = null;
let mcpReconnectTimer = null;
let mcpReconnectAttempts = 0;
let mcpConnectionSeq = 0;

const mcpStatus = {
    state: 'disabled', // 'disabled' | 'disconnected' | 'connecting' | 'connected' | 'error'
    clientId: '',
    serverUrl: '',
    connectedAt: null,
    lastHeartbeatAt: null,
    lastError: null,
    lastAction: null
};

let stateLoadedPromise = null;

function generateId() {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

function generateClientId() {
    const bytes = new Uint8Array(4);
    crypto.getRandomValues(bytes);
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    return `chrome-${hex}`;
}

function normalizeRemoteMcpConfig(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
        enabled: !!src.enabled,
        serverUrl: typeof src.serverUrl === 'string' ? src.serverUrl.trim() : '',
        token: typeof src.token === 'string' ? src.token.trim() : '',
        clientId: typeof src.clientId === 'string' && src.clientId.trim() ? src.clientId.trim() : '',
        clientName: typeof src.clientName === 'string' ? src.clientName.trim() : ''
    };
}

function ensureStateLoaded() {
    if (!stateLoadedPromise) {
        stateLoadedPromise = loadState();
    }
    return stateLoadedPromise;
}

function loadState() {
    return new Promise((resolve) => {
        chrome.storage.local.get(['responseOverrideRules', 'debugMode', 'remoteMcpConfig'], (result) => {
            responseOverrideRules = Array.isArray(result.responseOverrideRules) ? result.responseOverrideRules : [];
            debugMode = !!result.debugMode;
            remoteMcpConfig = normalizeRemoteMcpConfig(result.remoteMcpConfig);

            if (!remoteMcpConfig.clientId) {
                remoteMcpConfig.clientId = generateClientId();
                chrome.storage.local.set({ remoteMcpConfig });
            }

            mcpStatus.clientId = remoteMcpConfig.clientId;
            mcpStatus.serverUrl = remoteMcpConfig.serverUrl;

            updateDeclarativeNetRequestRules();
            syncRemoteMcpConnection();
            resolve();
        });
    });
}

// Service Worker 激活时立即加载状态并恢复连接
ensureStateLoaded();

chrome.runtime.onInstalled.addListener((details) => {
    stateLoadedPromise = loadState();
    if (details.reason === 'install') {
        chrome.tabs.create({
            url: chrome.runtime.getURL('ui/tab.html')
        });
    }
});

chrome.runtime.onStartup.addListener(() => {
    stateLoadedPromise = loadState();
});

if (chrome.alarms && chrome.alarms.onAlarm) {
    chrome.alarms.onAlarm.addListener((alarm) => {
        if (alarm && alarm.name === MCP_ALARM_NAME) {
            ensureStateLoaded().then(() => {
                if (remoteMcpConfig.enabled && (!mcpSocket || (mcpSocket.readyState !== WebSocket.OPEN && mcpSocket.readyState !== WebSocket.CONNECTING))) {
                    connectRemoteMcp();
                }
            });
        }
    });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || !message.type) return false;

    if (message.type === 'PING') {
        sendResponse({ success: true, message: 'pong' });
        return false;
    }

    ensureStateLoaded().then(() => {
        if (message.type === 'UPDATE_RULES') {
            responseOverrideRules = Array.isArray(message.rules) ? message.rules : [];
            updateDeclarativeNetRequestRules();
            notifyServerStateSync();
            sendResponse({ success: true });
        } else if (message.type === 'GET_RULES') {
            sendResponse({ success: true, rules: responseOverrideRules });
        } else if (message.type === 'CONTENT_SCRIPT_LOADED') {
            sendResponse({ success: true, rules: responseOverrideRules });
        } else if (message.type === 'GET_LOGS') {
            sendResponse({ success: true, logs: logs.slice() });
        } else if (message.type === 'CLEAR_LOGS') {
            logs.length = 0;
            broadcastLogs();
            sendResponse({ success: true });
        } else if (message.type === 'LOG_EVENT') {
            addLog({
                ...message.payload,
                ts: (message.payload && message.payload.ts) || Date.now()
            });
            sendResponse({ success: true });
        } else if (message.type === 'GET_MCP_STATUS') {
            sendResponse({
                success: true,
                status: { ...mcpStatus },
                config: { ...remoteMcpConfig }
            });
        } else if (message.type === 'RECONNECT_MCP') {
            mcpReconnectAttempts = 0;
            disconnectRemoteMcp(false);
            if (remoteMcpConfig.enabled) {
                connectRemoteMcp();
            } else {
                updateMcpStatus({ state: 'disabled', lastError: null, connectedAt: null });
            }
            sendResponse({ success: true, status: { ...mcpStatus } });
        } else {
            sendResponse({ success: false, error: `Unknown message type: ${message.type}` });
        }
    }).catch((err) => {
        sendResponse({ success: false, error: err && err.message ? err.message : String(err) });
    });

    return true;
});

chrome.action.onClicked.addListener(() => {
    chrome.tabs.create({
        url: chrome.runtime.getURL('ui/tab.html')
    }, () => {
        if (chrome.runtime.lastError) {
            console.error('创建标签页失败:', chrome.runtime.lastError);
        }
    });
});

chrome.storage.onChanged.addListener((changes, namespace) => {
    if (namespace !== 'local') return;
    if (changes.responseOverrideRules) {
        responseOverrideRules = Array.isArray(changes.responseOverrideRules.newValue)
            ? changes.responseOverrideRules.newValue
            : [];
        updateDeclarativeNetRequestRules();
        notifyServerStateSync();
    }
    if (changes.debugMode) {
        debugMode = !!changes.debugMode.newValue;
        notifyServerStateSync();
    }
    if (changes.remoteMcpConfig) {
        const nextConfig = normalizeRemoteMcpConfig(changes.remoteMcpConfig.newValue);
        if (!nextConfig.clientId) {
            nextConfig.clientId = remoteMcpConfig.clientId || generateClientId();
        }
        const changed =
            nextConfig.enabled !== remoteMcpConfig.enabled ||
            nextConfig.serverUrl !== remoteMcpConfig.serverUrl ||
            nextConfig.token !== remoteMcpConfig.token ||
            nextConfig.clientId !== remoteMcpConfig.clientId ||
            nextConfig.clientName !== remoteMcpConfig.clientName;

        remoteMcpConfig = nextConfig;
        mcpStatus.clientId = remoteMcpConfig.clientId;
        mcpStatus.serverUrl = remoteMcpConfig.serverUrl;

        if (changed) {
            mcpReconnectAttempts = 0;
            disconnectRemoteMcp(false);
            syncRemoteMcpConnection();
        }
    }
});

if (chrome.declarativeNetRequest && chrome.declarativeNetRequest.onRuleMatchedDebug) {
    chrome.declarativeNetRequest.onRuleMatchedDebug.addListener((info) => {
        if (!debugMode) return;
        const request = info && info.request ? info.request : {};
        const ruleId = info && info.rule ? info.rule.ruleId : undefined;
        addLog({
            ts: Date.now(),
            url: request.url || '',
            method: request.method || '',
            source: 'dnr',
            ruleId,
            mode: 'dnr'
        });
    });
}

function addLog(entry) {
    if (!debugMode) return;
    logs.unshift(entry);
    if (logs.length > LOG_LIMIT) {
        logs.length = LOG_LIMIT;
    }
    broadcastLogs();
}

function broadcastLogs() {
    try {
        chrome.runtime.sendMessage({ type: 'LOGS_UPDATED', logs: logs.slice() }, () => {
            void chrome.runtime.lastError;
        });
    } catch (_) {
        // ignore
    }
}

function broadcastMcpStatus() {
    try {
        chrome.runtime.sendMessage({ type: 'MCP_STATUS_UPDATED', status: { ...mcpStatus } }, () => {
            void chrome.runtime.lastError;
        });
    } catch (_) {
        // ignore
    }
}

function updateMcpStatus(patch) {
    Object.assign(mcpStatus, patch);
    broadcastMcpStatus();
}

// --- Remote MCP WebSocket Bridge ---

function syncRemoteMcpConnection() {
    if (!remoteMcpConfig.enabled) {
        clearMcpAlarm();
        disconnectRemoteMcp(true);
        return;
    }

    ensureMcpAlarm();
    connectRemoteMcp();
}

function ensureMcpAlarm() {
    if (chrome.alarms && chrome.alarms.create) {
        chrome.alarms.create(MCP_ALARM_NAME, { periodInMinutes: 1 });
    }
}

function clearMcpAlarm() {
    if (chrome.alarms && chrome.alarms.clear) {
        chrome.alarms.clear(MCP_ALARM_NAME);
    }
}

function clearMcpTimers() {
    if (mcpHeartbeatTimer) {
        clearInterval(mcpHeartbeatTimer);
        mcpHeartbeatTimer = null;
    }
    if (mcpPongTimer) {
        clearTimeout(mcpPongTimer);
        mcpPongTimer = null;
    }
    if (mcpReconnectTimer) {
        clearTimeout(mcpReconnectTimer);
        mcpReconnectTimer = null;
    }
}

function disconnectRemoteMcp(markDisabled) {
    mcpConnectionSeq += 1;
    clearMcpTimers();
    if (mcpSocket) {
        const oldSocket = mcpSocket;
        mcpSocket = null;
        try {
            oldSocket.onopen = null;
            oldSocket.onmessage = null;
            oldSocket.onerror = null;
            oldSocket.onclose = null;
            if (oldSocket.readyState === WebSocket.OPEN || oldSocket.readyState === WebSocket.CONNECTING) {
                oldSocket.close(1000, 'Client disconnected');
            }
        } catch (_) {
            // ignore
        }
    }
    if (markDisabled) {
        updateMcpStatus({
            state: 'disabled',
            connectedAt: null,
            lastError: null
        });
    }
}

function validateWsUrl(url) {
    if (!url) return 'Server URL is required';
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
            return 'Server URL must start with wss:// or ws://';
        }
        return null;
    } catch (_) {
        return 'Invalid WebSocket URL';
    }
}

function connectRemoteMcp() {
    if (!remoteMcpConfig.enabled) {
        updateMcpStatus({ state: 'disabled', connectedAt: null, lastError: null });
        return;
    }

    const urlError = validateWsUrl(remoteMcpConfig.serverUrl);
    if (urlError) {
        updateMcpStatus({ state: 'error', connectedAt: null, lastError: urlError });
        return;
    }

    if (mcpSocket && (mcpSocket.readyState === WebSocket.OPEN || mcpSocket.readyState === WebSocket.CONNECTING)) {
        return;
    }

    clearMcpTimers();
    const seq = ++mcpConnectionSeq;

    updateMcpStatus({
        state: 'connecting',
        clientId: remoteMcpConfig.clientId,
        serverUrl: remoteMcpConfig.serverUrl,
        lastError: null
    });

    let ws;
    try {
        ws = new WebSocket(remoteMcpConfig.serverUrl);
    } catch (err) {
        updateMcpStatus({
            state: 'error',
            connectedAt: null,
            lastError: err && err.message ? err.message : 'Failed to create WebSocket'
        });
        scheduleMcpReconnect(false);
        return;
    }

    mcpSocket = ws;

    ws.onopen = () => {
        if (seq !== mcpConnectionSeq) return;
        const manifest = chrome.runtime.getManifest ? chrome.runtime.getManifest() : {};
        sendWsJson(ws, {
            type: 'hello',
            token: remoteMcpConfig.token,
            clientId: remoteMcpConfig.clientId,
            clientName: remoteMcpConfig.clientName || remoteMcpConfig.clientId,
            version: manifest.version || '1.0.4',
            ruleCount: responseOverrideRules.length,
            debugMode
        });
    };

    ws.onmessage = (event) => {
        if (seq !== mcpConnectionSeq) return;
        let msg;
        try {
            msg = JSON.parse(typeof event.data === 'string' ? event.data : '');
        } catch (_) {
            return;
        }
        handleMcpServerMessage(ws, seq, msg);
    };

    ws.onerror = () => {
        if (seq !== mcpConnectionSeq) return;
        updateMcpStatus({
            state: 'error',
            lastError: mcpStatus.lastError || 'WebSocket connection error'
        });
    };

    ws.onclose = (event) => {
        if (seq !== mcpConnectionSeq) return;
        clearMcpTimers();
        mcpSocket = null;

        if (!remoteMcpConfig.enabled) {
            updateMcpStatus({ state: 'disabled', connectedAt: null, lastError: null });
            return;
        }

        const isAuthError = event.code === 4001;
        const reason = event.reason || (isAuthError ? 'Authentication failed' : `Closed (code ${event.code})`);
        updateMcpStatus({
            state: isAuthError ? 'error' : 'disconnected',
            connectedAt: null,
            lastError: reason
        });
        scheduleMcpReconnect(isAuthError);
    };
}

function scheduleMcpReconnect(isAuthError) {
    if (!remoteMcpConfig.enabled) return;
    if (mcpReconnectTimer) clearTimeout(mcpReconnectTimer);

    mcpReconnectAttempts += 1;
    const delay = isAuthError
        ? MCP_AUTH_ERROR_BACKOFF_MS
        : Math.min(2000 * Math.pow(2, mcpReconnectAttempts - 1), MCP_MAX_BACKOFF_MS);

    mcpReconnectTimer = setTimeout(() => {
        mcpReconnectTimer = null;
        if (remoteMcpConfig.enabled) {
            connectRemoteMcp();
        }
    }, delay);
}

function startMcpHeartbeat(ws, seq) {
    if (mcpHeartbeatTimer) clearInterval(mcpHeartbeatTimer);
    mcpHeartbeatTimer = setInterval(() => {
        if (seq !== mcpConnectionSeq || ws.readyState !== WebSocket.OPEN) {
            clearMcpTimers();
            return;
        }
        sendWsJson(ws, { type: 'ping', ts: Date.now() });
        if (mcpPongTimer) clearTimeout(mcpPongTimer);
        mcpPongTimer = setTimeout(() => {
            if (seq !== mcpConnectionSeq) return;
            try {
                ws.close(4002, 'Heartbeat timeout');
            } catch (_) {
                // ignore
            }
        }, MCP_PONG_TIMEOUT_MS);
    }, MCP_HEARTBEAT_INTERVAL_MS);
}

function sendWsJson(ws, payload) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
        ws.send(JSON.stringify(payload));
        return true;
    } catch (_) {
        return false;
    }
}

function notifyServerStateSync() {
    if (!mcpSocket || mcpSocket.readyState !== WebSocket.OPEN || mcpStatus.state !== 'connected') return;
    sendWsJson(mcpSocket, {
        type: 'state_sync',
        ruleCount: responseOverrideRules.length,
        enabledRuleCount: responseOverrideRules.filter(r => r && r.enabled).length,
        debugMode
    });
}

async function handleMcpServerMessage(ws, seq, msg) {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'hello_ack') {
        if (msg.ok) {
            mcpReconnectAttempts = 0;
            updateMcpStatus({
                state: 'connected',
                connectedAt: Date.now(),
                lastHeartbeatAt: Date.now(),
                lastError: null
            });
            startMcpHeartbeat(ws, seq);
        } else {
            updateMcpStatus({
                state: 'error',
                connectedAt: null,
                lastError: msg.error || 'Authentication failed'
            });
        }
        return;
    }

    if (msg.type === 'pong') {
        if (mcpPongTimer) {
            clearTimeout(mcpPongTimer);
            mcpPongTimer = null;
        }
        updateMcpStatus({ lastHeartbeatAt: Date.now() });
        return;
    }

    if (msg.type === 'ping') {
        sendWsJson(ws, { type: 'pong', ts: Date.now() });
        updateMcpStatus({ lastHeartbeatAt: Date.now() });
        return;
    }

    if (msg.type === 'rpc_request' && msg.id) {
        try {
            await ensureStateLoaded();
            const result = await executeRpcMethod(msg.method, msg.params || {});
            updateMcpStatus({ lastAction: { method: msg.method, ts: Date.now() } });
            sendWsJson(ws, {
                type: 'rpc_response',
                id: msg.id,
                ok: true,
                result
            });
        } catch (err) {
            sendWsJson(ws, {
                type: 'rpc_response',
                id: msg.id,
                ok: false,
                error: err && err.message ? err.message : String(err)
            });
        }
    }
}

// --- Rule Normalization & Storage Persistence ---

function persistRules(nextRules) {
    responseOverrideRules = nextRules;
    updateDeclarativeNetRequestRules();
    return new Promise((resolve, reject) => {
        chrome.storage.local.set({ responseOverrideRules: nextRules }, () => {
            if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
                return;
            }
            notifyServerStateSync();
            resolve();
        });
    });
}

function persistDebugMode(enabled) {
    debugMode = !!enabled;
    return new Promise((resolve, reject) => {
        chrome.storage.local.set({ debugMode }, () => {
            if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
                return;
            }
            notifyServerStateSync();
            resolve();
        });
    });
}

function normalizeRuleMethods(methods) {
    if (!Array.isArray(methods)) return SUPPORTED_METHODS.slice();
    const normalized = Array.from(new Set(methods
        .map(m => String(m || '').toUpperCase())
        .filter(m => SUPPORTED_METHODS.includes(m))));
    return normalized.length > 0 ? normalized : SUPPORTED_METHODS.slice();
}

function stringifyResponseData(value) {
    if (typeof value === 'string') return value;
    if (value === undefined || value === null) return '{}';
    return JSON.stringify(value, null, 2);
}

function validateAndBuildRule(input, existing = null) {
    const now = Date.now();
    const urlPattern = input.urlPattern !== undefined
        ? String(input.urlPattern || '').trim()
        : (existing ? existing.urlPattern : '');

    if (!urlPattern) {
        throw new Error('urlPattern is required');
    }

    const statusCodeRaw = input.statusCode !== undefined
        ? input.statusCode
        : (existing ? existing.statusCode : 200);
    const statusCode = parseInt(statusCodeRaw, 10);
    if (Number.isNaN(statusCode) || statusCode < 100 || statusCode > 599) {
        throw new Error('statusCode must be an integer between 100 and 599');
    }

    const interceptMode = input.interceptMode !== undefined
        ? String(input.interceptMode)
        : (existing ? existing.interceptMode : 'auto');
    if (!['auto', 'dnr', 'page'].includes(interceptMode)) {
        throw new Error('interceptMode must be one of: auto, dnr, page');
    }
    if (interceptMode === 'dnr' && statusCode !== 200) {
        throw new Error('Network (DNR) interceptMode only supports statusCode 200; use auto or page');
    }

    const contentType = input.contentType !== undefined
        ? String(input.contentType || 'application/json; charset=utf-8').trim()
        : (existing ? existing.contentType : 'application/json; charset=utf-8');

    const responseData = input.responseData !== undefined
        ? stringifyResponseData(input.responseData)
        : (existing ? existing.responseData : '{}');

    if (contentType.toLowerCase().includes('json')) {
        try {
            JSON.parse(responseData);
        } catch (err) {
            throw new Error(`Invalid JSON in responseData: ${err.message}`);
        }
    }

    let methods;
    if (input.methods !== undefined) {
        if (!Array.isArray(input.methods) || input.methods.length === 0) {
            throw new Error('methods must be a non-empty array of HTTP methods');
        }
        const invalid = input.methods
            .map(m => String(m || '').toUpperCase())
            .filter(m => !SUPPORTED_METHODS.includes(m));
        if (invalid.length > 0) {
            throw new Error(`Unsupported HTTP methods: ${invalid.join(', ')}`);
        }
        methods = normalizeRuleMethods(input.methods);
    } else {
        methods = existing ? normalizeRuleMethods(existing.methods) : SUPPORTED_METHODS.slice();
    }

    const enabled = input.enabled !== undefined
        ? !!input.enabled
        : (existing ? existing.enabled !== false : true);

    const priority = input.priority !== undefined
        ? Math.max(1, parseInt(input.priority, 10) || 1)
        : (existing ? (existing.priority || 1) : 1);

    return {
        id: existing ? existing.id : (input.id ? String(input.id) : generateId()),
        urlPattern,
        responseData,
        statusCode,
        contentType,
        methods,
        interceptMode,
        enabled,
        priority,
        createdAt: existing ? (existing.createdAt || now) : now,
        updatedAt: now
    };
}

function reassignRulePriorities(list) {
    return list.map((rule, index) => ({
        ...rule,
        priority: list.length - index
    }));
}

async function executeRpcMethod(method, params) {
    switch (method) {
        case 'status.get': {
            const manifest = chrome.runtime.getManifest ? chrome.runtime.getManifest() : {};
            return {
                version: manifest.version || '1.0.4',
                clientId: remoteMcpConfig.clientId,
                clientName: remoteMcpConfig.clientName || remoteMcpConfig.clientId,
                ruleCount: responseOverrideRules.length,
                enabledRuleCount: responseOverrideRules.filter(r => r && r.enabled).length,
                debugMode,
                logCount: logs.length
            };
        }

        case 'rules.list': {
            const search = params.search ? String(params.search).toLowerCase() : '';
            const filterMethod = params.method ? String(params.method).toUpperCase() : '';
            const filterMode = params.interceptMode ? String(params.interceptMode) : '';
            const includeBody = params.includeBody !== false;

            const filtered = responseOverrideRules.filter((rule) => {
                if (!rule) return false;
                if (search && !String(rule.urlPattern || '').toLowerCase().includes(search)) return false;
                if (typeof params.enabled === 'boolean' && !!rule.enabled !== params.enabled) return false;
                if (params.statusCode !== undefined && Number(rule.statusCode) !== Number(params.statusCode)) return false;
                if (filterMode && (rule.interceptMode || 'auto') !== filterMode) return false;
                if (filterMethod && !getRuleMethods(rule).includes(filterMethod)) return false;
                return true;
            });

            const items = includeBody
                ? filtered
                : filtered.map(({ responseData, ...rest }) => ({
                    ...rest,
                    responseDataLength: typeof responseData === 'string' ? responseData.length : 0
                }));

            return {
                total: responseOverrideRules.length,
                count: items.length,
                rules: items
            };
        }

        case 'rules.get': {
            if (!params.id) throw new Error('id is required');
            const rule = responseOverrideRules.find(r => r && r.id === params.id);
            if (!rule) throw new Error(`Rule not found: ${params.id}`);
            return { rule };
        }

        case 'rules.create': {
            const newRule = validateAndBuildRule(params, null);
            const nextRules = reassignRulePriorities([newRule, ...responseOverrideRules]);
            await persistRules(nextRules);
            return { rule: nextRules[0], total: nextRules.length };
        }

        case 'rules.update': {
            if (!params.id) throw new Error('id is required');
            const idx = responseOverrideRules.findIndex(r => r && r.id === params.id);
            if (idx === -1) throw new Error(`Rule not found: ${params.id}`);
            const updated = validateAndBuildRule(params, responseOverrideRules[idx]);
            const nextRules = responseOverrideRules.slice();
            nextRules[idx] = updated;
            await persistRules(nextRules);
            return { rule: updated, total: nextRules.length };
        }

        case 'rules.upsert': {
            const idx = params.id
                ? responseOverrideRules.findIndex(r => r && r.id === params.id)
                : responseOverrideRules.findIndex(r => r && r.urlPattern === String(params.urlPattern || '').trim());

            if (idx !== -1) {
                const updated = validateAndBuildRule(params, responseOverrideRules[idx]);
                const nextRules = responseOverrideRules.slice();
                nextRules[idx] = updated;
                await persistRules(nextRules);
                return { action: 'updated', rule: updated, total: nextRules.length };
            }

            const newRule = validateAndBuildRule(params, null);
            const nextRules = reassignRulePriorities([newRule, ...responseOverrideRules]);
            await persistRules(nextRules);
            return { action: 'created', rule: nextRules[0], total: nextRules.length };
        }

        case 'rules.toggle': {
            const ids = Array.isArray(params.ids)
                ? params.ids
                : (params.id ? [params.id] : []);
            if (ids.length === 0) throw new Error('id or ids is required');
            if (typeof params.enabled !== 'boolean') throw new Error('enabled (boolean) is required');

            const idSet = new Set(ids);
            const updatedIds = [];
            const now = Date.now();
            const nextRules = responseOverrideRules.map((rule) => {
                if (rule && idSet.has(rule.id)) {
                    updatedIds.push(rule.id);
                    return { ...rule, enabled: params.enabled, updatedAt: now };
                }
                return rule;
            });

            if (updatedIds.length === 0) {
                throw new Error(`No matching rules found for provided ids`);
            }

            await persistRules(nextRules);
            return { updatedIds, enabled: params.enabled, total: nextRules.length };
        }

        case 'rules.delete': {
            const ids = Array.isArray(params.ids)
                ? params.ids
                : (params.id ? [params.id] : []);
            if (ids.length === 0) throw new Error('id or ids is required');

            const idSet = new Set(ids);
            const deletedIds = [];
            const nextRules = responseOverrideRules.filter((rule) => {
                if (rule && idSet.has(rule.id)) {
                    deletedIds.push(rule.id);
                    return false;
                }
                return true;
            });

            if (deletedIds.length === 0) {
                throw new Error('No matching rules found for provided ids');
            }

            await persistRules(nextRules);
            return { deletedIds, remaining: nextRules.length };
        }

        case 'rules.import': {
            if (!Array.isArray(params.rules)) {
                throw new Error('rules must be an array');
            }
            const mode = params.mode || 'append';
            if (!['append', 'dedupe', 'overwrite'].includes(mode)) {
                throw new Error('mode must be one of: append, dedupe, overwrite');
            }
            const incoming = params.rules.map(r => validateAndBuildRule(r, null));
            let nextRules;
            if (mode === 'overwrite') {
                nextRules = incoming;
            } else if (mode === 'dedupe') {
                const existingUrls = new Set(responseOverrideRules.map(r => r.urlPattern));
                const added = incoming.filter(r => !existingUrls.has(r.urlPattern));
                nextRules = responseOverrideRules.concat(added);
            } else {
                nextRules = responseOverrideRules.concat(incoming);
            }
            nextRules = reassignRulePriorities(nextRules);
            await persistRules(nextRules);
            return { imported: incoming.length, mode, total: nextRules.length };
        }

        case 'settings.get': {
            return { debugMode };
        }

        case 'settings.set': {
            if (typeof params.debugMode !== 'boolean') {
                throw new Error('debugMode (boolean) is required');
            }
            await persistDebugMode(params.debugMode);
            return { debugMode };
        }

        case 'logs.get': {
            const limit = Math.min(Math.max(parseInt(params.limit, 10) || 50, 1), LOG_LIMIT);
            const search = params.search ? String(params.search).toLowerCase() : '';
            const filterMethod = params.method ? String(params.method).toUpperCase() : '';

            const filtered = logs.filter((entry) => {
                if (search) {
                    const hay = `${entry.url || ''} ${entry.ruleId || ''} ${entry.source || ''}`.toLowerCase();
                    if (!hay.includes(search)) return false;
                }
                if (filterMethod && String(entry.method || '').toUpperCase() !== filterMethod) {
                    return false;
                }
                return true;
            });

            return {
                debugMode,
                total: logs.length,
                logs: filtered.slice(0, limit)
            };
        }

        case 'logs.clear': {
            logs.length = 0;
            broadcastLogs();
            return { cleared: true };
        }

        default:
            throw new Error(`Unknown RPC method: ${method}`);
    }
}

// --- Declarative Net Request Rules ---

function toBase64Unicode(text) {
    try {
        return btoa(unescape(encodeURIComponent(String(text))));
    } catch (e) {
        console.error('Base64编码失败:', e);
        return '';
    }
}

function buildDataUrlForRule(rule) {
    const contentType = rule.contentType || 'application/json; charset=utf-8';
    const body = typeof rule.responseData === 'string'
        ? rule.responseData
        : JSON.stringify(rule.responseData || {});
    const base64 = toBase64Unicode(body);
    return `data:${contentType};base64,${base64}`;
}

function getRuleMethods(rule) {
    if (!Array.isArray(rule.methods)) return SUPPORTED_METHODS.slice();
    const methods = Array.from(new Set(rule.methods
        .map(method => String(method || '').toUpperCase())
        .filter(method => SUPPORTED_METHODS.includes(method))));
    return methods.length > 0 ? methods : SUPPORTED_METHODS.slice();
}

function buildDnrCondition(rule) {
    const condition = {
        urlFilter: rule.urlPattern,
        resourceTypes: ['xmlhttprequest', 'other']
    };
    const methods = getRuleMethods(rule);
    if (methods.length !== SUPPORTED_METHODS.length) {
        condition.requestMethods = methods.map(method => method.toLowerCase());
    }
    return condition;
}

function shouldUseDnrRule(rule) {
    if (!rule || !rule.enabled || !rule.urlPattern) return false;
    if (rule.interceptMode === 'page') return false;

    // DNR redirects to data: URLs cannot carry a non-200 HTTP status.
    return (parseInt(rule.statusCode, 10) || 200) === 200;
}

function updateDeclarativeNetRequestRules() {
    try {
        chrome.declarativeNetRequest.getDynamicRules((existingRules) => {
            const existingRuleIds = existingRules.map(rule => rule.id);
            const rules = responseOverrideRules
                .filter(shouldUseDnrRule)
                .map((rule, index) => ({
                    id: index + 1,
                    priority: parseInt(rule.priority, 10) || 1,
                    action: {
                        type: 'redirect',
                        redirect: { url: buildDataUrlForRule(rule) }
                    },
                    condition: buildDnrCondition(rule)
                }));

            chrome.declarativeNetRequest.updateDynamicRules({
                removeRuleIds: existingRuleIds,
                addRules: rules
            }, () => {
                if (chrome.runtime.lastError) {
                    console.error('更新动态规则失败:', chrome.runtime.lastError);
                }
            });
        });
    } catch (error) {
        console.error('更新规则时发生错误:', error);
    }
}
