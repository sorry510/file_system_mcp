# Personal Mac MCP

Mac 端在终端运行 `personal-mac-mcp remote`。它主动通过 WSS 连接自己的 MCP 网关，用独立的设备密钥认证。连接后会在终端显示本次启动生成的测试标记，按 Ctrl+C 断开。

## 从项目目录启动

需要 Node.js 22.12 或更新版本。

```sh
npm ci
npx --yes . remote --help
```

连接时，将网关地址和设备密钥保存在仅自己可读取的配置文件中。

```dotenv
MAC_MCP_URL=wss://mcp.example.com/agent
MAC_MCP_DEVICE_KEY=replace-with-your-device-key
```

```sh
npx --yes . remote --env-file "$HOME/.config/personal-mac-mcp/remote.env"
```

`--env-file` 指向你保存的配置。也可以直接设置这两个环境变量，环境变量优先。使用 `openssl rand -hex 32` 生成设备密钥，并在网关和 Mac 的受保护配置中保存同一个值。

## 文件和预设任务

在 Mac 的配置文件中用 `MAC_MCP_WORKSPACE` 指定一个绝对目录，启用 `read_file` 和 `list_files`。需要短任务时，再用 `MAC_MCP_TASK_FILE` 指向本机的预设 JSON，启用 `run_task`。 [Stage 3 配置和联调](doc/stages/stage-03-development-tools.md)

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
