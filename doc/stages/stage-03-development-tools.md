# Stage 3 日用文件和预设任务

[返回开发方案](../README.md)

Stage 3 复用 Stage 2 的 OAuth 和设备通道。Mac 仍用 `remote` 启动，在本机配置一个授权工作区，按需配置一项预设短任务。

从 Stage 7 开始，文件与任务调用每次都要在 Mac 终端授权。文本分页、图片预览、目录树和文件属性见 [Stage 7 工具和授权](stage-07-desktop-commander-compatibility.md)。

## 工具接口

| 工具 | 范围 | 输出 |
| --- | --- | --- |
| `read_file(path)` | 工作区内的普通 UTF-8 文本，最大 8 KiB | `path` 和 `content` |
| `list_files(path)` | 只列一层，用 `.` 查看工作区根目录，最多扫描 64 个条目 | `path`、`entries` 和 `truncated` |
| `run_task(name)` | 只接受本机预设的任务名 | `exit_code`、`output`、`timed_out` 和 `truncated` |

## Mac 配置

在已有的 `remote.env` 加上所需配置，把以下路径换成 Mac 上的实际绝对路径。

```dotenv
MAC_MCP_WORKSPACE=/Users/you/projects/demo
MAC_MCP_TASK_FILE=/Users/you/.config/personal-mac-mcp/task.json
```

`MAC_MCP_WORKSPACE` 启用工作区文件工具。调用使用工作区相对路径，最多 512 字节。目录列表可以显示符号链接，读取和进入链接时会拒绝。条目数据上限为 16 KiB，达到字节或条目上限时返回 `truncated: true`。

`MAC_MCP_TASK_FILE` 启用一个预设。任务文件定义绝对可执行文件路径、固定参数、绝对工作目录和 1 至 10000 毫秒的超时。以下配置用固定的输出验证通道。

```json
{
  "name": "smoke",
  "executable": "/usr/bin/printf",
  "args": ["stage3-ready\n"],
  "cwd": "/Users/you/projects/demo",
  "timeout_ms": 2000
}
```

重新启动 Mac CLI 后，调用 `list_files` 查看 `.`、用 `read_file` 读取其中一份文件，再用 `run_task` 调用 `smoke`。未配置对应选项时，工具返回 `WORKSPACE_DISABLED` 或 `TASK_DISABLED`。

```sh
npx --yes . remote --env-file "$HOME/.config/personal-mac-mcp/remote.env"
```

## 执行与断线

网关将文件工具标为只读，将 `run_task` 标为会改变状态。任务使用 Mac 当前账户权限，在预设工作目录直接启动可执行文件，合并收集 stdout 与 stderr 最多 8 KiB。超时清理任务进程组，返回 `timed_out: true` 和 `exit_code: null`。输出截断由 `truncated` 独立表示。文件读取受工作区边界约束，任务的可访问范围由 Mac 账户权限和本机预设决定。 [Desktop Commander 执行安全模型](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/c747342f9d1cc42936ae054bd60959352a7f1f57/SECURITY.md#security-model)

设备同一时间处理一个调用。断线会取消正在等待的授权，CLI 也会尝试清理正在执行的任务进程组。任务若已改变本机状态，网关仍可能返回 `OUTCOME_UNKNOWN`。需要先确认本机状态，再发起新的调用和授权。

## 本地联调

从源码根目录运行下列命令。测试通过真实 Go MCP 客户端、TLS 设备通道和 Mac CLI 访问临时工作区。

```sh
npm ci
(cd server && go test -v -run TestStage3ThroughGateway)
```

## 验收清单

- [x] 本地通过 OAuth、Go 网关和真实 Mac CLI 读取临时工作区文件，返回内容与本机一致。
- [x] 验证越界路径、符号链接、非普通文件、超限文本和无效 UTF-8 的拒绝结果，以及目录列表的条目上限。
- [x] 验证预设任务名、退出码、输出截断及超时。未配置工作区和任务时返回相应错误。
- [x] 确认已开始的任务断线时返回 `OUTCOME_UNKNOWN`，重连后可发起新读取，原任务执行记录只有一次。
- [ ] ChatGPT 能读取只存在于 Mac 授权目录的文件，结果与本机一致。
- [ ] 在真实 ChatGPT 中确认预设任务的动作提示、授权和执行结果。
