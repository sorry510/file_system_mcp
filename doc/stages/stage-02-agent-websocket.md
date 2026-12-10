# Stage 2 WSS 设备通道与端到端联调

[返回开发方案](../README.md)

本阶段复用已经实现的 OAuth 和 MCP 入口，在同一个 Go 网关加入 `/agent`。Mac CLI 读取 `MAC_MCP_URL` 和 `MAC_MCP_DEVICE_KEY`，校验服务器证书后主动连接，并在终端显示启动时生成的标记。公网 ChatGPT 联调暂缓。 [Mac CLI 启动和配置](../../README.md)

## 网关行为

1. 网关在 WebSocket 升级前校验设备专用 Bearer 密钥。`/mcp` 继续校验 OAuth 令牌。
2. 网关保留一条设备连接。新连接须在 5 秒内发送 `ready`，有连接占用时第二条连接收到 HTTP `409`。网关每 15 秒发送 Ping，单次等待 Pong 最多 12 秒，连续两次超时才关闭连接。CLI 每 15 秒发送 Ping，45 秒未收到任何消息、Ping 或 Pong 时重连。短时间连续断开时，重试间隔从 1 秒逐次翻倍，最长 30 秒。
3. 经过 OAuth 授权的客户端可以调用只读工具 `mac_ping`。网关生成调用 ID 和 5 秒截止时间，转发给当前设备，并校验回复 ID 与结果结构。设备发回的 UUID 标记与 CLI 终端一致。

## 配置与本地联调

在网关和 Mac 的受保护配置中设置同一个 `MAC_MCP_DEVICE_KEY`。密钥用 `openssl rand -hex 32` 生成，独立于网关的 `MCP_OWNER_KEY`。Go 程序读取到设备密钥后启用 `/agent` 和 `mac_ping`。更换设备密钥时更新两端配置并重启网关与 CLI。公网部署时，HTTPS 反向代理将 WebSocket 升级请求转发到网关，保留公开域名的 `Host` 与 `Authorization`，空闲超时应覆盖心跳周期。

在源码根目录运行下列命令。测试在回环地址启动带临时证书的网关，通过真实 CLI 和 MCP 客户端核对标记。

```sh
npm ci
(cd server && go test -v -run 'Test(DeviceRelay|MacCLIThroughGateway)$')
```

部署后，Mac 端的 `MAC_MCP_URL` 指向 `wss://<部署域名>/agent`。在 ChatGPT 中调用 `mac_ping`，应返回 Mac 终端的 `Probe marker`。

## 设备消息格式

文本帧使用 JSON，`type` 区分消息种类。截止时间使用 Unix 毫秒时间戳。

| 方向 | `type` | 字段与含义 |
| --- | --- | --- |
| Mac → 网关 | `ready` | CLI 可以接收调用。`tool_protocol_version: 3` 表示支持文件分页和结构化文档操作。命令工具要求 `native_commands`、`shell_commands` 和 `durable_tasks` 为 `true`。`connection_id` 关联本次连接的两端日志 |
| 网关 → Mac | `call` | `id`（非空字符串，最多 128 字符）、`tool`、`args`、`expires_at` |
| Mac → 网关 | `result` | 同一 `id`，附成功数据 `result` 或失败原因 `error.code` |
| Mac → 网关 | `log` | Stage 9 命令会话状态与输出进度。字段为 `log.event`、`log.pid`、`log.task_id`、`log.status` 和 `log.output_bytes` |

`mac_ping` 的 `args` 是空对象。成功结果包含 `status`（值为 `ok`）、`platform` 和 `marker`（UUID）。后续工具沿用同一消息格式。CLI 接收网关请求的上限为 64 KiB。Stage 4 起网关接收设备消息的上限为 512 KiB，以容纳截图结果。 [文件工具](stage-03-development-tools.md) · [单窗口工具](stage-04-desktop-control.md) · [命令会话日志](stage-09-command-sessions.md#wss-日志)

## 断线与超时处理

| 场景 | 行为 |
| --- | --- |
| Mac 离线或还未发送 `ready` | 返回 `DEVICE_OFFLINE` |
| 旧版 CLI 已连接，收到需要访问本机数据或执行操作的调用 | 返回 `AGENT_UPGRADE_REQUIRED` |
| 已有一个设备调用在途 | 返回 `DEVICE_BUSY`，完成后可重新请求 |
| 调用到达 Mac 时已过期 | CLI 返回 `CALL_EXPIRED` |
| 只读请求超时或连接中断 | 分别返回 `DEVICE_TIMEOUT` 或 `DEVICE_OFFLINE` |
| 匹配当前调用的结果格式错误 | 返回 `INVALID_DEVICE_RESULT` |
| 回应来自旧连接、已超时或已结束的 ID | 丢弃回应，以免影响下一次调用 |

网页请求中止后，已发出的调用仍保留到设备回应、断线或截止时间。设备重连后接收新调用。操作已发出但没收到确认时返回 `OUTCOME_UNKNOWN`。已经启动的本机命令继续运行，重连后用 `list_sessions` 查询。 [任务恢复](stage-09-command-sessions.md#断线恢复)

## 交付物

已实现的 `/agent`、从 `/mcp` 转发的 `mac_ping`，以及本地端到端验收记录。公网端到端记录随网页端联调补齐。

## 验收清单

- [x] 本地 TLS 测试验证 Mac CLI 的设备认证、`mac_ping`、过期请求拒绝和重连。
- [x] 本地 MCP 客户端通过 Go 网关调用真实 CLI，取得和 Mac 终端一致的标记。
- [x] 错误设备密钥无法升级连接，设备密钥与 OAuth 令牌分别验证。
- [x] 验证未就绪、离线、重复连接、设备忙、超时和迟到响应。
- [x] 本地 HTTPS 反代下，编译后的网关通过心跳与进程重启测试。CLI 重连后能接收新调用，重启 CLI 后返回新标记。
- [ ] 在真实 ChatGPT 中调用 `mac_ping`，取得和 Mac 终端一致的标记。
- [ ] 在部署环境中验证网关重启与跨设备网络变化后的重连。
