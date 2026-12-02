# Stage 1 网关 OAuth 和服务器测试调用

[返回开发方案](../README.md)

同一个 Go 程序提供 OAuth 和 MCP。这个阶段以 `server_ping` 验证 ChatGPT 能完成 OAuth 授权、发现工具并调用服务器，Mac 离线时也可使用。

## 实现任务

1. 用 Go MCP SDK 提供 Streamable HTTP `/mcp`，注册只读的 `server_ping`。无效或缺失令牌返回 `401`，在 `WWW-Authenticate` 中指向资源元数据。工具发现和调用都校验令牌。 [MCP Streamable HTTP 规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)
2. 网关提供 `/.well-known/oauth-protected-resource/mcp` 以及 `/.well-known/oauth-authorization-server`。OAuth 授权服务器与 `/mcp` 使用同一域名。Go 进程启动时验证 ChatGPT 公布的 CIMD 客户端元数据，使用其固定回调，授权回调带上发行方 `iss`。 [ChatGPT MCP 认证文档](https://developers.openai.com/plugins/build/auth)
3. 所有者在网关的 `/oauth/authorize` 页面输入密钥确认授权。ChatGPT 在 `/oauth/token` 用授权码和 PKCE S256 校验值换取访问令牌。授权码有效期为 3 分钟，只可兑换一次。访问令牌有效期为 1 小时，绑定 `/mcp` 资源及 `mcp:use` 权限。令牌保存在进程内存中，到期或重启后重新授权。 [MCP 授权规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)
4. 用实际 ChatGPT 账号走完授权和 `server_ping`。若首个日用流程会改变 Mac 状态，用一个只改变内存标记的测试工具核对网页端的动作权限和确认提示，记录结果供 Stage 3 或 Stage 4 使用。

## 启动与联调

服务器需要 Go 1.25 或更新版本，启动时需要能出站访问 `https://chatgpt.com/oauth/client.json`。从项目根目录运行以下命令，用回环地址测试。

```sh
cd server
go test ./...
export MCP_OWNER_KEY="$(openssl rand -hex 32)"
go run .
```

| 配置 | 用途 |
| --- | --- |
| `MCP_PORT` | Go 监听 `127.0.0.1` 上的端口，默认 `8080`。 |
| `MCP_PUBLIC_ORIGIN` | 部署后设置为公开 HTTPS 源，例如 `https://mcp.example.com`。本机默认 `http://127.0.0.1:8080`。 |
| `MCP_OWNER_KEY` | 保存到服务器的受保护配置。用 `openssl rand -hex 32` 生成后保存，授权时在网关同意页输入。Mac 设备使用独立密钥。 |

部署时在 `server/` 运行 `go build -o personal-mac-mcp-server .`，用同机的 HTTPS 反向代理向 Go 转发 MCP、OAuth 和元数据路径，保留公开域名的 `Host` 和 `Authorization` 请求头。ChatGPT 自定义 MCP 选择 OAuth，填写 `MCP_PUBLIC_ORIGIN` 后接 `/mcp`。授权完成后调用 `server_ping`，预期返回 `personal-mac-mcp: server_pong`。

## 交付物

服务器 MCP 入口、OAuth 配置说明、`server_ping`，以及实际 ChatGPT 账号的授权和调用记录。

## 验收清单

- [x] 本地 Go MCP 客户端完成 OAuth 发现、授权码兑换、工具发现和 `server_ping` 调用。
- [x] 本地验证拒绝无效令牌、错误所有者密钥、未登记回调、错误资源及不匹配的 PKCE 校验值。同一个授权码只能兑换一次。
- [x] Chrome 提交本地授权表单成功。用模拟回调验证授权码、`state` 和 `iss`。
- [ ] ChatGPT OAuth 登录后能列出并调用 `server_ping`，Mac 离线仍能取得服务器结果。
- [ ] 公网入口正确发现 OAuth 元数据，缺失令牌时提示授权。令牌到期或网关重启后须重新授权。
- [ ] 如需操作型工具，实际账号能调用测试动作并完成界面要求的确认。
