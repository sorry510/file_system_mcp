# Stage 0 选型与部署条件

[返回开发方案](../README.md)

本阶段确认能启动网关开发所需的决定。ChatGPT 网页版已有自定义 MCP 入口，首版选择 OAuth。Mac 的 `remote` CLI 已通过本地验证。 [ChatGPT 自定义 MCP 说明](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)

## 实现任务

1. 定下服务器语言和官方 MCP SDK。默认建议 TypeScript + Node.js。若日常维护更适合单二进制部署，选 Go。现有 Mac CLI 与两种方案都通过同一个 JSON 设备协议交互。
2. 确认服务器地址、证书和现有反代，分配公开 HTTPS `/mcp` 和 WSS `/agent`。确认 Mac 能出站到这个服务器，反代能转发 WebSocket 升级。
3. 选一个支持 MCP 授权发现、授权码 + PKCE S256 及资源绑定的现成 OAuth 服务。确认它与 ChatGPT 共有一种客户端注册方式。确定 MCP 资源标识，并在受保护配置登记唯一授权账号的 `iss` 和 `sub`。 [ChatGPT OAuth 文档](https://developers.openai.com/plugins/build/auth) · [MCP 授权规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)
4. 选第一个个人用例。默认从 Mac 的一个小工作区读取一份测试文件。需要跑测试时选一个短任务，稍后用 Stage 1 的测试工具确认账号具备相应的操作权限。

## 交付物

一份接入记录，包含服务器语言、选定的 OAuth 服务、资源 URL、Mac 出站路径和第一个用例。记录版本和配置项名称，密钥保存在各自的本机配置中。

## 验收清单

- [x] 确认 ChatGPT 有自定义 MCP 入口和 OAuth 选项。
- [x] 确认 Mac 使用 npm 包的前台 CLI 启动。
- [ ] 定下服务器技术、域名、证书和反代。
- [ ] 定下 OAuth 服务、资源标识和唯一授权账号。
- [ ] 选定日用场景及其测试文件，记录需要在 Stage 1 验证的权限。
