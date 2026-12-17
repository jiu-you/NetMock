# NetMock Remote MCP Server

零外部依赖（Node.js >= 18）的服务端 MCP Server + WebSocket 桥接服务，让远程服务器上的 AI 可以安全访问并实时修改本地 Chrome 浏览器中 NetMock 扩展的 Mock 规则与调试日志。

## 架构说明

```text
服务器上的 AI (MCP Client)
        │  Streamable HTTP (/mcp) / Legacy SSE (/sse) / stdio
        ▼
NetMock MCP Server (Node.js, 单端口 3847)
        ▲  wss://your-server/ws（由本地 Chrome NetMock 插件主动发起，穿透 NAT）
        │
本地 Chrome NetMock 扩展 (src/background.js)
        │  读写 chrome.storage.local -> DNR & 页面注入脚本自动热更新
```

## 快速启动

### 方式一：Chrome 商店用户 / 本机 AI 一键接入（最简单，免配 Token）

#### 1) 零后台模式（推荐：`npx -y netmock-mcp`）

发布到 npm 后，用户无需克隆仓库、无需手动起服务。在 NetMock 插件面板点击 **MCP 桥接 → 配置 → 复制配置**，粘贴到 Cursor / Claude Desktop / Claude Code / Windsurf 等本地 AI 的 MCP 配置即可：

```json
{
  "mcpServers": {
    "netmock": {
      "command": "npx",
      "args": ["-y", "netmock-mcp"]
    }
  }
}
```

（本地开发未发布 npm 前，可暂时把 `command` 设为 `node`、`args` 设为 `["d:/code/NetMock/mcp-server/src/cli.js"]`。）

#### 2) 本机常驻模式（支持 Streamable HTTP / SSE / 多 AI 客户端同时连接）

```bash
npx -y netmock-mcp serve
# 或在仓库根目录运行：
npm run mcp
```

默认仅监听 `127.0.0.1:3847`（仅本机可访问，不暴露到局域网，Token 可留空）：
- Chrome 插件：打开 NetMock 面板 → 左侧 **MCP 桥接** 直接打开开关即可（默认地址就是 `ws://127.0.0.1:3847/ws`）
- 本机 AI 客户端：
  - Streamable HTTP：`http://127.0.0.1:3847/mcp`
  - Legacy SSE：`http://127.0.0.1:3847/sse`
  - Stdio：`npx -y netmock-mcp`

---

### 发布到 npm（上架 Chrome 应用商店前执行一次）

```bash
cd mcp-server
npm login
npm pack --dry-run   # 检查打包内容（仅包含 src/ 与 README.md）
npm publish --access public
```

> 如果 `netmock-mcp` 包名已被占用，将 `mcp-server/package.json` 的 `name`（例如改为 `@你的用户名/netmock-mcp`）以及 `ui/src/tab/App.vue` 中的 `MCP_NPM_PACKAGE` 同步修改即可。

---

### 方式二：远程服务器部署（需设置 `NETMOCK_TOKEN`）

#### Node.js 启动（无需 `npm install`）

```bash
cd mcp-server
NETMOCK_TOKEN="replace-with-a-strong-random-token" PORT=3847 node src/index.js
```

Windows PowerShell：

```powershell
cd mcp-server
$env:NETMOCK_TOKEN="replace-with-a-strong-random-token"
$env:PORT="3847"
node src/index.js
```

### 方式 B：Docker 启动

```bash
cd mcp-server
docker build -t netmock-mcp-server .
docker run -d --name netmock-mcp \
  -p 3847:3847 \
  -e NETMOCK_TOKEN="replace-with-a-strong-random-token" \
  netmock-mcp-server
```

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | HTTP/WS 监听地址 |
| `PORT` | `3847` | HTTP/WS 监听端口（单端口复用） |
| `NETMOCK_TOKEN` | *(必填)* | Chrome 插件连接 `/ws` 的鉴权 Token |
| `MCP_TOKEN` | 复用 `NETMOCK_TOKEN` | AI 访问 `/mcp` / `/sse` 接口的独立 Token |
| `MCP_ALLOW_UNAUTHENTICATED` | `false` | 仅当 MCP 仅限本机访问且客户端不支持 Header 鉴权时设为 `true` |
| `RPC_TIMEOUT_MS` | `15000` | 单次等待插件响应的超时时间（毫秒） |

## 生产环境 Nginx 反向代理（推荐开启 `wss://`）

```nginx
server {
    listen 443 ssl http2;
    server_name mock-mcp.example.com;

    ssl_certificate     /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    # Chrome 插件 WebSocket 桥接
    location /ws {
        proxy_pass http://127.0.0.1:3847/ws;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 3600s;
    }

    # MCP Streamable HTTP & Legacy SSE
    location / {
        proxy_pass http://127.0.0.1:3847;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
    }
}
```

## 在 Chrome NetMock 插件中配置连接

1. 重新构建并加载插件（在仓库根目录运行 `npm run build`，并在 `chrome://extensions/` 重新加载 `NetMock` 目录）。
2. 打开 NetMock 管理面板，在左侧边栏点击 **远程 MCP → 配置**。
3. 开启 **启用远程 MCP**，填写：
   - **WebSocket 地址**：`wss://mock-mcp.example.com/ws`（本地联调可填 `ws://127.0.0.1:3847/ws`）
   - **鉴权 Token**：与服务端 `NETMOCK_TOKEN` 一致
   - **设备 ID / 备注**：自动生成，可按需修改
4. 点击 **保存并生效**，状态灯变为绿色 **已连接** 即表示桥接成功。

## 在服务器 AI / MCP 客户端中接入

### 1. Streamable HTTP（推荐，支持新版 MCP 客户端）

```json
{
  "mcpServers": {
    "netmock": {
      "url": "http://127.0.0.1:3847/mcp",
      "headers": {
        "Authorization": "Bearer replace-with-a-strong-random-token"
      }
    }
  }
}
```

### 2. Legacy SSE（兼容旧版 SSE 客户端，如部分 Dify / LangChain / 旧版 Cursor）

```json
{
  "mcpServers": {
    "netmock": {
      "url": "http://127.0.0.1:3847/sse",
      "headers": {
        "Authorization": "Bearer replace-with-a-strong-random-token"
      }
    }
  }
}
```

### 3. Stdio 模式（适用于仅支持 stdio 的服务端 CLI AI Agent）

保持 `node src/index.js` 作为后台服务运行，然后将 AI 客户端指向 `src/stdio.js`：

```json
{
  "mcpServers": {
    "netmock": {
      "command": "node",
      "args": ["/path/to/NetMock/mcp-server/src/stdio.js"],
      "env": {
        "NETMOCK_MCP_URL": "http://127.0.0.1:3847/mcp",
        "NETMOCK_TOKEN": "replace-with-a-strong-random-token"
      }
    }
  }
}
```

## 已开放的 MCP Tools

| Tool | 说明 |
| --- | --- |
| `list_clients` | 列出当前在线的所有 NetMock Chrome 浏览器实例 |
| `get_status` | 获取插件版本、规则数、调试模式开关和日志数量 |
| `list_rules` | 列出 Mock 规则（支持按 URL、启用状态、方法、状态码、模式过滤，及 `includeBody: false` 省 token） |
| `get_rule` | 根据 `id` 查看单条规则完整内容 |
| `create_rule` | 新建 Mock 规则（`responseData` 可直接传 JSON 对象或字符串） |
| `update_rule` | 按 `id` 局部修改规则 |
| `upsert_rule` | 按 `id` 或精确 `urlPattern` 存在则更新、不存在则新增 |
| `toggle_rule` | 批量或单条启用 / 禁用规则 |
| `delete_rule` | 批量或单条删除规则 |
| `import_rules` | 批量导入规则（`append` / `dedupe` / `overwrite`） |
| `set_debug_mode` | 开关实时拦截日志 |
| `get_logs` | 读取实时拦截日志以验证 Mock 是否命中 |
| `clear_logs` | 清空拦截日志 |

## 运行自动化测试

```bash
cd mcp-server
npm test
```
