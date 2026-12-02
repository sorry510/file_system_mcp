# ChatGPT 远程操作个人 Mac 开发方案

用 ChatGPT 网页版访问自己的一台 Mac。服务器提供 Remote MCP，Mac 端在终端用 `personal-mac-mcp remote` 主动连回服务器。第一个端到端里程碑是在 ChatGPT 里调用 `mac_ping`，拿到与 Mac 终端一致的标记。日用版接着支持读取指定工作区，按需运行一项预设任务。

## 当前进度

- Mac 端 CLI `0.1.0` 已实现。使用 Node.js 和 `ws`，在终端启动，按 Ctrl+C 断开。当前支持 `mac_ping`。本地 TLS 测试已验证设备密钥、过期请求拒绝、响应与重连。源码和本地 npm 包都已验证 `npx` 入口。 [Mac CLI 使用说明](../README.md)
- ChatGPT 自定义 MCP 界面已确认提供 OAuth 和无需身份验证。首版采用 OAuth。实际 OAuth 登录和操作型工具权限由 Stage 1 联调确认。
- 网关的 `/mcp` 与 `/agent` 仍待实现。网关语言、部署域名和 OAuth 服务在 Stage 0 定案。

## 两条连接

```mermaid
flowchart LR
    Web["ChatGPT 网页端"] -->|"HTTPS /mcp · OAuth 访问令牌"| Gateway["个人服务器 · MCP 网关"]
    Mac["Mac · npx remote"] <-->|"Mac 主动连接 WSS /agent · 设备密钥"| Gateway
    IdP["现成 OAuth 服务"] -.->|"用户授权后签发访问令牌"| Web
    Mac --> Tools["个人工作区和预设任务"]
```

| 组件 | 负责的内容 |
| --- | --- |
| OAuth 服务 | 登录、用户授权和访问令牌。用现有 MCP 兼容服务，网关配置唯一允许的 `iss` 和 `sub`。 |
| 网关 `/mcp` | 使用官方 MCP SDK 提供 Streamable HTTP。校验网页访问令牌、工具名称与参数。 |
| 网关 `/agent` | 检查设备专用密钥，接收一个已认证且就绪的 Mac 连接，关联请求与结果。 |
| Mac CLI | 校验服务器证书并主动连回。检查 Mac 本机允许的工具、目录和任务，执行后回传结果。 |

服务器默认推荐 TypeScript + Node.js，便于沿官方 SDK 验证 ChatGPT 和 OAuth。熟悉 Go 且偏好单二进制部署时，可选择官方 Go SDK。两条路线使用相同的 HTTP 与 WSS 合同。实现时可把网关放在独立的 `server/` 目录，沿用当前的 Mac CLI npm 包。 [TypeScript MCP SDK](https://ts.sdk.modelcontextprotocol.io/v2/serving/authorization) · [Go MCP SDK](https://pkg.go.dev/github.com/modelcontextprotocol/go-sdk/mcp#NewStreamableHTTPHandler) · [ChatGPT OAuth 文档](https://developers.openai.com/plugins/build/auth)

## 一次调用如何完成

1. Mac 用户启动 `remote`。CLI 使用设备密钥在 `/agent` 上完成 WSS 握手，发送 `ready`，网关将这条连接标为可用。
2. ChatGPT 用户完成 OAuth 授权。调用工具时网关验证访问令牌，并为需要 Mac 执行的请求生成 ID 和截止时间。
3. 网关沿当前连接转发已注册的工具和参数。Mac 再按本机配置校验，返回同一 ID 的结果。网关验证结果结构，再包装成 MCP 工具结果。
4. 网关检测设备离线或调用超时时结束等待。Mac 重连后接收新请求。已经发出的操作结果不明时，先核实设备状态再决定是否重试。

服务器用一个进程处理两条连接，内存只维护一个有效 Mac 连接及一个在途设备调用。HTTPS 与 WSS 交给服务器的 TLS 反代，Mac 只需要出站到服务器。OAuth 令牌用于网页入口，WSS 使用另一把设备密钥。日志只保留请求 ID、工具名、状态和耗时。文件内容和截图会随调用结果到达网关与 ChatGPT。 [MCP Streamable HTTP 规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) · [设备消息协议](stages/stage-02-agent-websocket.md)

Desktop Commander 参考范围是 `remote` 的命令行体验和设备本地执行。单人版用一条 WSS 连接完成转发，省去托管产品的多账号、设备配对服务、用量额度和持久队列。设置的消息大小、超时和并发上限用于控制运行资源。 [上游设备端启动](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/c747342f9d1cc42936ae054bd60959352a7f1f57/src/npm-scripts/remote.ts#L86-L105) · [上游设备端转发](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/c747342f9d1cc42936ae054bd60959352a7f1f57/src/remote-device/README.md#how-it-works)

## Stage 路线图

| Stage | 前置条件 | 阶段验收 | 当前状态 |
| --- | --- | --- | --- |
| [0 选型与部署条件](stages/stage-00-validation.md) | 目标 ChatGPT 账号与自己的 Mac | 定下网关语言、域名、OAuth 服务和第一个个人用例 | 已确认 ChatGPT 入口和 Mac CLI 形态 |
| [1 网关 OAuth 和服务器测试调用](stages/stage-01-mcp-ingress.md) | Stage 0 的服务与认证选择 | ChatGPT OAuth 登录后能发现并调用 `server_ping` | 待开发 |
| [2 WSS 设备通道与端到端联调](stages/stage-02-agent-websocket.md) | Stage 1 的 MCP 入口与现有 CLI | ChatGPT 返回和 Mac 终端一致的 `mac_ping` 标记 | CLI 已验证，待实现网关 |
| [3 日用文件和预设任务](stages/stage-03-development-tools.md) | Stage 2 通过 | 网页端读取一份真实授权文件，按需完成一次预设任务 | 待开发 |
| [4 单窗口操作](stages/stage-04-desktop-control.md) | Stage 2 通过，实际需要操作其他应用 | 已授权窗口完成截图、点击、复查 | 可选 |
| [5 个人运行交付](stages/stage-05-operations.md) | Stage 3 或选定的日用流程已验收 | 按说明启动、停用、撤销、恢复并完成同一日用流程 | 待开发 |
| [6 版本发布与按需扩展](stages/stage-06-alternatives.md) | 有 npm 发布或新增能力的实际需求 | 通过所选项的验证 | 按需 |

主线是 **Stage 0 → 1 → 2 → 3 → 5**。Stage 2 完成技术闭环，Stage 3 和 Stage 5 完成个人日用版。Stage 4 只在需要控制其他应用窗口时加入，Mac 仍用同一个 CLI 启停。Stage 6 包括 Registry 发布和其他扩展。
