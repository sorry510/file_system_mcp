# Stage 8 文件操作与搜索

[返回开发方案](../README.md)

通过现有 Go 网关和 Mac CLI 操作本机文件。工具名和主要参数与 DesktopCommanderMCP 一致。工具路径沿用本项目的工作区相对路径。 [上游工具目录](https://github.com/wonderwhy-er/DesktopCommanderMCP#available-tools) · [上游接口定义](https://github.com/wonderwhy-er/DesktopCommanderMCP/blob/main/src/tools/schemas.ts)

## Mac 配置

在当前项目的 `.env` 里设置读取范围和可写项目目录。两个值都是 Mac 上已存在的绝对路径。

```dotenv
MAC_MCP_WORKSPACE=/Users/you/projects
MAC_MCP_WRITE_WORKSPACE=/Users/you/projects/demo
```

```sh
npm start
```

上述例子中 `demo/notes.md` 可以申请读写，其他项目的文件只可以申请读取。现有的 `MAC_MCP_WORKSPACE=/` 可以保留，可写目录仍需选到具体项目。没有配置 `MAC_MCP_WRITE_WORKSPACE` 时，写工具返回 `WORKSPACE_WRITE_DISABLED`。可写目录必须位于读工作区内，而且不能是整个主目录或它的上级。程序安装目录和正在使用的配置文件及桌面辅助程序受写入保护。

## 文件工具

| 工具 | 主要参数 | 行为 |
| --- | --- | --- |
| `read_multiple_files` | `paths` | 一次批准最多 8 个明确列出的路径。按输入顺序返回文字、PNG 或 JPEG 预览，单个路径失败会在该条目给出错误。 |
| `write_file` | `path`、`content`、可选 `mode` | `rewrite` 创建或整体替换文本，也是默认模式。`append` 追加给定文本，文件不存在时创建。 |
| `edit_block` | `file_path`、`old_string`、`new_string`、可选 `expected_replacements` | 仅做精确字符串替换，默认预期一次。匹配次数不符返回 `EDIT_CONFLICT`，保留原文件。 |
| `create_directory` | `path` | 在可写范围中创建目录及缺失的父目录，已有目录可重复调用。 |
| `move_file` | `source`、`destination` | 在同一卷用重命名移动文件或目录。目的父目录须已存在。审批会提示目的文件可能被替换。 |

批量读取的单份文本最多 8 KiB，单张图片最多 256 KiB，整批文件数据最多 384 KiB。文件写入和编辑处理 UTF-8 文本。每次提交的文本最多 8 KiB，编辑时待查找和替换文本合计最多 8 KiB。单个可改写文件最多 1 MiB。写入经同目录临时文件提交，保留原文件的基本权限和属主属组。macOS 扩展属性和 ACL 不在保留范围。文件结构化编辑、模糊匹配和跨卷移动仍待扩展。

读取和修改会拒绝符号链接穿越与普通文件的硬链接。移动目录使用同一卷的目录重命名。移动中断或网关返回 `OUTCOME_UNKNOWN` 时，先核对源、目标和内容，再决定是否重试。尤其是 `append`，重复提交会追加第二次。

## 搜索工具

1. 调用 `start_search` 并在 Mac 终端批准扫描范围。`path` 为目录或指定文件，`pattern` 为搜索词。使用 `searchType: "files"` 搜名称，使用 `searchType: "content"` 搜 UTF-8 文本。默认忽略大小写，可以用 `literalSearch` 指定字面匹配，或用 `filePattern` 过滤。例如 `*.md|*.txt|!*.test.txt`。
2. 使用返回的 `sessionId` 调用 `get_more_search_results`。终端会列出此页涉及的文件。批准后返回命中内容、行号和上下文。使用 `nextOffset` 取下一页。正 `offset` 从指定位置读取，负值读取末尾。`isComplete` 指示后台扫描是否结束。
3. `list_searches` 查看已有会话。`stop_search` 停止扫描，已经取得的结果仍可在授权后读取。会话最长保留五分钟，Mac 断线时清除。

搜索一次最多运行 8 秒，最多保留 200 个命中。`contextLines` 为 0 至 5，`length` 最大为 100，每页另外受 8 个文件和 64 KiB 数据量限制。`nextOffset` 按实际返回行数前进。`timeout_ms: 0` 和 `maxResults: 0` 采用本机上限。递归搜索跳过符号链接、硬链接、常见凭据文件和 macOS 私有数据路径。`includeHidden` 可以包含普通隐藏文件，敏感路径过滤仍适用。要排除项目中的特定文件，使用 `filePattern` 设置规则。搜索不会读取 `.gitignore` 来追加规则。

## 敏感信息的授权规则

- OAuth 登录完成后，Mac 仍默认拒绝文件访问和变动，直到在本机启动终端输入该次验证码。审批列表显示具体文件、目录及操作。写入和编辑的正文不会显示在终端审批提示或网关日志中。
- 递归搜索跳过 `.env`、SSH 和云凭据目录、钥匙串，以及常见的凭据行。文件名和内容特征只能识别常见情形，因此搜索范围和每一页结果都需要独立审批。
- 如需读取某个私密文件，明确指定路径，然后在本机核对并批准当次读取。批准后，所请求的内容可以经过网关到达远程 AI。浏览器 OAuth、网关参数和之前的验证码都不能代替本机批准。

## 验收

```sh
npm test
(cd server && go test -v -run '^TestStage8')
```

本地验收通过真实 Go MCP 网关、TLS WebSocket、Mac CLI 和伪终端完成。测试只使用临时文件和模拟敏感数据。部署后用实际 ChatGPT 测试时，先同时更新 Go 网关和 Mac CLI，从临时工作区验证写入、追加、拒绝授权以及搜索分页。
