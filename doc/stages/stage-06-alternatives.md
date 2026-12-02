# Stage 6 版本发布与按需扩展

[返回开发方案](../README.md)

个人日用版可以继续使用本地 npm 包。希望从 npm Registry 直接安装，或遇到现有能力的明确限制时，再启动对应子项。

## npm Registry 发布

1. 确定实际拥有发布权限的 npm 包名，保持 `remote` 子命令和配置项兼容。
2. 检查打包清单，确认只包含程序与说明。使用干净目录安装候选 `.tgz`，验证 `remote --help` 和测试网关握手。
3. 按实际授权发布。只在 Registry 已确认版本后提供 `npx <包名>@latest remote` 的启动命令。日常使用也可固定包版本。 [npm 的 bin 字段](https://docs.npmjs.com/cli/v11/configuring-npm/package-json/#bin)

## 按实际用例扩展

| 触发条件 | 做法 |
| --- | --- |
| 经常要找文件、读长日志或改一处文件 | 依次考虑限定目录的搜索、分段读取和带版本校验的单文件补丁 |
| 日用任务超过网页端等待时间或要跨断线查看 | 为选定任务增加可查询的作业 ID、输出读取和取消 |
| 服务器与 Mac 已存在可复用的私网 | 可评估受限 SSH 作为设备传输备选，ChatGPT 仍接网关的 `/mcp`。 [OpenSSH 密钥限制](https://man.openbsd.org/sshd#AUTHORIZED_KEYS_FILE_FORMAT) |
| 网关需要保持在私网且目标 ChatGPT 支持 Tunnel | 验证 OpenAI Secure MCP Tunnel 作为网页侧入口。Mac 到网关继续使用选定的设备通道。 [OpenAI Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) |

## 交付物

只交付被实际触发的版本或能力，并记录对应的安装、联调和回退方法。

## 验收清单

- [ ] 发布路径在无工作区的环境中可使用，包内容只包含预期文件，`remote` 命令能按说明安装和启动。
- [ ] 新能力从实际使用场景出发验证，原有 `mac_ping` 和日用工具仍能调用。
- [ ] 更换传输方式时，用真实 ChatGPT 重跑授权、同一 Mac 用例和断线恢复。
