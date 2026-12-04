# Stage 7 文件工具与 Desktop Commander 兼容

[返回开发方案](../README.md)

公网入口继续由 Go 网关提供 OAuth 和 MCP。Mac 从项目根目录用 `npm start` 连接。对齐范围以 DesktopCommanderMCP 的公开工具为准。上游的文件预览包括图片、目录树和 Markdown 编辑。Mac 前台窗口截图与点击由本项目的 Swift 辅助程序提供。 [上游工具目录](https://github.com/wonderwhy-er/DesktopCommanderMCP#available-tools) · [上游文件预览](https://github.com/wonderwhy-er/DesktopCommanderMCP#file-preview-ui--markdown-editor)

## 连接认证与工具范围

网页通过 OAuth 连接 MCP。Mac CLI 使用设备密钥连接网关。两端通过认证后即可调用工具，Mac CLI 可以在后台运行。

文件工具只处理 `MAC_MCP_WORKSPACE` 内的路径，并受 macOS 文件权限及路径校验约束。工作区设为 `/` 时，远程调用可读取 Mac CLI 有权访问的文件，日常使用可以把工作区指向具体项目目录。命令会话使用 [系统程序及参数白名单](stage-09-command-sessions.md)。截图与点击限于指定前台窗口，切换窗口会使旧快照失效。

网关返回 `AGENT_UPGRADE_REQUIRED` 时，请更新 Mac CLI。使用旧工具协议的 CLI 仍可通过 `mac_ping` 检查连接状态。

## 当前工具

| 工具 | 参数和上限 |
| --- | --- |
| `read_file` | `path` 为工作区内的相对路径。UTF-8 文本默认整份读取，最多 8 KiB。加 `offset` 或 `length` 可读取最大 1 MiB 的文本文件，每次最多返回 1000 行和 8 KiB。`offset` 从 0 开始，负数从文件末尾读，忽略 `length`。 |
| `read_file` 图片预览 | PNG、JPEG、GIF、WebP 通过 MCP 图片结果返回。文件最大 256 KiB，宽和高各最多 2048 像素。网关校验实际图像格式。 |
| `list_files` | 查看一层目录。`path` 可用 `.`。 |
| `list_directory` | `depth` 支持 1 至 4，默认 2。目录列表最多 64 个条目和 16 KiB。符号链接可以作为条目展示，遍历时跳过。 |
| `get_file_info` | 返回类型、大小、时间和文件权限。`path` 可用 `.`，符号链接会拒绝。 |

升级需要同时替换 Go 网关和 Mac CLI。启动命令和已有环境变量继续使用。部署验收时在工作区放入临时文本和图片，再验证分页、图片显示和目录深度。集成测试用无终端输入的 CLI 进程验证工具调用。

## 后续阶段

[Stage 8 文件操作与搜索](stage-08-file-operations.md) 记录了批量读取、写入、精确编辑、移动和搜索的实际接口及工作区读写规则。

| Stage | 范围 | 验收方法 |
| --- | --- | --- |
| 8 文件写入与搜索 | 对齐批量读取、目录创建、写入、追加、精确编辑、移动和可分页搜索。随后按实际需要接入 Office 与 PDF 格式。 | 用临时工作区验证路径越界、符号链接、写入冲突、搜索结果分页和重试。 |
| [9 命令会话](stage-09-command-sessions.md) | 启动、读取增量输出、交互输入、列出会话和终止。Mac CLI 直接运行白名单内的系统程序。 | 验证原生命令、危险输入拒绝、断线清理和 WSS 日志。 |
| [10 网页文件面板](stage-10-workspace-ui.md) | ChatGPT 对话内预览文件、展开目录和编辑 Markdown。 | 在实际 ChatGPT 网页端验证预览和编辑写回。 |

上游的 `allowedDirectories` 用于文件工具。Stage 9 的本机命令通过固定可执行路径和参数白名单控制范围，带文件参数的命令沿用已配置的读取工作区。 [上游安全模型](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/main/SECURITY.md)

## 本地 Skills

当前 MCP 网关注册的是工具，没有读取 Skill 目录或把本地 Skill 安装进 ChatGPT 的入口。

只在 ChatGPT 使用的工作流程可以把选定的 `SKILL.md` 和必要参考文件打进支持 Skills 的 ChatGPT 插件，再让 Skill 调用现有 MCP 工具。给多个支持 MCP 的网页 AI 复用时，可以后续实现 `list_skills` 和 `get_skill`，只发布本机显式选中的说明和参考文件。需要在 Mac 实际执行的步骤应单独封成参数明确的工具。直接读取 `SKILL.md` 可以传递说明。原生发现与调用需要宿主安装该 Skill。 [OpenAI Skills 指南](https://learn.chatgpt.com/docs/build-skills) · [MCP 工具规范](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)
