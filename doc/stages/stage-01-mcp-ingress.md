# Stage 1 网关 OAuth 和服务器测试调用

[返回开发方案](../README.md)

完成 Stage 0 的服务器和认证选择后，先让 ChatGPT 直接调用服务器。这个阶段的验收工具是 `server_ping`，返回一段由服务器生成的测试结果，可以在 Mac 关闭时使用。

## 实现任务

1. 采用选定语言的官方 MCP SDK，部署公网 HTTPS Streamable HTTP `/mcp`，注册只读的 `server_ping`。用 SDK 实现工具发现和调用，校验输入格式，按规范检查 `Origin` 并限制请求大小和等待时间。 [MCP Streamable HTTP 规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)
2. 在公网公布 OAuth 受保护资源元数据。无效或缺失令牌时返回 `401`，在 `WWW-Authenticate` 中指向元数据，供 ChatGPT 发现身份服务。工具发现和调用都经过身份与权限校验。 [ChatGPT MCP 认证文档](https://developers.openai.com/plugins/build/auth)
3. 由现成身份服务处理登录、授权和令牌。网关按该服务的令牌类型选定一种校验方式，检查签名或有效状态、有效期、授权范围、资源受众及允许的 `iss` 和 `sub`。OAuth 的 `resource`、元数据和令牌校验使用一致的资源标识。 [MCP 授权规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)
4. 用实际 ChatGPT 账号走完授权和 `server_ping`。若首个日用流程会改变 Mac 状态，用一个只改变内存标记的测试工具核对网页端的动作权限和确认提示，记录结果供 Stage 3 或 Stage 4 使用。

## 交付物

服务器 MCP 入口、OAuth 配置说明、`server_ping`，以及实际 ChatGPT 账号的授权和调用记录。

## 验收清单

- [ ] ChatGPT OAuth 登录后能列出并调用 `server_ping`，Mac 离线仍能取得服务器结果。
- [ ] 缺失、过期、受众错误或非授权账号的令牌无法访问工具。移除允许账号后，原本有效的令牌也失去网关准入。
- [ ] 如需操作型工具，实际账号能调用测试动作并完成界面要求的确认。
