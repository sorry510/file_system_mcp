# Stage 7 本机授权与 Desktop Commander 兼容

[返回开发方案](../README.md)

公网入口继续由 Go 网关提供 OAuth 和 MCP。Mac 从项目根目录用 `npm start` 连接。对齐范围以 DesktopCommanderMCP 的公开工具为准。上游的文件预览包括图片、目录树和 Markdown 编辑。Mac 前台窗口截图与点击由本项目的 Swift 辅助程序提供。 [上游工具目录](https://github.com/wonderwhy-er/DesktopCommanderMCP#available-tools) · [上游文件预览](https://github.com/wonderwhy-er/DesktopCommanderMCP#file-preview-ui--markdown-editor)

## 本机授权

1. 保持 `npm start` 的交互终端打开。在 ChatGPT 调用文件、命令会话或窗口工具。
2. Mac 终端显示实际操作和目标。路径来自本机配置和请求的相对路径。窗口工具显示应用、窗口标题和对应的快照及控件 ID。命令会话的审批规则见 [Stage 9 命令会话](stage-09-command-sessions.md)。
3. 在提示时间内输入验证码批准这一次调用。直接按回车则拒绝。验证码只在该终端显示，每次调用独立，最多等待 20 秒。批准读取或截图会把这一次结果经网关返回给远程 AI。

| 返回码 | 情况 |
| --- | --- |
| `APPROVAL_REQUIRED` | CLI 没有可用的交互终端 |
| `APPROVAL_DENIED` | 用户按回车拒绝或输入错误验证码 |
| `APPROVAL_TIMEOUT` | 在本机提示的期限内没有输入 |
| `AGENT_UPGRADE_REQUIRED` | Go 网关检测到 Mac 还在运行旧版 CLI，只允许连接状态检查 |

OAuth 用于登录 MCP。访问文件内容和文件名、命令会话操作、截图及点击均需要 Mac 端单次授权，连接心跳 `mac_ping` 可以直接使用。设备断线会中止等待中的审批。即使工作区设为 `/`，其中的路径也逐次审批，并且仍受 macOS 权限和符号链接限制。

使用窗口工具时请选择已登录会话中的指定前台窗口。截图和点击分别批准，旧截图仍会在切换前台窗口时失效。需要同时测试审批与真实操作时，要从独立于前台焦点的终端完成输入。当前新版审批已通过临时桌面辅助程序联调，真实窗口的交互流程和网页版展示留待部署验收。

## 当前工具

| 工具 | 参数和上限 |
| --- | --- |
| `read_file` | `path` 为工作区内的相对路径。UTF-8 文本默认整份读取，最多 8 KiB。加 `offset` 或 `length` 可读取最大 1 MiB 的文本文件，每次最多返回 1000 行和 8 KiB。`offset` 从 0 开始，负数从文件末尾读，忽略 `length`。 |
| `read_file` 图片预览 | PNG、JPEG、GIF、WebP 通过 MCP 图片结果返回。文件最大 256 KiB，宽和高各最多 2048 像素。网关校验实际图像格式。 |
| `list_files` | 查看一层目录。`path` 可用 `.`。 |
| `list_directory` | `depth` 支持 1 至 4，默认 2。目录列表最多 64 个条目和 16 KiB。符号链接可以作为条目展示，遍历时跳过。 |
| `get_file_info` | 返回类型、大小、时间和文件权限。`path` 可用 `.`，符号链接会拒绝。 |

升级需要同时替换 Go 网关和 Mac CLI。启动命令和已有环境变量继续使用。部署验收时在工作区放入临时文本和图片，先拒绝一次读取，再批准同一文件的另一次读取。检查分页、图片显示和目录深度，然后在未提供交互终端时验证拒绝结果。

## 后续阶段

[Stage 8 文件操作与搜索](stage-08-file-operations.md) 记录了批量读取、写入、精确编辑、移动和搜索的实际接口及工作区读写规则。

| Stage | 范围 | 验收方法 |
| --- | --- | --- |
| 8 文件写入与搜索 | 对齐批量读取、目录创建、写入、追加、精确编辑、移动和可分页搜索。随后按实际需要接入 Office 与 PDF 格式。写入和搜索结果都沿用本机授权及路径校验。 | 用临时工作区验证路径越界、符号链接、写入冲突、搜索结果分页和重试。 |
| [9 命令会话](stage-09-command-sessions.md) | 启动、读取增量输出、交互输入、列出会话和终止。Mac CLI 直接运行白名单内的系统程序。 | 验证原生命令、危险输入拒绝、断线清理和 WSS 日志。 |
| [10 网页文件面板](stage-10-workspace-ui.md) | ChatGPT 对话内预览文件、展开目录和编辑 Markdown。文件操作使用 Mac 本机授权。 | 在实际 ChatGPT 网页端验证预览、编辑写回和审批。 |

上游的 `allowedDirectories` 用于文件工具。Stage 9 的本机命令通过固定可执行路径和参数白名单控制范围，带文件参数的命令沿用已配置的读取工作区。凭据类需求通过具体文件的单次审批处理。 [上游安全模型](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/main/SECURITY.md)

## 本地 Skills

当前 MCP 网关注册的是工具，没有读取 Skill 目录或把本地 Skill 安装进 ChatGPT 的入口。

只在 ChatGPT 使用的工作流程可以把选定的 `SKILL.md` 和必要参考文件打进支持 Skills 的 ChatGPT 插件，再让 Skill 调用现有 MCP 工具。给多个支持 MCP 的网页 AI 复用时，可以后续实现 `list_skills` 和 `get_skill`，只发布本机显式选中的说明和参考文件。需要在 Mac 实际执行的步骤应单独封成参数明确的工具，由本机授权后运行。直接读取 `SKILL.md` 可以传递说明。原生发现与调用需要宿主安装该 Skill。 [OpenAI Skills 指南](https://learn.chatgpt.com/docs/build-skills) · [MCP 工具规范](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)
