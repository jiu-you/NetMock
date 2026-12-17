#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNetMockServer } from './index.js';
import { startStdioBridge } from './stdio.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'));

function printHelp() {
    console.log(`netmock-mcp v${pkg.version} - MCP Server & WebSocket Bridge for NetMock Chrome Extension

Usage:
  npx -y netmock-mcp [options]          Start MCP over stdio (auto-starts local WS bridge on 127.0.0.1:3847)
  npx -y netmock-mcp serve [options]    Start standalone HTTP/SSE/WebSocket MCP server daemon

Options:
  -p, --port <port>     Port for local WS/HTTP bridge (default: 3847, or PORT env)
      --host <host>     Bind host for "serve" mode (default: 127.0.0.1 with --local, else 0.0.0.0)
      --token <token>   Auth token (optional in local 127.0.0.1 mode; required for remote bind)
      --url <mcpUrl>    Existing MCP HTTP URL for stdio proxy (default: http://127.0.0.1:<port>/mcp)
      --local           Force local 127.0.0.1 mode (no token required unless --token is passed)
  -v, --version         Print version
  -h, --help            Print this help message
`);
}

function parseArgs(argv) {
    const args = argv.slice(2);
    let command = 'stdio';
    const opts = {
        port: undefined,
        host: undefined,
        token: undefined,
        mcpUrl: undefined,
        local: false,
        help: false,
        version: false
    };

    let i = 0;
    if (args[0] && !args[0].startsWith('-')) {
        command = args[0];
        i = 1;
    }

    for (; i < args.length; i++) {
        const arg = args[i];
        if (arg === '-h' || arg === '--help') {
            opts.help = true;
        } else if (arg === '-v' || arg === '--version') {
            opts.version = true;
        } else if (arg === '--local') {
            opts.local = true;
        } else if (arg === '--serve' || arg === '--http') {
            command = 'serve';
        } else if ((arg === '-p' || arg === '--port') && args[i + 1]) {
            opts.port = Number(args[++i]);
        } else if (arg.startsWith('--port=')) {
            opts.port = Number(arg.slice('--port='.length));
        } else if (arg === '--host' && args[i + 1]) {
            opts.host = args[++i];
        } else if (arg.startsWith('--host=')) {
            opts.host = arg.slice('--host='.length);
        } else if (arg === '--token' && args[i + 1]) {
            opts.token = args[++i];
        } else if (arg.startsWith('--token=')) {
            opts.token = arg.slice('--token='.length);
        } else if (arg === '--url' && args[i + 1]) {
            opts.mcpUrl = args[++i];
        } else if (arg.startsWith('--url=')) {
            opts.mcpUrl = arg.slice('--url='.length);
        }
    }

    return { command, opts };
}

const { command, opts } = parseArgs(process.argv);

if (opts.version) {
    console.log(pkg.version);
    process.exit(0);
}

if (opts.help) {
    printHelp();
    process.exit(0);
}

if (command === 'serve' || command === 'server') {
    const isExplicitRemote = Boolean(opts.host && opts.host !== '127.0.0.1' && opts.host !== 'localhost' && opts.host !== '::1');
    const localMode = opts.local || (!isExplicitRemote && !process.env.HOST && !opts.token && !process.env.NETMOCK_TOKEN);
    const server = createNetMockServer({
        host: opts.host,
        port: opts.port,
        token: opts.token,
        localMode
    });
    server.start().catch((err) => {
        console.error('[netmock-mcp] Failed to start:', err.message);
        process.exit(1);
    });
    const shutdown = () => server.stop().finally(() => process.exit(0));
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
} else if (command === 'stdio') {
    startStdioBridge({
        port: opts.port,
        token: opts.token,
        mcpUrl: opts.mcpUrl
    });
} else {
    console.error(`Unknown command: ${command}`);
    printHelp();
    process.exit(1);
}
