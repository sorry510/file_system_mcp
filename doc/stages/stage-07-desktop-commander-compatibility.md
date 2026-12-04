# Stage 7 文件工具与 Desktop Commander 兼容

[返回开发方案](../README.md)

公网入口由 Go 网关提供 OAuth 和 MCP。Mac 从项目根目录用 `npm start` 连接。文件接口对照 DesktopCommanderMCP v0.3.5 的工具声明和格式处理代码。 [上游接口](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/d8a8b1198ce7de0928b6865e92a7c0ea37ba4f6b/src/tools/schemas.ts)

## 连接认证与工具范围

网页通过 OAuth 连接 MCP。Mac CLI 使用设备密钥连接网关。两端通过认证后即可调用工具，Mac CLI 可以在后台运行。

文件工具只处理 `MAC_MCP_WORKSPACE` 内的路径，并受 macOS 文件权限及路径校验约束。工作区设为 `/` 时，远程调用可读取 Mac CLI 有权访问的文件，日常使用可以把工作区指向具体项目目录。命令会话使用 [系统程序及参数白名单](stage-09-command-sessions.md)。截图与点击限于指定前台窗口，切换窗口会使旧快照失效。

网关返回 `AGENT_UPGRADE_REQUIRED` 时，请更新 Mac CLI。使用旧工具协议的 CLI 仍可通过 `mac_ping` 检查连接状态。

## 当前工具

| 工具 | 参数和上限 |
| --- | --- |
| `read_file` 文本 | 工作区相对路径，支持 UTF-8 或带 BOM 的 UTF-16 LE。默认每次最多 1000 行且正文最多 64 KiB。`offset` 从 0 开始，负数从末尾定位。超出一页时，传入上一页的 `next_cursor` 和 `revision` 续读。单行很长时也可按字节续读，结果保留原有换行。 |
| `read_file` 文档 | Excel 支持 `sheet`、A1 `range` 和按行分页。Word 返回段落提纲和表格，`options.rawXml` 切换为 DOCX XML。PDF 按页返回文字、链接和内嵌图片。文档续读使用 `next_offset` 和 `revision`，保留原来的选项。PDF 图片还有后续时，用 `next_image_page - 1` 作为 `offset`，`next_image_offset` 作为 `options.imageOffset`。 |
| `read_file` 图片与目录 | PNG、JPEG、GIF、WebP、BMP 可预览，SVG 默认返回源码，也可传 `options.svgAsImage`。较大图片会生成压缩预览，网关校验实际格式。目录路径返回其第一层条目。 |
| `read_file` URL | `isUrl: true` 时读取公网 HTTP(S) 的文本、图片或 PDF。每次请求和重定向均校验目的地址，使用协议默认端口。Mac 的 DNS 返回代理假地址时，通过公共 DNS 解析实际目的地址。 |
| `list_files` | 查看一层目录。`path` 可用 `.`。 |
| `list_directory` | `depth` 支持 1 至 16，默认 2。每页最多 64 个条目和 16 KiB，传入 `next_offset` 和 `revision` 可翻页。最多扫描 10,000 个条目，符号链接以条目显示。 |
| `get_file_info` | 返回大小、时间和权限。支持文本行数、工作表名称和范围、PDF 页数、图片尺寸和二进制类型。 |

Office、PDF、原始图片和 URL 下载的单份输入上限为 20 MiB。聊天工具可以通过 `cursor` 持续读取更大的本地纯文本。如果续读期间文件发生变化，需要从头读取，以免混合两个版本。

升级时替换 Go 网关，Mac CLI 更新后先执行 `npm ci` 再重启，然后在 ChatGPT 网页刷新该 MCP 工具。网关和 CLI 使用工具协议 3。

## 后续阶段

[Stage 8 文件操作与搜索](stage-08-file-operations.md) 记录了批量读取、写入、精确编辑、移动和搜索的实际接口及工作区读写规则。

| Stage | 范围 | 验收方法 |
| --- | --- | --- |
| 8 文件写入与搜索 | 批量读取、目录创建、文本与文档写入、移动和分页搜索。 | 用临时工作区验证路径边界、文档读写、分页和写入冲突。 |
| [9 命令会话](stage-09-command-sessions.md) | 启动、读取增量输出、交互输入、列出会话和终止。Mac CLI 直接运行白名单内的系统程序。 | 验证原生命令、危险输入拒绝、断线清理和 WSS 日志。 |
| [10 网页文件面板](stage-10-workspace-ui.md) | ChatGPT 对话内预览文件、展开目录和编辑 Markdown。 | 在实际 ChatGPT 网页端验证预览和编辑写回。 |

上游的 `allowedDirectories` 用于文件工具。Stage 9 的本机命令通过固定可执行路径和参数白名单控制范围，带文件参数的命令沿用已配置的读取工作区。 [上游安全模型](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/main/SECURITY.md)

## 本地 Skills

当前 MCP 网关注册的是工具，没有读取 Skill 目录或把本地 Skill 安装进 ChatGPT 的入口。

只在 ChatGPT 使用的工作流程可以把选定的 `SKILL.md` 和必要参考文件打进支持 Skills 的 ChatGPT 插件，再让 Skill 调用现有 MCP 工具。给多个支持 MCP 的网页 AI 复用时，可以后续实现 `list_skills` 和 `get_skill`，只发布本机显式选中的说明和参考文件。需要在 Mac 实际执行的步骤应单独封成参数明确的工具。直接读取 `SKILL.md` 可以传递说明。原生发现与调用需要宿主安装该 Skill。 [OpenAI Skills 指南](https://learn.chatgpt.com/docs/build-skills) · [MCP 工具规范](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)
