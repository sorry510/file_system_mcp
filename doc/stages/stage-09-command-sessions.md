# Stage 9 Mac 本机命令会话

[返回开发方案](../README.md)

Go 网关把命令会话请求转发到 Mac。CLI 用当前 macOS 用户的系统 Shell 直接运行命令。用现有的 `npm start` 启动 CLI 即可，标准输入可接 `/dev/null`。此阶段对照 DesktopCommanderMCP v0.3.5 的终端工具。 [上游参数](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/d8a8b1198ce7de0928b6865e92a7c0ea37ba4f6b/src/tools/schemas.ts#L23-L51) · [上游会话实现](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/d8a8b1198ce7de0928b6865e92a7c0ea37ba4f6b/src/terminal-manager.ts)

## 运行命令

- 可以运行 Mac 上已安装的 Python、Node、Git 和其他命令，使用参数、管道、重定向和多条命令组合。Shell 查找程序时使用 CLI 启动终端的绝对 `PATH` 路径和常用系统路径。
- `shell` 可选 `zsh`、`bash` 或 `sh`，也接受对应的 `/bin/...` 绝对路径。默认使用 CLI 启动环境中的受支持 Shell，其次使用 `zsh`。
- 普通命令在 `MAC_MCP_WORKSPACE` 中启动。省略工作区时从 CLI 启动目录运行。例子 `python3 "scripts/report.py" | head -n 20`。
- 命令以当前 macOS 用户的权限执行。命令可以访问工作区之外的文件，输出可以发给远程 AI。CLI 的认证密钥和其他父进程环境变量不会自动传给子进程。

## 连接认证和命令拦截

ChatGPT 通过网关的 OAuth 认证，Mac CLI 用设备密钥接入 WSS。命令、会话输入、进程查询与终止均通过这条连接处理。需要标准输入的程序可以用 `interact_with_process` 从 MCP 发送数据。

启动前分析 Shell 文本，对可识别的高风险操作返回 `COMMAND_DENIED`，例如 `sudo`、`rm`、`diskutil` 和 `shutdown`。检查涵盖管道、命令组合和常见包裹命令。Python、Node、项目脚本和其他程序的内部动作由对应程序执行。 [上游命令检查实现](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/d8a8b1198ce7de0928b6865e92a7c0ea37ba4f6b/src/command-manager.ts)

## 工具接口

| 工具 | 行为 |
| --- | --- |
| `start_process` | `command`、`timeout_ms`、可选 `shell`、`verbose_timing`、`origin`。返回持久化的 `task_id`、本机 `pid`、初始输出和会话状态。 |
| `read_process_output` | 用 `task_id` 或 `pid` 定位会话。默认从上次增量读取继续，`offset` 为正时按行定位，为负时从末尾定位。也可指定 `cursor: 0` 从头读，或用上次的 `next_cursor` 从字节位置续读。 |
| `interact_with_process` | 用 `task_id` 或 `pid` 发送 `input`，可选 `timeout_ms`、`wait_for_prompt` 和 `verbose_timing`。返回新增输出，支持 EOF 和 Ctrl+C。 |
| `list_sessions` | 优先列出运行中的任务，再列出近期结束的任务，默认返回至多 30 条。可指定 `include_finished: false` 只查运行中的任务，也可设置 `limit`，最大 50。 |
| `force_terminate` | 以 `task_id` 或 `pid` 停止任务的进程组，已结束或不存在的任务可重复调用。 |
| `list_processes` | 列出当前 Mac 用户的系统进程，用于查看 PID、命令、CPU 和内存占用。 |
| `kill_process` | 按正 PID 终止当前用户的进程。CLI 和它的上级进程受保护。 |

使用 `start_process` 的 `command: "node:local"` 创建虚拟会话。每次在 `interact_with_process` 传入一份完整 JavaScript，由新的 Node.js 进程执行。代码从 MCP 客户端目录运行，可引用客户端已安装的依赖。

`timeout_ms` 控制一次调用等待输出的时间，单次最多 50 秒，且受设备请求截止时间约束。Mac 可同时运行四个会话，普通命令可运行到自行退出或被终止。输出保存在本机，每次调用最多返回 8 KiB。系统重复分配同一个 PID 时，以 `task_id` 区分各次执行。

## 断线恢复

每个任务由独立的本机进程管理。WebSocket 断开或 CLI 重启期间，已经启动的任务继续运行和写日志。任务目录位于 `~/.config/personal-mac-mcp/tasks/<网关标识>/<task_id>/`。`stdout.log` 和 `stderr.log` 分别保留原始输出，`output.log` 合并输出用于分页读取。`state.json` 保存状态、`exit_code`、`started_at`、`ended_at` 和毫秒级的 `runtimeMs`。已结束任务的记录和日志保留在 Mac。

1. Mac 显示重新连接后，在 ChatGPT 新对话中调用 `list_sessions` 找到原任务。
2. 用原 `task_id` 调用 `read_process_output`。有上次的 `next_cursor` 就传为 `cursor`，需要重读时使用 `cursor: 0`。
3. 如果断线发生在 `start_process` 返回前，先查询 `list_sessions` 确认是否已经启动，再决定是否重新执行。

用同一个 Mac 用户和同一个 `MAC_MCP_URL` 启动 CLI，就能查询之前的任务。本机重启或任务管理进程被强制终止时，保留已经写入的记录和输出，查询时会把失去管理进程的活动任务标记为 `failed`。

## WSS 日志

Mac 通过现有 `/agent` 连接发送 `log` 帧，网关把会话事件写入服务日志。

```json
{"type":"log","log":{"event":"process_output","pid":12345,"task_id":"ef427f68-e3da-4c77-af43-bdd63283746b","status":"running","output_bytes":128}}
```

日志记录启动、输出进度、交互输入、退出、终止和失败。实际命令输出通过 `read_process_output` 读取。Mac 终端与 Go 网关也会记录 WebSocket 断开的关闭码、持续时间和原因，可按同一个连接 ID 对照。使用示例 systemd 单元时运行 `journalctl -u personal-mac-mcp -f` 查看网关日志。

## 本地验收

```sh
npm test
(cd server && go test -v -run '^TestStage9')
```

端到端测试在 macOS 上使用真实 CLI 和 Go MCP 网关，验证无 TTY 的命令执行、管道及重定向、日志跟随、会话输入和终止。恢复用例连续切断四次 WebSocket 并强制停止 CLI，验证同一个 Python 进程继续写入两路日志、退出后记录退出码和耗时，并从新建立的 MCP 会话补读输出。

更新服务器上的 Go 网关和 Mac 项目后，用现有 `.env` 执行 `npm start`。在 ChatGPT 中刷新 MCP 工具以加载 `task_id` 和新的查询参数。任务恢复适用于升级后启动的任务。
