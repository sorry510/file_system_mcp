# Personal Mac MCP

使用一台服务器作为 mcp 的服务端，本地电脑使用 wss 连接服务器，最终实现 gpt 的网页版操控本地电脑

## 必需品
- 一台服务器
- 一个域名+https配置


## 从项目目录启动

需要 Node.js 22.12 或更新版本。首次运行时用 `npm ci` 安装依赖。将网关地址和设备密钥写入项目根目录的 `.env`。

```dotenv
MAC_MCP_URL=wss://mcp.example.com/agent
MAC_MCP_DEVICE_KEY=replace-with-your-device-key
```

```sh
npm start
```

Shell 中已设置的同名环境变量优先。使用 `openssl rand -hex 32` 生成设备密钥，并在网关和 Mac 的受保护配置中保存同一个值。

## 文件和命令会话

在 Mac 的配置文件中用 `MAC_MCP_WORKSPACE` 指定一个绝对目录，启用目录、文件读取和图片预览。网页 MCP 通过 OAuth 授权，Mac CLI 用设备密钥连接网关。Mac CLI 可通过现有的 `npm start` 在无交互终端的环境中运行。 [工具与访问范围](doc/stages/stage-07-desktop-commander-compatibility.md)

文件工具支持大文本续读、批量预览、Excel 和 Word 读写、PDF 页面操作、移动和搜索。`MAC_MCP_WORKSPACE` 指定可读写的绝对目录，支持 `/` 和用户主目录。写入受 macOS 文件权限和受保护路径检查约束。 [文件操作与配置](doc/stages/stage-08-file-operations.md)

Stage 9 通过 Mac 本机 Shell 直接运行已安装的命令和脚本，支持管道、重定向、增量输出、交互和终止。任务在 WebSocket 断开或 CLI 重启后继续运行，重连后可用 `list_sessions` 找回 `task_id`。 [Stage 9 命令接口、任务恢复与 WSS 日志](doc/stages/stage-09-command-sessions.md)

Stage 10 在 ChatGPT 网页内提供文件预览、按需展开的目录树和 Markdown 编辑。运行 `read_file` 或 `list_directory` 打开面板。Markdown 写入受工作区和文件版本约束。 [Stage 10 网页文件面板](doc/stages/stage-10-workspace-ui.md)

Stage 11 复用 Mac 本地文件读取进程，并可使用工作区之外的 `rg` 加速普通文本搜索。 [Stage 11 实现与基准](doc/stages/stage-11-workspace-performance.md)

## 单窗口操作

在 Mac 编译 Swift 辅助程序并选择一个前台窗口后，`remote` 可以提供截图和控件点击。 [Stage 4 编译、权限和配置](doc/stages/stage-04-desktop-control.md)

## 本地打包与联调

```sh
mkdir -p dist
npm pack --pack-destination dist
npx --yes --package ./dist/personal-mac-mcp-0.1.0.tgz -- personal-mac-mcp remote --help
npm test
```

CLI 测试用 OpenSSL 生成临时证书，在回环地址启动 WSS 测试网关。Go 的 Stage 2 集成测试会启动实际 CLI，并将 MCP 返回的 `mac_ping` 标记与终端输出比对。 [设备协议与联调命令](doc/stages/stage-02-agent-websocket.md)

## Go 网关

从源码仓库的 `server/` 编译和启动一个 Go 进程，提供内置 OAuth 和 MCP `server_ping`。配置 `MAC_MCP_DEVICE_KEY` 后，同一程序接收 `/agent` 连接并提供 Mac 工具。 [网关启动](doc/stages/stage-01-mcp-ingress.md) · [设备配置](doc/stages/stage-02-agent-websocket.md) · [整体方案](doc/README.md)

部署、停止、轮换密钥及排错见 Stage 5。 [个人运行说明](doc/stages/stage-05-operations.md)
