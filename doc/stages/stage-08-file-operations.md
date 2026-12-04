# Stage 8 文件操作与搜索

[返回开发方案](../README.md)

通过现有 Go 网关和 Mac CLI 操作本机文件。工具名和主要参数与 DesktopCommanderMCP 一致。工具路径沿用本项目的工作区相对路径。 [上游工具目录](https://github.com/wonderwhy-er/DesktopCommanderMCP#available-tools) · [上游接口定义](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/main/src/tools/schemas.ts)

## Mac 配置

在当前项目的 `.env` 里将 `MAC_MCP_WORKSPACE` 设为 Mac 上已存在的项目目录。文件工具共用这一个绝对路径。

```dotenv
MAC_MCP_WORKSPACE=/Users/you/projects/demo
```

```sh
npm start
```

上述例子中，工具使用相对路径 `notes.md` 申请读写。工作区设为 `/`、整个主目录或主目录的上级时，文件工具只允许读取，写工具返回 `WORKSPACE_WRITE_DISABLED`。程序安装目录、正在使用的配置文件及桌面辅助程序受写入保护。

## 文件工具

| 工具 | 主要参数 | 行为 |
| --- | --- | --- |
| `read_multiple_files` | `paths` | 最多 8 个工作区路径，按输入顺序返回每份文件的第一页或图片预览。每个条目单独返回错误和续读位置。 |
| `write_file` | `path`、`content`、可选 `mode` | 文本可覆盖或追加。Excel 接受数组或按工作表命名的 JSON。Word 从带标题的文本创建，PDF 从 Markdown 生成，图片接收 base64。 |
| `edit_block` | `file_path`、`old_string` 和 `new_string`，或 `range` 和 `content` | 文本替换默认精确匹配一次，找不到时可返回近似位置。Excel 可修改 A1 区域或整张表，Word 可替换正文或 XML，PDF 可编辑页。 |
| `write_pdf` | `path`、`content`、可选 `outputPath`、`options` | 从 Markdown 生成 PDF，或按零基页索引插入 Markdown、插入已有 PDF 和删除页面。支持纸张、边距、页眉页脚、局部 CSS 和工作区内的静态图片。生成需要 Mac 安装 Chrome、Edge 或 Chromium。 |
| `create_directory` | `path` | 在可写范围中创建目录及缺失的父目录，已有目录可重复调用。 |
| `move_file` | `source`、`destination` | 同卷重命名，跨卷先完整复制目标并校验源，再移除源。跨卷最多 256 MiB 或 10,000 个条目。目的父目录须已存在。 |

批量读取的单份文本最多 64 KiB，单张图片预览最多 256 KiB，整批数据最多 384 KiB。单次写入文本或结构化内容最多 48 KiB，生成或改写的文件最多 20 MiB。写入经同目录临时文件提交，保留原文件的基本权限和属主属组。macOS 扩展属性和 ACL 需要在使用这些元数据的场景中另行核对。Excel 工作簿使用 OOXML 格式，旧式二进制 `.xls` 无法用该解析器打开。

读取和修改会拒绝符号链接穿越与普通文件的硬链接。移动中断或网关返回 `OUTCOME_UNKNOWN` 时，先核对源、目标和内容，再决定是否重试。`append` 重复提交会追加第二次。

## 搜索工具

1. 调用 `start_search`。`path` 为目录或文件，`pattern` 为搜索词。`searchType: "files"` 支持文件名和通配符，`searchType: "content"` 搜索文本。指定 Excel、Word 文件或相关扩展名过滤器时也搜索其内容。可用 `literalSearch` 做字面匹配，也可传 `filePattern` 过滤，例如 `*.md|*.txt|!*.test.txt`。
2. 使用返回的 `sessionId` 调用 `get_more_search_results`，获取命中内容、行号和上下文。使用 `nextOffset` 取下一页。正 `offset` 从指定位置读取，负值读取末尾。`isComplete` 指示后台扫描是否结束。
3. `list_searches` 查看已有会话。`stop_search` 停止扫描，已经取得的结果仍可读取。会话最长保留五分钟，Mac 断线时清除。

搜索一次最多运行 8 秒，最多保留 200 个命中。`contextLines` 为 0 至 5，`length` 最大为 100，每页另外受 8 个文件和 64 KiB 数据量限制。`nextOffset` 按实际返回行数前进。`timeout_ms: 0` 和 `maxResults: 0` 采用本机上限。递归搜索跳过符号链接、硬链接和敏感路径，并使用目录里的 `.gitignore`、`.ignore` 和 `.rgignore`。`includeHidden` 可以包含其他隐藏文件。

## 敏感信息与访问范围

- 网页通过 OAuth 调用文件工具，路径和写入权限由 Mac 端按配置校验。网关日志不记录写入和编辑的正文。
- 递归搜索跳过 `.env`、SSH 和云凭据目录、钥匙串，以及符合常见凭据格式的行。
- 在工作区内直接读取指定文件时，内容可以经网关返回给远程 AI。应把不需远程访问的文件放在工作区之外。

## 验收

```sh
npm test
(cd server && go test ./...)
```

本地验收通过真实 Go MCP 网关、TLS WebSocket 和无终端输入的 Mac CLI 完成。测试只使用临时文件和模拟敏感数据。部署后用实际 ChatGPT 测试时，先同时更新 Go 网关和 Mac CLI，从临时工作区验证写入、追加、路径限制及搜索分页。
