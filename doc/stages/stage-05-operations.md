# Stage 5 个人运行交付

[返回开发方案](../README.md)

服务器运行单个 Go 进程，同机 HTTPS 反向代理接入 ChatGPT 和 Mac。Mac 从本地 npm 包启动 `remote`。日常链路先用 Stage 3 的 `read_file` 验收。部署域名确定后，将本页的 `mcp.example.com` 换成实际域名。

## 服务器部署

编译需要 Go 1.25 或更新版本。网关启动时读取 ChatGPT 公开的 OAuth 客户端元数据，服务器需要能访问该地址。 [ChatGPT 客户端元数据](https://chatgpt.com/oauth/client.json)

1. 编译网关，将配置示例复制到受保护的位置。用 `openssl rand -hex 32` 分别生成 `MCP_OWNER_KEY` 和 `MAC_MCP_DEVICE_KEY`，并把 `MCP_PUBLIC_ORIGIN` 设为实际 HTTPS 源。所有者密钥用于 OAuth 同意页，设备密钥与 Mac CLI 共享。 [网关配置示例](../../deploy/gateway.env.example)
2. 同机反代将 `/mcp`、`/agent`、`/oauth/*` 和 `/.well-known/*` 转发到 `127.0.0.1:8080`。保留公开域名的 `Host`、`Authorization` 和 WebSocket 升级请求。若调整 `MCP_PORT`，也调整代理上游端口。 [Caddyfile 示例](../../deploy/Caddyfile.example) · [Caddy HTTPS](https://caddyserver.com/docs/automatic-https) · [Caddy 反向代理](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)
3. 用现有进程管理工具启动二进制并加载环境变量。首次运行也可在前台检查启动日志。

### 编译与前台启动

从源码根目录编译，复制配置示例后填入实际域名与两把密钥。已有配置时直接编辑现有文件。

```sh
mkdir -p dist
(cd server && go build -o ../dist/personal-mac-mcp-server .)
install -d -m 0700 "$HOME/.config/personal-mac-mcp"
test -e "$HOME/.config/personal-mac-mcp/gateway.env" ||
    install -m 0600 deploy/gateway.env.example "$HOME/.config/personal-mac-mcp/gateway.env"
```

```sh
(
    set -a
    . "$HOME/.config/personal-mac-mcp/gateway.env"
    set +a
    exec ./dist/personal-mac-mcp-server
)
```

### Linux systemd 服务

在使用 systemd 的 Linux 上，可安装随附的服务样例。将为服务器系统编译的二进制和填好的配置复制到 unit 指定的位置。 [systemd 服务样例](../../deploy/personal-mac-mcp.service) · [systemd 配置文档](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html)

```sh
sudo install -m 0755 dist/personal-mac-mcp-server /usr/local/bin/personal-mac-mcp-server
sudo install -d -m 0750 /etc/personal-mac-mcp
sudo install -m 0600 "$HOME/.config/personal-mac-mcp/gateway.env" /etc/personal-mac-mcp/gateway.env
sudo install -m 0644 deploy/personal-mac-mcp.service /etc/systemd/system/personal-mac-mcp.service
sudo systemctl daemon-reload
sudo systemctl enable --now personal-mac-mcp
```

部署 Caddy 时，把示例站点合并到已有 Caddyfile，替换域名并核对 DNS。使用系统服务运行 Caddy 时，可按以下步骤检查和加载配置。

```sh
sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo systemctl reload caddy
```

## Mac 安装与验收

Mac 需要 Node.js 22.12 或更新版本。在源码目录打包，或把生成的 `.tgz` 复制到 Mac。更新 `remote.env` 中的设备地址及设备密钥，保持文件权限为 `0600`。验收文件工具时，在 `MAC_MCP_WORKSPACE` 配置 Mac 上的绝对目录，并准备专用的 `stage5-note.txt` 测试文件。 [Mac 配置示例](../../deploy/remote.env.example)

```sh
mkdir -p dist
npm pack --pack-destination dist
install -d -m 0700 "$HOME/.config/personal-mac-mcp"
test -e "$HOME/.config/personal-mac-mcp/remote.env" ||
    install -m 0600 deploy/remote.env.example "$HOME/.config/personal-mac-mcp/remote.env"
```

```sh
npx --yes --package ./dist/personal-mac-mcp-0.1.0.tgz -- \
    personal-mac-mcp remote --env-file "$HOME/.config/personal-mac-mcp/remote.env"
```

`--package` 指向包在 Mac 上的实际位置。在 ChatGPT 自定义 MCP 选择 OAuth，输入 `https://mcp.example.com/mcp`，在网关授权页输入所有者密钥。调用 `server_ping`、`mac_ping`，最后用 `read_file` 读取 `stage5-note.txt`。对照终端的探测标记和本机测试文件。 [OAuth 与 MCP 入口](stage-01-mcp-ingress.md) · [工作区配置](stage-03-development-tools.md)

## 停用、轮换和恢复

| 操作 | 恢复方式及预期结果 |
| --- | --- |
| 暂停 Mac | 在 Mac 按 Ctrl+C。文件工具返回 `DEVICE_OFFLINE`，`server_ping` 仍可用。重新运行原命令后恢复读取。 |
| 重启网关 | 对服务运行 `sudo systemctl restart personal-mac-mcp`。Mac 使用原设备密钥自动重连，ChatGPT 完成新一次 OAuth 授权后继续调用。 |
| 撤回当前网页授权 | 更新服务器上的 `MCP_OWNER_KEY` 并重启网关。原访问令牌随旧进程失效，重新授权使用新所有者密钥。 |
| 撤回旧设备凭据 | 停止 Mac CLI，在两端写入同一把新 `MAC_MCP_DEVICE_KEY`。重启网关和 Mac CLI。旧设备密钥被拒绝，ChatGPT 重新授权。 |
| 暂停整个入口 | 对服务运行 `sudo systemctl stop personal-mac-mcp`。前台运行时按 Ctrl+C。恢复网关后 Mac 重连，ChatGPT 重新授权。 |

授权码和访问令牌保存在网关进程内存中，重启会清空。断线期间有结果未知的文件操作或点击时，先在 Mac 确认状态，再发起新调用。已经启动的本机命令在 WebSocket 断开后继续运行。Mac 重连后调用 `list_sessions` 查询任务。 [任务恢复](stage-09-command-sessions.md#断线恢复)

## 日志与排错

网关的工具日志记录工具名、调用 ID、状态和毫秒耗时。WSS 下发沿用同一个调用 ID。Mac 和网关的 WSS 日志可用同一个 `connection_id` 关联，断开时记录连接时长、关闭码和原因。使用 systemd 时运行 `sudo journalctl -u personal-mac-mcp -f`。

1. 检查公网 HTTPS。未认证的 `/mcp` 应返回 `401` 和带资源元数据地址的 `WWW-Authenticate`。元数据应列出同源的 OAuth 发行方。
2. 若 `server_ping` 成功而 `mac_ping` 报离线，核对 Mac 终端提示、WSS 地址和设备密钥。网关显示 `Mac agent ready` 后再运行 Mac 工具。
3. 若 `mac_ping` 成功而 `read_file` 失败，按日志中的 `WORKSPACE_DISABLED`、`INVALID_PATH` 或其他工具状态检查 Mac 本机配置。
4. 若短时间反复重连，对照 Mac 的 `WebSocket disconnected` 与网关的 `Mac agent disconnected` 或 `heartbeat timeout`。`close_code=1006` 表示 Mac 没收到 WebSocket Close 帧。若每次的 `connected_ms` 接近固定值，检查反向代理和负载均衡的 WebSocket 空闲超时或连接时限。

```sh
curl -sS -D - -o /dev/null https://mcp.example.com/mcp
curl -fsS https://mcp.example.com/.well-known/oauth-protected-resource/mcp
```

## 验收清单

- [x] 本地用编译后的 Go 网关、Caddy HTTPS 反代和实际 npm 包读取同一份 Mac 测试文件。
- [x] 本地验证停止和重启 Mac CLI、重启网关，以及暂停测试 CLI 至 WebSocket 心跳超时后的重连。
- [x] 本地轮换所有者密钥和设备密钥。验证旧所有者密钥、旧访问令牌和旧设备密钥被拒绝，新凭据恢复同一文件读取。
- [x] 本地检查工具日志的调用 ID、工具名、状态和耗时，确认样本中的凭据和文件数据未写入日志。
- [x] 编译 Linux arm64 网关，并在 Debian 环境用 `systemd-analyze verify` 验证服务样例。
- [ ] 公网部署后从真实 ChatGPT 完成授权、文件读取和重启后的重新授权。
- [ ] 在实际 Mac 上切换网络和恢复睡眠，确认重连后可继续读取同一份文件。
