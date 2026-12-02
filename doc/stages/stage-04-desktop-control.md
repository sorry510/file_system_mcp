# Stage 4 单窗口操作

[返回开发方案](../README.md)

这是可选阶段。Stage 2 通过且确实需要操作 Mac 上的其他应用时，选一个具体窗口与动作。Mac 仍由终端命令 `remote` 启动，原生能力按需由 CLI 调用本地命令行辅助程序。

## 工具接口

| 工具 | 条件与动作 |
| --- | --- |
| `desktop_snapshot` | 捕获一个本机选定的窗口，返回 MCP 图片、短时有效的截图 ID 和可用控件 |
| `desktop_click` | 用有效截图 ID 操作对应窗口内的控件 |
| `desktop_type` | 用例需要输入时启用，接收窗口控件和有限长度的文本 |

## 实现任务

1. 用实际 ChatGPT 账号验证模型能读出一张固定测试图片的标记，并用 Stage 1 的测试动作确认操作权限。再开始接触真实窗口。
2. 在已登录、未锁屏的 Mac 上，由本机用户选择授权窗口，在系统设置授予屏幕录制和辅助功能权限。用 ScreenCaptureKit 截取单帧，用 Accessibility 定位目标控件。CLI 在终端显示状态，按 Ctrl+C 可停止连接。 [Apple 截图示例](https://developer.apple.com/documentation/screencapturekit/capturing-screen-content-in-macos) · [Apple Accessibility API](https://developer.apple.com/documentation/applicationservices/axuielement_h)
3. 对图片尺寸和字节数设上限，由网关返回标准 MCP 图片。每个截图 ID 绑定本机会话、窗口和控件，短时有效，只用于一次操作。执行前复核目标窗口、权限和时效。
4. 点击或输入后用新截图确认结果。锁屏、变更目标窗口、权限丢失或关闭 CLI 时使旧截图 ID 失效。

## 交付物

从 CLI 启停的单窗口能力，以及一个真实 ChatGPT 的截图、点击和复查流程。

## 验收清单

- [ ] 实际模型能读出测试图片中的标记，并能调用操作型工具。
- [ ] ChatGPT 能看见授权窗口、点击指定控件并通过新截图确认变化。
- [ ] 锁屏、撤权、窗口切换和重复使用旧截图 ID 时，输入被拒绝。
