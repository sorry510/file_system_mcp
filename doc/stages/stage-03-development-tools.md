# Stage 3 日用文件

[返回开发方案](../README.md)

Stage 3 复用 Stage 2 的 OAuth 和设备通道。Mac 在本机配置一个授权工作区。Stage 9 的 [Mac 本机命令会话](stage-09-command-sessions.md) 替代了早期的预设任务。

文件调用按 Mac 配置的工作区执行。文本分页、图片预览、目录树和文件属性见 [Stage 7 文件工具](stage-07-desktop-commander-compatibility.md)。

## 工具接口

| 工具 | 范围 | 输出 |
| --- | --- | --- |
| `read_file(path)` | 工作区文件读取，文本支持分页 | `path` 和 `content`，[各格式和续读参数](stage-07-desktop-commander-compatibility.md) |
| `list_files(path)` | 只列一层，用 `.` 查看工作区根目录，最多扫描 64 个条目 | `path`、`entries` 和 `truncated` |

## Mac 配置

在已有的 `remote.env` 加上所需配置，把以下路径换成 Mac 上的实际绝对路径。

```dotenv
MAC_MCP_WORKSPACE=/Users/you/projects/demo
```

`MAC_MCP_WORKSPACE` 启用工作区文件工具。调用使用工作区相对路径，最多 512 字节。目录列表可以显示符号链接，读取和进入链接时会拒绝。条目数据上限为 16 KiB，达到字节或条目上限时返回 `truncated: true`。

重新启动 Mac CLI 后，调用 `list_files` 查看 `.`，再用 `read_file` 读取其中一份文件。未配置工作区时返回 `WORKSPACE_DISABLED`。

```sh
npx --yes . remote --env-file "$HOME/.config/personal-mac-mcp/remote.env"
```

## 执行与断线

网关将这些文件读取工具标为只读。文件读取受工作区边界约束。设备同一时间处理一个调用，断线会取消正在等待的授权。重连后可以发起新调用和授权。

## 本地联调

从源码根目录运行下列命令。测试通过真实 Go MCP 客户端、TLS 设备通道和 Mac CLI 访问临时工作区。

```sh
npm ci
(cd server && go test -v -run TestStage3ThroughGateway)
```

## 验收清单

- [x] 本地通过 OAuth、Go 网关和真实 Mac CLI 读取临时工作区文件，返回内容与本机一致。
- [x] 验证越界路径、符号链接、非普通文件、超限文本和无效 UTF-8 的拒绝结果，以及目录列表的条目上限。
- [x] 未配置工作区时返回相应错误。重连后可发起新读取。
- [ ] ChatGPT 能读取只存在于 Mac 授权目录的文件，结果与本机一致。
