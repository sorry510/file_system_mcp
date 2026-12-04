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
| `read_multiple_files` | `paths` | 一次读取最多 8 个明确列出的路径。按输入顺序返回文字或图片预览，支持 PNG、JPEG、GIF、WebP。单个路径失败会在该条目给出错误。 |
| `write_file` | `path`、`content`、可选 `mode` | `rewrite` 创建或整体替换文本，也是默认模式。`append` 追加给定文本，文件不存在时创建。 |
| `edit_block` | `file_path`、`old_string`、`new_string`、可选 `expected_replacements` | 仅做精确字符串替换，默认预期一次。匹配次数不符返回 `EDIT_CONFLICT`，保留原文件。 |
| `create_directory` | `path` | 在可写范围中创建目录及缺失的父目录，已有目录可重复调用。 |
| `move_file` | `source`、`destination` | 在同一卷用重命名移动文件或目录。目的父目录须已存在。移动可能替换已有目的文件。 |

批量读取的单份文本最多 8 KiB，单张图片最多 256 KiB，整批文件数据最多 384 KiB。文件写入和编辑处理 UTF-8 文本。每次提交的文本最多 8 KiB，编辑时待查找和替换文本合计最多 8 KiB。单个可改写文件最多 1 MiB。写入经同目录临时文件提交，保留原文件的基本权限和属主属组。macOS 扩展属性和 ACL 不在保留范围。文件结构化编辑、模糊匹配和跨卷移动仍待扩展。

读取和修改会拒绝符号链接穿越与普通文件的硬链接。移动目录使用同一卷的目录重命名。移动中断或网关返回 `OUTCOME_UNKNOWN` 时，先核对源、目标和内容，再决定是否重试。尤其是 `append`，重复提交会追加第二次。

## 搜索工具

1. 调用 `start_search`。`path` 为目录或指定文件，`pattern` 为搜索词。使用 `searchType: "files"` 搜名称，使用 `searchType: "content"` 搜 UTF-8 文本。默认忽略大小写，可以用 `literalSearch` 指定字面匹配，或用 `filePattern` 过滤。例如 `*.md|*.txt|!*.test.txt`。
2. 使用返回的 `sessionId` 调用 `get_more_search_results`，获取命中内容、行号和上下文。使用 `nextOffset` 取下一页。正 `offset` 从指定位置读取，负值读取末尾。`isComplete` 指示后台扫描是否结束。
3. `list_searches` 查看已有会话。`stop_search` 停止扫描，已经取得的结果仍可读取。会话最长保留五分钟，Mac 断线时清除。

搜索一次最多运行 8 秒，最多保留 200 个命中。`contextLines` 为 0 至 5，`length` 最大为 100，每页另外受 8 个文件和 64 KiB 数据量限制。`nextOffset` 按实际返回行数前进。`timeout_ms: 0` 和 `maxResults: 0` 采用本机上限。递归搜索跳过符号链接、硬链接、常见凭据文件和 macOS 私有数据路径。`includeHidden` 可以包含普通隐藏文件，敏感路径过滤仍适用。要排除项目中的特定文件，使用 `filePattern` 设置规则。搜索不会读取 `.gitignore` 来追加规则。

## 敏感信息与访问范围

- 网页通过 OAuth 调用文件工具，路径和写入权限由 Mac 端按配置校验。网关日志不记录写入和编辑的正文。
- 递归搜索跳过 `.env`、SSH 和云凭据目录、钥匙串，以及符合常见凭据格式的行。
- 在工作区内直接读取指定文件时，内容可以经网关返回给远程 AI。应把不需远程访问的文件放在工作区之外。

## 验收

```sh
npm test
(cd server && go test -v -run '^TestStage8')
```

本地验收通过真实 Go MCP 网关、TLS WebSocket 和无终端输入的 Mac CLI 完成。测试只使用临时文件和模拟敏感数据。部署后用实际 ChatGPT 测试时，先同时更新 Go 网关和 Mac CLI，从临时工作区验证写入、追加、路径限制及搜索分页。
