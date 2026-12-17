const SERVER_INFO = {
    name: 'netmock-mcp-server',
    version: '1.0.0'
};

const SUPPORTED_PROTOCOL_VERSIONS = [
    '2025-03-26',
    '2024-11-05'
];

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

const CLIENT_ID_PROP = {
    type: 'string',
    description: 'Target Chrome extension clientId. Optional when only one browser is connected.'
};

const RULE_SCHEMA_PROPS = {
    urlPattern: {
        type: 'string',
        description: 'URL pattern to match (supports wildcards like https://api.example.com/v1/users/* or substring match).'
    },
    responseData: {
        description: 'Mock response body. Can be a JSON string, plain text, or a JSON object/array (objects/arrays will be pretty-printed to JSON).'
    },
    statusCode: {
        type: 'integer',
        minimum: 100,
        maximum: 599,
        description: 'HTTP response status code (default 200).'
    },
    contentType: {
        type: 'string',
        description: 'Response Content-Type header (default "application/json; charset=utf-8").'
    },
    methods: {
        type: 'array',
        items: { type: 'string', enum: HTTP_METHODS },
        description: 'HTTP methods to intercept (defaults to all methods).'
    },
    interceptMode: {
        type: 'string',
        enum: ['auto', 'dnr', 'page'],
        description: 'Interception mode: "auto" (recommended), "page" (JS injection), or "dnr" (network layer, only supports statusCode 200).'
    },
    enabled: {
        type: 'boolean',
        description: 'Whether this mock rule is enabled (default true).'
    }
};

export const MCP_TOOLS = [
    {
        name: 'list_clients',
        description: 'List all NetMock Chrome extension instances currently connected to this MCP server.',
        inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false
        }
    },
    {
        name: 'get_status',
        description: 'Get runtime status (version, rule counts, debug mode, log count) of a connected NetMock Chrome extension.',
        inputSchema: {
            type: 'object',
            properties: {
                clientId: CLIENT_ID_PROP
            },
            additionalProperties: false
        }
    },
    {
        name: 'list_rules',
        description: 'List mock rules configured in Chrome NetMock with optional filtering.',
        inputSchema: {
            type: 'object',
            properties: {
                clientId: CLIENT_ID_PROP,
                search: { type: 'string', description: 'Substring filter on urlPattern.' },
                enabled: { type: 'boolean', description: 'Filter by enabled status.' },
                method: { type: 'string', enum: HTTP_METHODS, description: 'Filter rules matching this HTTP method.' },
                statusCode: { type: 'integer', description: 'Filter by exact HTTP status code.' },
                interceptMode: { type: 'string', enum: ['auto', 'dnr', 'page'], description: 'Filter by interceptMode.' },
                includeBody: { type: 'boolean', description: 'Include full responseData in results (default true). Set false for compact listing.' }
            },
            additionalProperties: false
        }
    },
    {
        name: 'get_rule',
        description: 'Get full details of a single NetMock rule by its ID.',
        inputSchema: {
            type: 'object',
            properties: {
                clientId: CLIENT_ID_PROP,
                id: { type: 'string', description: 'Rule ID.' }
            },
            required: ['id'],
            additionalProperties: false
        }
    },
    {
        name: 'create_rule',
        description: 'Create a new API mock rule in Chrome NetMock. Changes take effect immediately.',
        inputSchema: {
            type: 'object',
            properties: {
                clientId: CLIENT_ID_PROP,
                ...RULE_SCHEMA_PROPS
            },
            required: ['urlPattern', 'responseData'],
            additionalProperties: false
        }
    },
    {
        name: 'update_rule',
        description: 'Update fields of an existing NetMock rule by its ID. Only provided fields are modified.',
        inputSchema: {
            type: 'object',
            properties: {
                clientId: CLIENT_ID_PROP,
                id: { type: 'string', description: 'ID of the rule to update.' },
                ...RULE_SCHEMA_PROPS
            },
            required: ['id'],
            additionalProperties: false
        }
    },
    {
        name: 'upsert_rule',
        description: 'Create a mock rule or update an existing rule matching the same id or exact urlPattern.',
        inputSchema: {
            type: 'object',
            properties: {
                clientId: CLIENT_ID_PROP,
                id: { type: 'string', description: 'Optional existing rule ID to match.' },
                ...RULE_SCHEMA_PROPS
            },
            required: ['urlPattern', 'responseData'],
            additionalProperties: false
        }
    },
    {
        name: 'toggle_rule',
        description: 'Enable or disable one or more NetMock rules.',
        inputSchema: {
            type: 'object',
            properties: {
                clientId: CLIENT_ID_PROP,
                id: { type: 'string', description: 'Single rule ID.' },
                ids: { type: 'array', items: { type: 'string' }, description: 'Multiple rule IDs.' },
                enabled: { type: 'boolean', description: 'Target enabled state (true or false).' }
            },
            required: ['enabled'],
            additionalProperties: false
        }
    },
    {
        name: 'delete_rule',
        description: 'Delete one or more NetMock rules by ID.',
        inputSchema: {
            type: 'object',
            properties: {
                clientId: CLIENT_ID_PROP,
                id: { type: 'string', description: 'Single rule ID to delete.' },
                ids: { type: 'array', items: { type: 'string' }, description: 'Multiple rule IDs to delete.' }
            },
            additionalProperties: false
        }
    },
    {
        name: 'import_rules',
        description: 'Batch import mock rules into Chrome NetMock.',
        inputSchema: {
            type: 'object',
            properties: {
                clientId: CLIENT_ID_PROP,
                mode: {
                    type: 'string',
                    enum: ['append', 'dedupe', 'overwrite'],
                    description: 'Import strategy: append (default), dedupe (skip existing urlPattern), or overwrite (replace all rules).'
                },
                rules: {
                    type: 'array',
                    description: 'Array of rule objects to import.',
                    items: {
                        type: 'object',
                        properties: RULE_SCHEMA_PROPS,
                        required: ['urlPattern', 'responseData']
                    }
                }
            },
            required: ['rules'],
            additionalProperties: false
        }
    },
    {
        name: 'set_debug_mode',
        description: 'Enable or disable NetMock live interception logging (debugMode).',
        inputSchema: {
            type: 'object',
            properties: {
                clientId: CLIENT_ID_PROP,
                enabled: { type: 'boolean', description: 'Whether debug logging is enabled.' }
            },
            required: ['enabled'],
            additionalProperties: false
        }
    },
    {
        name: 'get_logs',
        description: 'Retrieve recent intercepted request logs from Chrome NetMock (requires debugMode enabled to record logs).',
        inputSchema: {
            type: 'object',
            properties: {
                clientId: CLIENT_ID_PROP,
                limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Max number of log entries to return (default 50).' },
                search: { type: 'string', description: 'Filter logs by URL, ruleId, or source.' },
                method: { type: 'string', enum: HTTP_METHODS, description: 'Filter logs by HTTP method.' }
            },
            additionalProperties: false
        }
    },
    {
        name: 'clear_logs',
        description: 'Clear all recorded interception logs in Chrome NetMock.',
        inputSchema: {
            type: 'object',
            properties: {
                clientId: CLIENT_ID_PROP
            },
            additionalProperties: false
        }
    }
];

function jsonRpcResult(id, result) {
    return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id, code, message, data) {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    return { jsonrpc: '2.0', id, error };
}

async function executeTool(bridge, name, args = {}) {
    const { clientId, ...params } = args || {};

    switch (name) {
        case 'list_clients':
            return { clients: bridge.listClients() };
        case 'get_status':
            return await bridge.call(clientId, 'status.get', {});
        case 'list_rules':
            return await bridge.call(clientId, 'rules.list', params);
        case 'get_rule':
            return await bridge.call(clientId, 'rules.get', params);
        case 'create_rule':
            return await bridge.call(clientId, 'rules.create', params);
        case 'update_rule':
            return await bridge.call(clientId, 'rules.update', params);
        case 'upsert_rule':
            return await bridge.call(clientId, 'rules.upsert', params);
        case 'toggle_rule':
            return await bridge.call(clientId, 'rules.toggle', params);
        case 'delete_rule':
            return await bridge.call(clientId, 'rules.delete', params);
        case 'import_rules':
            return await bridge.call(clientId, 'rules.import', params);
        case 'set_debug_mode':
            return await bridge.call(clientId, 'settings.set', { debugMode: params.enabled });
        case 'get_logs':
            return await bridge.call(clientId, 'logs.get', params);
        case 'clear_logs':
            return await bridge.call(clientId, 'logs.clear', {});
        default:
            throw new Error(`Unknown tool: ${name}`);
    }
}

export async function handleMcpMessage(bridge, message) {
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') {
        return jsonRpcError(null, -32600, 'Invalid Request');
    }

    const { id, method, params } = message;
    const isNotification = id === undefined || id === null;

    if (typeof method !== 'string') {
        return isNotification ? null : jsonRpcError(id, -32600, 'Invalid Request: method must be a string');
    }

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        return null;
    }

    if (method === 'ping') {
        return isNotification ? null : jsonRpcResult(id, {});
    }

    if (method === 'initialize') {
        const requested = params && typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : SUPPORTED_PROTOCOL_VERSIONS[0];

        return jsonRpcResult(id, {
            protocolVersion,
            capabilities: {
                tools: { listChanged: false }
            },
            serverInfo: SERVER_INFO,
            instructions: 'Use these tools to inspect and modify API mock rules and debug logs in connected NetMock Chrome browser extensions.'
        });
    }

    if (method === 'tools/list') {
        return jsonRpcResult(id, { tools: MCP_TOOLS });
    }

    if (method === 'resources/list') {
        return jsonRpcResult(id, { resources: [] });
    }

    if (method === 'prompts/list') {
        return jsonRpcResult(id, { prompts: [] });
    }

    if (method === 'tools/call') {
        const toolName = params && params.name;
        const toolArgs = (params && params.arguments) || {};
        if (!toolName || typeof toolName !== 'string') {
            return jsonRpcError(id, -32602, 'Invalid params: tool name is required');
        }

        const exists = MCP_TOOLS.some((t) => t.name === toolName);
        if (!exists) {
            return jsonRpcError(id, -32602, `Unknown tool: ${toolName}`);
        }

        try {
            const result = await executeTool(bridge, toolName, toolArgs);
            return jsonRpcResult(id, {
                content: [
                    {
                        type: 'text',
                        text: JSON.stringify(result, null, 2)
                    }
                ]
            });
        } catch (err) {
            return jsonRpcResult(id, {
                isError: true,
                content: [
                    {
                        type: 'text',
                        text: `Error: ${err && err.message ? err.message : String(err)}`
                    }
                ]
            });
        }
    }

    return isNotification ? null : jsonRpcError(id, -32601, `Method not found: ${method}`);
}
