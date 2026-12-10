# Stage 9 Mac 本机命令会话

[返回开发方案](../README.md)

Go 网关把命令会话请求转发到 Mac。CLI 用当前 macOS 用户的系统 Shell 运行命令。打开 Mac 上运行 `npm start` 的交互终端，按提示批准。此阶段对照 DesktopCommanderMCP v0.3.5 的终端工具。 [上游参数](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/d8a8b1198ce7de0928b6865e92a7c0ea37ba4f6b/src/tools/schemas.ts#L23-L51) · [上游会话实现](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/d8a8b1198ce7de0928b6865e92a7c0ea37ba4f6b/src/terminal-manager.ts)

## 运行命令

- 可以运行 Mac 上已安装的 Python、Node、Git 和其他命令，使用参数、管道、重定向和多条命令组合。Shell 查找程序时使用 CLI 启动终端的绝对 `PATH` 路径和常用系统路径。
- `shell` 可选 `zsh`、`bash` 或 `sh`，也接受对应的 `/bin/...` 绝对路径。默认使用 CLI 启动环境中的受支持 Shell，其次使用 `zsh`。
- 普通命令在 `MAC_MCP_WORKSPACE` 中启动。省略工作区时从 CLI 启动目录运行。例子 `python3 "scripts/report.py" | head -n 20`。
- 命令以当前 macOS 用户的权限执行。批准时请核对完整命令及其路径。命令可以访问工作区之外的文件，输出可以发给远程 AI。CLI 的认证密钥和其他父进程环境变量不会自动传给子进程。

## 本机授权和拦截

Mac 终端显示完整命令、所选 Shell 和起始目录。输入一次性验证码即批准本次执行与输出读取。交互输入也逐次批准。直接回车拒绝，后台启动或无交互终端时返回 `APPROVAL_REQUIRED`。OAuth 负责连接身份。

启动前分析 Shell 文本，对可识别的高风险操作返回 `COMMAND_DENIED`，例如 `sudo`、`rm`、`diskutil` 和 `shutdown`。检查涵盖管道、命令组合和常见包裹命令。Python、Node、项目脚本和其他程序的内部动作由对应程序执行，批准前要核对实际脚本及其用途。 [上游命令检查实现](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/d8a8b1198ce7de0928b6865e92a7c0ea37ba4f6b/src/command-manager.ts)

## 工具接口

| 工具 | 行为 |
| --- | --- |
| `start_process` | `command`、`timeout_ms`、可选 `shell`、`verbose_timing`、`origin`。返回本机 PID、初始输出和会话状态。 |
| `read_process_output` | `pid`、`timeout_ms`、`offset`、`length`、`verbose_timing`。默认 `offset: 0` 自上次增量读取继续，正数按行定位，负数从末尾定位。可把 `next_cursor` 作为 `cursor` 按字节续读。 |
| `interact_with_process` | `pid`、`input`、可选 `timeout_ms`、`wait_for_prompt` 和 `verbose_timing`。向运行中的进程输入后返回新增输出，支持 EOF 和 Ctrl+C。 |
| `list_sessions` | 查看当前连接仍在运行的会话。 |
| `force_terminate` | 以会话的 `pid` 停止对应进程组，已结束或不存在的会话可重复调用。 |
| `list_processes` | 经本机批准后列出当前 Mac 用户的系统进程，用于查看 PID、命令、CPU 和内存占用。 |
| `kill_process` | 按正 PID 终止进程。会话外的进程需逐次批准，只允许当前用户的进程，CLI 和它的上级进程受保护。 |

使用 `start_process` 的 `command: "node:local"` 创建虚拟会话。每次在 `interact_with_process` 传入一份完整 JavaScript，批准后由新的 Node.js 进程执行。代码从 MCP 客户端目录运行，可引用客户端已安装的依赖。

`timeout_ms` 控制一次调用等待输出的时间，单次等待最多 50 秒，且受设备请求截止时间约束。普通进程可在调用返回后继续执行。CLI 同时最多保留四个会话，活动会话最长 30 分钟。已结束的会话最多保留五分钟供补读。会话保留最近 128 KiB 输出，每次返回最多 8 KiB。断开设备连接或停止 CLI 后会清理会话和受管进程组。

## WSS 日志

Mac 通过现有 `/agent` 连接发送 `log` 帧，网关把会话事件写入服务日志。

```json
{"type":"log","log":{"event":"process_output","pid":12345,"status":"running","output_bytes":128}}
```

日志包含启动、输出进度、交互输入事件、退出、终止、超时和清理失败。日志字段只有事件名、会话号、状态与累计输出字节数。实际命令输出通过 `read_process_output` 读取。在使用项目示例 systemd 单元的服务器上，可用 `journalctl -u personal-mac-mcp -f` 查看。

## 本地验收

```sh
npm test
(cd server && go test -v -run '^TestStage9')
```

端到端测试在 macOS 上使用真实 CLI 和 Go MCP 网关，验证 Python 脚本、管道及重定向、拒绝授权、日志跟随、交互、进程管理、终止和重连。升级时替换 Go 网关，在 Mac 项目目录执行 `npm ci` 后用 `npm start` 重连。在 ChatGPT 刷新现有 MCP 工具后，用 `python3 --version` 或现有项目的相对路径脚本验收。
