# Stage 10 ChatGPT 网页文件面板

[返回开发方案](../README.md)

在 ChatGPT 对话内从目录树选择 Mac 文件，预览内容并编辑 Markdown。文件面板由现有 Go MCP 网关提供，浏览器通过 MCP Apps 调用原有 OAuth 入口，网关通过已有 WSS 连接转发给 Mac CLI。工作区继续使用 `MAC_MCP_WORKSPACE`。 [Desktop Commander 文件面板](https://github.com/wonderwhy-er/DesktopCommanderMCP#file-preview-ui--markdown-editor) · [ChatGPT MCP Apps 接入](https://developers.openai.com/plugins/build/chatgpt-ui)

## 10.1 在对话中打开预览

- `read_file` 打开已批准读取的文件。支持 UTF-8 文本和代码、Markdown、HTML 以及 PNG、JPEG、GIF、WebP。Markdown 和 HTML 可以切换渲染预览和源码。HTML 预览只呈现允许的文本结构。
- 文本每次最多返回 8 KiB，通过面板可逐页读到最多 1 MiB。旧工具返回的行范围仍能预览，可在面板用「从头加载」获取完整读取流程。每次额外读取都需要本机批准。
- 图片最大 256 KiB，宽高各最多 2048 像素。网关会校验图像格式。面板支持行内展示，也可以在宿主支持时展开。

## 10.2 展开目录树

- `list_directory` 打开目录树。建议传 `depth: 1` 读取第一层。点击目录再获取其子项，点击文件打开预览，返回目录时保留当前已展开的分支。
- 每页最多 64 项及 16 KiB。大目录可点击「加载更多」，目录内容发生变化时重新加载。单次目录扫描最多检查 10,000 项。
- 符号链接会以条目显示。点击文件只会发起该文件的读取请求，Mac 终端会显示要批准的路径。已批准的目录列表可以包含敏感文件名，读取这些文件的正文需要另行批准。

## 10.3 编辑并保存 Markdown

1. 打开工作区内的 `.md`、`.markdown` 或 `.mdown` 文件。可编辑文件须完整读取、最多 8 KiB，且工作区须允许写入。
2. 点击「编辑 Markdown」，在草稿和渲染预览间切换。可复制、撤销或还原草稿。草稿保存在打开的面板内存中。
3. 点击「保存」或在编辑区按 `⌘S`。Mac 终端会列出目标文件、操作和字节数。输入这一次的验证码后才写盘。
4. 保存时 Mac 会核对读取时的文件版本。文件被其他程序修改时，保存返回 `EDIT_CONFLICT`，保留原文件和网页草稿。可复制草稿后重新打开文件。保存结果未确认时，先核对 Mac 文件再决定是否重试。

保存沿用此前的工作区边界、符号链接与硬链接检查、受保护目录规则和原子写入流程。统一的 LF、CRLF 或 CR 换行会保留。混用多种换行时，编辑器会统一为 LF。

## 10.4 授权与数据范围

| 操作 | 授权和数据范围 |
| --- | --- |
| 读取目录、展开子目录、打开文件、翻页 | 每次在 Mac 终端批准。拒绝或超时后本次读取失败。 |
| 网页面板后续的目录和文件预览 | 内容通过 WSS 到网关和 ChatGPT 网页面板。组件工具的内容放在 MCP 结果的 `_meta` 中，模型只能看到状态文本。 |
| 在对话里直接调用 `read_file` | 批准后结果仍按原约定进入对话，包含所请求的文本或图片。 |
| 保存草稿 | 仅在用户点击保存或按保存快捷键时请求写入。每次在 Mac 终端批准。 |

OAuth 登录负责连接，Mac 终端的一次性验证码批准具体文件操作。网关日志记录工具名、结果和耗时。 [OpenAI 工具结果与组件专用元数据](https://developers.openai.com/plugins/reference#tool-results)

## 部署与验收

1. 按 [部署步骤](stage-05-operations.md) 更新 Go 网关。文件面板已嵌入 Go 二进制。用同版本代码更新 Mac CLI，在已有 `.env` 所在的项目目录执行 `npm start`。
2. 在 ChatGPT 的现有自定义 MCP 中刷新工具，在新对话请求「打开工作区目录」，调用 `list_directory`。展开子目录并选择测试图片和 Markdown。按提示逐次批准。
3. 修改 Markdown 后点击保存。第一次在 Mac 终端按回车拒绝，确认草稿仍在、本机文件未写入。再次保存并输入验证码，确认本机文件更新。随后在本机修改文件，再用旧网页草稿保存，确认出现版本冲突。
4. 使用临时工作区里带模拟内容的 `.env` 文件验证授权。先拒绝，确认面板未显示内容。再通过目录面板单独打开并批准，确认浏览器组件显示内容。

```sh
npm test
(cd server && go test -v -run '^TestStage10' ./...)
```

仓库测试通过真实 Go MCP 网关、TLS WebSocket 和 Mac CLI 的伪终端验证授权与保存。ChatGPT 宿主验收需要在更新后的部署上进行。
