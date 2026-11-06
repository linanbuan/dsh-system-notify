# native/evidence —— 通知实测证据

本目录只放**可提交、不含个人隐私**的证据文件（JSON 文本）。屏幕截图默认不放在这里：截图会拍到
用户当时的桌面/文档内容，不适合进仓库（`scripts/capture-evidence.ps1` 默认把截图写到
`%TEMP%\dsh-native-sink-evidence`，确认可公开后再手工复制过来）。

| 文件 | 生成命令 | 说明 |
| --- | --- | --- |
| `selftest.json` | `DshNotificationSink.exe --selftest` | 运行环境自检：CLR/OS、bootstrap 结果、`AppNotificationManager.IsSupported()`、通知开关、AUMID 注册内容、历史条数 |
| `history-winappsdk.json` | `DshNotificationSink.exe --history --limit 20` | `AppNotificationManager.GetAllAsync()` 的原始输出：证明通知真的进了通知中心（本应用 AUMID 名下） |
| `history-legacy.json` | `DshNotificationSink.exe --history-legacy --limit 20` | `ToastNotificationManager.History.GetHistory(aumid)` 的原始输出（交叉验证，旧版 API 也能看到同一批通知） |
| `notification-db.json` | `python scripts/export-notification-db.py --out evidence/notification-db.json` | Windows 通知平台数据库 `wpndatabase.db` 里属于本 AUMID 的记录：handler 类型、每条通知的 id/tag/group/到达时间/payload、该应用的通知开关（`s:banner`/`s:toast`） |
| `capture-summary.json` | `pwsh -File scripts/capture-evidence.ps1` | 抓取横幅时的时间线与结论（是否检测到横幅窗口、截图落盘位置） |

> 提交前请跑 `pwsh -File native/scripts/sanitize-evidence.ps1`：它把这些 JSON 里的本机绝对路径
> 归一化成 `<repo>` / `%USERPROFILE%` / `%TEMP%`。

实测环境：Windows 11 家庭中文版 10.0.26300，x64，.NET SDK 10.0.401，
Windows App Runtime 1.8 已安装（框架包 `Microsoft.WindowsAppRuntime.1.8` 8000.994.2142.0）。

实测结论：通知被 Windows 通知平台接收并写入通知中心（`historyCount` 与 `notificationCount` 均 > 0，
payload 与请求一致），但测试时段**屏幕上的横幅没有渲染**——当时机器处于全屏应用 + 勿扰/专注规则
生效状态，Windows 会把横幅抑制、只投递到通知中心。详见 `docs/native-sink.md` 的“实测证据”一节。
