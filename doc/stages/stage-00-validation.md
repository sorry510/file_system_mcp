# Stage 0 选型与部署条件

[返回开发方案](../README.md)

Go、内置 OAuth 和 Mac 前台 CLI 已定。网关可以在本机开发和联调，部署域名在 ChatGPT 网页端验收前确定。 [ChatGPT 自定义 MCP 说明](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)

## 实现任务

1. 服务器使用 Go 和官方 MCP SDK，编译成一个可执行文件。现有 Mac CLI 使用 Node.js，设备侧沿用 JSON 消息协议。
2. 确认公网域名、证书和反向代理。域名配置到 `MCP_PUBLIC_ORIGIN`，HTTPS `/mcp` 作为 ChatGPT 的 MCP 地址。Stage 2 使用同一域名的 WSS `/agent`，验证 Mac 出站和 WebSocket 升级。
3. OAuth 与 MCP 放进同一个 Go 程序。仅授予通过所有者密钥确认的请求。ChatGPT 使用固定的客户端元数据 URI（CIMD）和固定回调，通过授权码及 PKCE S256 换取绑定到 `/mcp` 的访问令牌。 [ChatGPT OAuth 文档](https://developers.openai.com/plugins/build/auth) · [MCP 授权规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)
4. 选第一个个人用例。默认从 Mac 的一个小工作区读取一份测试文件。需要跑测试时选一个短任务，稍后用 Stage 1 的测试工具确认账号具备相应的操作权限。

## 交付物

一份接入记录，包含服务器语言、选定的 OAuth 服务、资源 URL、Mac 出站路径和第一个用例。记录版本和配置项名称，密钥保存在各自的本机配置中。

## 验收清单

- [x] 确认 ChatGPT 有自定义 MCP 入口和 OAuth 选项。
- [x] 确认 Mac 使用 npm 包的前台 CLI 启动。
- [x] 选定 Go、官方 MCP SDK 和内置 OAuth，确定单一所有者授权方式与资源地址格式。
- [ ] 定下公网域名、证书和反向代理。
- [ ] 选定日用场景及其测试文件，记录需要在 Stage 1 验证的权限。
