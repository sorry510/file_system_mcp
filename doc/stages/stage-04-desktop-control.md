# Stage 4 单窗口操作

[返回开发方案](../README.md)

Stage 4 通过现有 OAuth 和 WSS 通道控制一个由 Mac 本机配置的前台窗口。仍用终端命令 `remote` 启停。CLI 在请求截图时启动 Swift 辅助程序。

从 Stage 7 开始，截图与点击各自要在 Mac 终端授权。切回本机 Terminal 输入验证码会更改前台窗口。实际点击需要在保持目标窗口前台的情况下完成授权。 [Stage 7 授权说明](stage-07-desktop-commander-compatibility.md)

## 工具接口

| 工具 | 条件与动作 |
| --- | --- |
| `desktop_snapshot` | 截取所配置的前台窗口，返回标准 MCP JPEG 图片、`snapshot_id`、`expires_at` 和控件信息。 |
| `desktop_click(snapshot_id, control_id)` | 按下最新截图中的指定控件。成功后用新截图确认变化。 |

文本输入对应的 `desktop_type` 随实际输入用例加入。

## Mac 配置

在 macOS 14 或更新版本上安装 Xcode 命令行工具。从源码根目录编译辅助程序，按系统提示授权屏幕录制和辅助功能，检查返回 `READY`。 [Apple 单窗口截图](https://developer.apple.com/documentation/screencapturekit/sccontentfilter/init(desktopindependentwindow:)) · [Apple Accessibility API](https://developer.apple.com/documentation/applicationservices/axuielement_h)

```sh
mkdir -p "$HOME/.config/personal-mac-mcp"
xcrun swiftc -O -parse-as-library -target "$(uname -m)-apple-macos14.0" \
    src/desktop-helper.swift -o "$HOME/.config/personal-mac-mcp/personal-mac-desktop"
"$HOME/.config/personal-mac-mcp/personal-mac-desktop" --request-permissions
"$HOME/.config/personal-mac-mcp/personal-mac-desktop" --check-permissions
```

在 Mac 的 `remote.env` 中加入三项。用本机实际的辅助程序绝对路径、应用 Bundle ID 和窗口完整标题替换示例。从已登录的 Mac 会话启动 CLI，然后将目标窗口置于前台。配置由 Mac 本机决定。

```dotenv
MAC_MCP_DESKTOP_HELPER=/Users/you/.config/personal-mac-mcp/personal-mac-desktop
MAC_MCP_DESKTOP_BUNDLE_ID=com.apple.calculator
MAC_MCP_DESKTOP_WINDOW_TITLE=Calculator
```

```sh
npx --yes . remote --env-file "$HOME/.config/personal-mac-mcp/remote.env"
```

## 截图和点击

1. Swift 用 ScreenCaptureKit 截取选中窗口。JPEG 最大为 1280 × 960 像素、192 KiB。Accessibility 返回窗口内最多 32 个可按下的按钮、复选框或单选按钮。控件坐标用于对应截图中的位置，点击参数使用两个 ID。
2. 截图 ID 有效期为 30 秒，绑定当前设备连接、窗口及可操作控件。生成新截图会替换旧 ID。点击消耗有效 ID，再复核权限、前台窗口和目标控件，并调用 Accessibility 的按下动作。 [Apple 按下动作](https://developer.apple.com/documentation/applicationservices/1462091-axuielementperformaction)
3. 关闭 CLI 或设备断线会清除截图状态。过期或已使用的 ID 返回 `INVALID_SNAPSHOT`。焦点、窗口或权限变化时拒绝受影响的操作。点击已经转发但结果无法确认时返回 `OUTCOME_UNKNOWN`，重连后可用新截图核对。桌面功能未启用时返回 `DESKTOP_DISABLED`。

## 本地联调

从源码根目录运行以下命令，用测试辅助程序验证 Go MCP 图片、点击和重连。Mac 原生接口另用临时 AppKit 窗口验证。

```sh
npm ci
(cd server && go test -v -run TestDesktopToolsThroughGateway)
```

## 验收清单

- [x] 从本地 OAuth MCP 客户端经 Go 网关、WSS 和 Mac CLI 操作临时 AppKit 窗口。实际点击后，新截图和按钮标签均发生变化。
- [x] 本机验证窗口切换后即使切回原窗口，旧截图 ID 仍失效。已使用的 ID 也会被拒绝。
- [x] 本地 Go MCP 客户端收到标准 JPEG 和控件信息。网关拒绝损坏图片，设备重连后旧截图 ID 失效。
- [ ] 实际 ChatGPT 能读出测试图片中的标记，并确认操作型工具的授权提示。
- [ ] 实际 ChatGPT 能看到选定窗口、点击指定控件并用新截图确认变化。
- [ ] 在部署环境验证锁屏与撤回权限后的拒绝行为。
