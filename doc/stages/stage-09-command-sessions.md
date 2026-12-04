# Stage 9 Mac 本机命令会话

[返回开发方案](../README.md)

Go 网关把命令会话请求转发到 Mac。CLI 以当前 macOS 用户的身份直接启动指定的系统程序。保持 `npm start` 的终端打开即可使用。已有的 `MAC_MCP_WORKSPACE` 用作文件命令的读取范围。

## 命令白名单

| 用途 | 支持的命令和示例 |
| --- | --- |
| 系统信息 | `sw_vers`、`uname -s`、`uptime`、`date -u` |
| 查看工作区 | `pwd`、`ls -la`、`ls "project files"` |
| 读取文件 | `cat docs/README.md`、`head -n 20 docs/README.md`、`wc -l docs/README.md` |
| 跟随日志 | `tail -n 50 -f "logs/app log.txt"` |
| 文本交互 | `cat`，从会话的标准输入读取和回显文字 |
| 等待 | `sleep 30`，时长可为 0 至 1800 秒的整数 |

白名单同时检查程序名称、固定绝对路径和允许的参数。删除、提权、系统管理、任意解释器、Shell 命令拼接、管道和重定向均会被拒绝。含空格的文件名可以加引号，文件和目录参数须是工作区内的相对路径。

文件读取使用预先校验的文件描述符，拒绝符号链接和硬链接。`tail -f` 跟随这次批准打开的文件。日志轮转后，可以为新文件重新发起调用并授权。命令以受限环境变量启动，`ls` 只查看一层目录。

## 工具接口和授权

| 工具 | 行为 |
| --- | --- |
| `start_process` | `command` 指定一条白名单命令。Mac 终端显示命令、系统程序路径和涉及的文件路径。批准后返回 `pid` 和状态。 |
| `read_process_output` | 经批准读取一页。默认 `offset: 0` 接着读，正数按行定位，负数取末尾。可用返回的 `next_cursor` 按字节续读。 |
| `interact_with_process` | 经批准向无文件参数的 `cat` 传入文本或 EOF。对运行中的会话可以发送 Ctrl+C。 |
| `list_sessions` | 经批准查看当前连接上的会话。 |
| `force_terminate` | 经批准终止会话对应的本机进程组。`pid` 是 MCP 分配的会话标识。 |

`timeout_ms` 控制一次调用等待输出的时间。命令可以在调用返回后继续执行，单次会话最长 30 分钟。每个会话保留最近 128 KiB 输出，每次可读取最多 8 KiB。断开设备连接或停止 CLI 时会清理会话和运行中的进程组。

OAuth 连接建立后，启动、输入、读取输出和终止仍各自需要在本机终端输入一次性验证码。命令访问文件时，审批提示会列出实际路径并标出常见敏感路径。无本机授权时，文件内容不会通过命令会话传出。

## WSS 日志

Mac 通过现有 `/agent` 连接发送 `log` 帧，网关把会话事件写入服务日志。

```json
{"type":"log","log":{"event":"process_output","pid":12345,"status":"running","output_bytes":128}}
```

日志包含启动、输出进度、交互输入事件、退出、终止、超时和清理失败。日志字段只有事件名、会话号、状态与累计输出字节数。实际命令输出通过 `read_process_output` 审批后读取。在使用项目示例 systemd 单元的服务器上，可用 `journalctl -u personal-mac-mcp -f` 查看。

## 本地验收

```sh
npm test
(cd server && go test -v -run '^TestStage9')
```

端到端测试在 macOS 上使用真实 CLI 和 Go MCP 网关，验证原生命令、拒绝危险输入、路径权限、日志跟随、交互、终止和重连。升级时同时替换 Go 网关和 Mac CLI，再通过实际 ChatGPT 验收。
