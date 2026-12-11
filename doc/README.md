# ChatGPT 远程操作个人 Mac 开发方案

用 ChatGPT 网页版访问自己的一台 Mac。服务器提供 Remote MCP，Mac 端在终端用 `personal-mac-mcp remote` 主动连回服务器。第一个端到端里程碑是在 ChatGPT 里调用 `mac_ping`，拿到与 Mac 终端一致的标记。日用版支持经授权访问指定文件，并运行白名单内的 macOS 系统命令。

## 当前进度

- Mac 端 CLI `0.1.0` 使用 Node.js 和 `ws`，在终端启动，按 Ctrl+C 断开。本地 TLS 测试已验证设备密钥、过期请求拒绝、响应与重连。 [Mac CLI 使用说明](../README.md)
- Go 网关已实现 `/mcp`、OAuth 授权与令牌端点，以及只读的 `server_ping`。Stage 1 已通过本地联调，公网验收暂缓。 [网关启动方式](stages/stage-01-mcp-ingress.md)
- Stage 2 的 `/agent` 与 `mac_ping` 已实现。本地 MCP 客户端能通过 Go 网关调用真实 Mac CLI，得到与终端一致的标记。 [设备配置与联调](stages/stage-02-agent-websocket.md)
- Stage 3 的工作区读取和目录列表已通过本地端到端测试。 [Stage 3 配置和联调](stages/stage-03-development-tools.md)
- Stage 4 的窗口截图和点击已实现，并通过本机临时窗口测试。网页端的图片识别和动作确认待验收。 [Stage 4 配置和联调](stages/stage-04-desktop-control.md)
- Stage 5 已补齐安装、启停和密钥轮换说明。本地通过 HTTPS 反代验证重连和旧凭据撤回，公网和实际 Mac 睡眠恢复待验收。 [Stage 5 个人运行说明](stages/stage-05-operations.md)

## 两条连接

```mermaid
flowchart LR
    subgraph Gateway["个人服务器 · 同一个 Go 程序"]
        OAuth["OAuth 授权与令牌"]
        MCP["/mcp · Streamable HTTP"]
        Agent["/agent · WSS"]
        MCP -->|"校验访问令牌"| OAuth
        MCP <-->|"设备工具请求与结果"| Agent
    end
    Web["ChatGPT 网页端"] <-->|"OAuth 授权"| OAuth
    Web -->|"HTTPS · OAuth 访问令牌"| MCP
    Mac["Mac · npx remote"] <-->|"Mac 主动连接 · 设备密钥"| Agent
    Mac --> Files["授权的 Mac 文件"]
    Mac --> Commands["Mac 本机命令会话"]
```

| 组件 | 负责的内容 |
| --- | --- |
| 内置 OAuth | 网关用服务器配置的一把所有者密钥确认授权。支持 ChatGPT CIMD、授权码与 PKCE S256，令牌绑定到网关的 `/mcp`。 |
| 网关 `/mcp` | 使用官方 MCP SDK 提供 Streamable HTTP。校验网页访问令牌、工具名称与参数。 |
| 网关 `/agent` | 检查设备专用密钥，接收一个已认证且就绪的 Mac 连接，关联请求与结果。 |
| Mac CLI | 校验服务器证书并主动连回。在本机配置的范围内访问文件、运行受控系统命令和操作指定窗口。 |

网关在 `server/`，使用 Go 和官方 MCP SDK。OAuth 和 MCP 一起编译、部署和启动。Mac 端沿用 Node.js 的 `remote` CLI。域名通过 `MCP_PUBLIC_ORIGIN` 配置，授权服务器的发行方标识和 MCP 资源地址从同一个值派生。 [Go MCP SDK](https://pkg.go.dev/github.com/modelcontextprotocol/go-sdk/mcp#NewStreamableHTTPHandler) · [ChatGPT OAuth 文档](https://developers.openai.com/plugins/build/auth)

## 一次调用如何完成

1. Mac 用户启动 `remote`。CLI 使用设备密钥在 `/agent` 上完成 WSS 握手，发送 `ready`，网关将这条连接标为可用。
2. ChatGPT 打开网关的 OAuth 同意页。所有者输入密钥确认授权，网关向 ChatGPT 签发访问令牌。调用工具时网关验证令牌，并为需要 Mac 执行的请求生成 ID 和截止时间。
3. 网关沿当前连接转发已注册的工具和参数。Mac 再按本机配置校验，返回同一 ID 的结果。网关验证结果结构，再包装成 MCP 工具结果。
4. 网关检测设备离线或调用超时时结束等待。Mac 重连后接收新请求。已经发出的操作结果不明时，先核实设备状态再决定是否重试。

服务器用一个进程处理授权和两条连接。设备侧只维护一个有效 Mac 连接及一个在途设备调用。HTTPS 与 WSS 交给服务器的 TLS 反向代理，Mac 只需要出站到服务器。OAuth 令牌用于网页入口，WSS 使用独立设备密钥。日志只保留请求 ID、工具名、状态和耗时。文件内容和截图会随调用结果到达网关与 ChatGPT。 [MCP Streamable HTTP 规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) · [设备消息协议](stages/stage-02-agent-websocket.md)

Desktop Commander 参考范围是 `remote` 的命令行体验和设备本地执行。单人版用一条 WSS 连接完成转发，省去托管产品的多账号、设备配对服务、用量额度和持久队列。设置的消息大小、超时和并发上限用于控制运行资源。 [上游设备端启动](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/c747342f9d1cc42936ae054bd60959352a7f1f57/src/npm-scripts/remote.ts#L86-L105) · [上游设备端转发](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/c747342f9d1cc42936ae054bd60959352a7f1f57/src/remote-device/README.md#how-it-works)

## Stage 路线图

| Stage | 前置条件 | 阶段验收 | 当前状态 |
| --- | --- | --- | --- |
| [0 选型与部署条件](stages/stage-00-validation.md) | 目标 ChatGPT 账号与自己的 Mac | 定下网关技术、认证方式和部署条件 | Go 与内置 OAuth 已定，域名待定 |
| [1 网关 OAuth 和服务器测试调用](stages/stage-01-mcp-ingress.md) | Go 和内置 OAuth 已定，公网验收需要域名与 HTTPS | ChatGPT OAuth 登录后能发现并调用 `server_ping` | 本地联调通过，公网验收暂缓 |
| [2 WSS 设备通道与端到端联调](stages/stage-02-agent-websocket.md) | 已实现的 MCP 入口与现有 CLI | ChatGPT 返回和 Mac 终端一致的 `mac_ping` 标记 | 本地端到端通过，网页端联调暂缓 |
| [3 日用文件](stages/stage-03-development-tools.md) | Stage 2 本地链路可用，公网验收需要域名与 HTTPS | 网页端读取一份真实授权文件 | 本地端到端通过 |
| [4 单窗口操作](stages/stage-04-desktop-control.md) | Stage 2 本地链路、Mac 屏幕录制与辅助功能权限 | 已授权窗口完成截图、点击、复查 | 截图与点击本地通过，网页端待验收 |
| [5 个人运行交付](stages/stage-05-operations.md) | Stage 3 的本地日用流程可用 | 按说明启动、停用、撤销、恢复并完成同一日用流程 | 部署材料齐备，本地恢复通过，公网待验收 |
| [6 版本发布与按需扩展](stages/stage-06-alternatives.md) | 有 npm 发布或新增能力的实际需求 | 通过所选项的验证 | 按需 |
| [7 文件工具与 Desktop Commander 兼容](stages/stage-07-desktop-commander-compatibility.md) | Stage 5 实际可连通 | 读取文本分页或图片、查看目录和文件属性 | 源码已实现，网页版待验收 |
| [8 文件操作与搜索](stages/stage-08-file-operations.md) | 写入需将工作区设置为具体项目目录 | 在临时工作区验证批量读取、写入、追加、精确编辑、移动、搜索和路径限制 | 源码已实现，网页版待验收 |
| [9 Mac 本机命令会话](stages/stage-09-command-sessions.md) | Mac CLI 连接网关 | 在无 TTY 的环境中验证 Python 脚本、Shell 组合、输出分页、交互、任务持久化、断线恢复和 WSS 日志 | 本地端到端通过，网页版待验收 |
| [10 ChatGPT 网页文件面板](stages/stage-10-workspace-ui.md) | OAuth 和 Mac CLI 链路可用，已配置工作区 | 打开目录、按需预览、编辑 Markdown，并验证并发保存冲突 | 本地端到端通过，网页版待验收 |
| [11 Mac 文件读取与搜索提速](stages/stage-11-workspace-performance.md) | Mac CLI 已配置工作区，ripgrep 按需安装 | 同一批文件比较常驻读取、批量读取与递归搜索，核对结果和取消行为 | 本地端到端通过，8 文件批量流程实测 80.2 倍 |

主线是 **Stage 0 → 1 → 2 → 3 → 5**。Stage 2 完成技术闭环，Stage 3 和 Stage 5 完成个人日用版。Stage 4 通过 Mac 本机配置按需启用，仍用同一个 CLI 启停。Stage 6 包括 Registry 发布和其他扩展。
