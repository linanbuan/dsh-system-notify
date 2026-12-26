# Windows App SDK 原生通知发送端（native sink）

DSH 宿主插件在「会话要求授权 / 电脑操控请求 / 会话终止 / 任务结束」时需要弹一条 **Windows 系统通知**。
这个文档描述的是最底层那一段：一个可以被 Node 插件以子进程方式调用的原生助手
`native/bin/<Configuration>/DshNotificationSink.exe`，它用 **Windows App SDK 的
`AppNotificationManager`**（NuGet 包 `Microsoft.WindowsAppSDK`）真实弹出通知。

插件 1.2.0 默认传入 `topmost: true` 和 `slot: 0..2`。直接调用时省略这两个字段继续使用系统横幅。助手依赖 .NET 10 Desktop Runtime x64。卡片使用 [SetWindowPos](https://learn.microsoft.com/windows/win32/api/winuser/nf-winuser-setwindowpos) 和 [WS_EX_NOACTIVATE](https://learn.microsoft.com/windows/win32/winmsg/extended-window-styles) 保持置顶并保留输入焦点。显示成功后立即输出 `via: "topmost"`，进程在卡片关闭后退出。调用方读到确认行即可取消启动超时，等进程结束再复用位置。通知中心使用 [SuppressDisplay](https://learn.microsoft.com/windows/windows-app-sdk/api/winrt/microsoft.windows.appnotifications.appnotification.suppressdisplay) 静默留档，卡片确认不表示留档成功。

- 代码：`native/`（`NativeNotificationSink.csproj` + `*.cs`）
- 证据：`native/evidence/`
- 旧版 UWP `ToastNotificationManager` 只作为 **Windows App SDK 路径失败时的降级方案**，见第 8 节。

---

## 1. 快速开始

```powershell
# 构建（产物：native/bin/Release/，Windows PowerShell 5.1 和 pwsh 7 都能跑）
pwsh -File native/build.ps1 -Clean -Check

# 发一条通知（argv[1] = 请求 JSON 文件）
native\bin\Release\DshNotificationSink.exe native\samples\basic.json
# {"ok":true,"aumid":"DeepSeek.DSH.SystemNotification","notificationId":8841,"elapsedMs":533,"via":"winappsdk"}

# 或者走 stdin
'{"title":"你好","body":"来自 stdin 的通知","tag":"dsh-hello"}' | native\bin\Release\DshNotificationSink.exe
```

Node 侧最小调用（完整示例见 `native/samples/invoke-from-node.cjs`）：

```js
const { spawnSync } = require('node:child_process');
const r = spawnSync('native\\bin\\Release\\DshNotificationSink.exe', [], {
  input: JSON.stringify({ title: '需要授权', body: 'agent 想修改 package.json', tag: 'dsh-auth' }),
  encoding: 'utf8',
  windowsHide: true,   // 不要弹控制台窗口
  timeout: 3000,
});
const result = JSON.parse(r.stdout.trim());   // stdout 只有一行 JSON
```

---

## 2. 输入协议

助手按下面的顺序取请求，**只取第一个命中的来源**：

1. `argv[1]` 是一个已存在的文件路径 → 读该文件（UTF-8）；
2. `argv[1]` 以 `{` 开头 → 直接当内联 JSON；
3. 没有参数且 stdin 被重定向 → 读 stdin 直到 EOF；
4. 都没有 → `INVALID_INPUT` / `USAGE`。

请求对象字段（**大小写不敏感**，未知字段忽略，除 `title` 外都可选）：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | string | 否 | 调用方自己的业务 id，仅用于诊断，不参与去重 |
| `title` | string | **是** | 通知第一行文本；空则返回 `INVALID_INPUT`。超过 256 字符截断 |
| `body` | string | 否 | 第二行文本，超过 2048 字符截断 |
| `appName` | string | 否 | 通知里显示的应用名（写进 AUMID 的 `DisplayName`）。默认 `DeepSeek Harness` |
| `appIconPath` | string | 否 | 通知里显示的应用图标（写进 AUMID 的 `IconUri`）。文件路径，支持 `%ENV%`；不存在时回落到内置图标 `assets/dsh-notification.png` |
| `aumid` | string | 否 | 覆盖默认 AUMID，只允许 `[A-Za-z0-9._-]`、长度 3..128。默认 `DeepSeek.DSH.SystemNotification` |
| `tag` | string | 否 | toast tag，**Windows 上限 16 字符**，超长截断并 warn |
| `group` | string | 否 | toast group，**上限 64 字符**，超长截断并 warn |
| `scenario` | string | 否 | `default` / `reminder` / `alarm` / `incomingCall` / `urgent`（大小写、`-`/`_` 不敏感），未知值 warn 后按 `default` |
| `urgency` | string | 否 | `low` / `normal`（默认）/ `high`（`critical`、`urgent` 视同 high），映射见下 |
| `attribution` | string | 否 | toast 底部归属文本（`placement="attribution"`），超过 256 截断 |
| `launchArgs` | string | 否 | 写进 `toast@launch`（点击通知时交给系统的激活参数），超过 2048 截断 |
| `actions` | array | 否 | 按钮数组，**最多 5 个**，超出只取前 5 个并 warn |

`actions[]` 元素：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | 按钮 id（`arguments` 缺省时用来拼 `action=<id>`） |
| `text` | string | 按钮文字，必填；空则该按钮被跳过 |
| `arguments` | string | 点击时回传给应用的参数字符串，默认 `action=<id>` |
| `activationType` | string | `foreground`（默认）/ `background`，其它值 warn 后按 `foreground` |

`urgency` 映射（实测）：

| urgency | 实际效果 |
| --- | --- |
| `low` | `<audio silent="true"/>`，静音通知 |
| `normal` | 系统默认声音 |
| `high` | `AppNotification.Priority = High`、`toast@duration="long"`、`ms-winsoundevent:Notification.Reminder` 提示音 |

### 示例

```json
{
  "id": "approval-42",
  "appName": "DeepSeek Harness",
  "title": "需要你确认：执行命令",
  "body": "agent 想运行 npm run build，请回到 DSH 会话确认后继续。",
  "tag": "dsh-approval",
  "group": "dsh",
  "scenario": "reminder",
  "urgency": "high",
  "attribution": "DeepSeek Harness · 原生发送端",
  "launchArgs": "dsh://approval/42",
  "actions": [
    { "id": "approve", "text": "允许", "arguments": "action=approve&id=42", "activationType": "foreground" },
    { "id": "deny", "text": "拒绝", "arguments": "action=deny&id=42", "activationType": "foreground" }
  ]
}
```

---

## 3. 输出协议

**stdout 永远只有一行严格 JSON**（UTF-8、无 BOM、无任何 .NET 日志，中文原样输出不转义成 `\uXXXX`）；
诊断信息只写 stderr。

成功（退出码 0）：

```json
{"ok":true,"aumid":"DeepSeek.DSH.SystemNotification","notificationId":8841,"elapsedMs":533,"via":"winappsdk"}
```

| 字段 | 说明 |
| --- | --- |
| `aumid` | 本次使用的 AUMID（默认 `DeepSeek.DSH.SystemNotification`） |
| `notificationId` | Windows App SDK 回传的通知 id（可用于 `RemoveByIdAsync`）。**降级路径下固定为 `0`**（旧 API 不回传数字 id） |
| `elapsedMs` | 从进程启动到写出结果的耗时（含 .NET 启动） |
| `via` | `winappsdk`（主路径）或 `legacy`（降级路径），便于调用方判断是否降级 |

失败（退出码非 0，同时把 `error: <code>: <message>` 写 stderr）：

```json
{"ok":false,"code":"SHOW_FAILED","message":"AppNotificationManager.Show() 失败: Exception: ... (0x80004005)","elapsedMs":512}
```

### 错误码 ↔ 退出码

| code | 退出码 | 含义 / 处置 |
| --- | --- | --- |
| （成功） | 0 | 通知已提交给 Windows 通知平台 |
| `USAGE` / `INVALID_INPUT` | 2 | 参数或请求 JSON 非法（缺 `title`、`aumid` 非法、JSON 语法错误…） |
| `INPUT_READ_FAILED` | 3 | `argv[1]` 文件不存在 / 读文件失败 |
| `BOOTSTRAP_FAILED` | 4 | 加载 Windows App Runtime 失败（未安装或版本过低），message 含 hr 与所需版本 |
| `WINAPPSDK_NOT_SUPPORTED` | 5 | `AppNotificationManager.IsSupported() == false` |
| `REGISTER_FAILED` | 6 | 写 HKCU AUMID 键失败，或 `AppNotificationManager.Register()` 抛错 |
| `SHOW_FAILED` | 7 | payload 非法或 `Show()` 抛错 |
| `NOTIFICATIONS_DISABLED` | 8 | 系统里本应用/本用户通知被关闭（`AppNotificationManager.Setting`） |
| `LEGACY_FALLBACK_FAILED` | 9 | 主路径失败 **且** 旧版 Toast 降级也失败（message 里带两段原因） |
| `HISTORY_FAILED` | 10 | `--history` / `--history-legacy` 查询失败 |
| `INTERNAL_ERROR` | 11 | 未预期异常（message 带异常类型与 HRESULT） |

> 系统横幅模式下，`ok:true` 只代表「Windows 通知平台接收了这条通知」，**不代表用户一定看见了横幅**。
> 勿扰模式、全屏应用、系统通知设置都会抑制横幅，但通知仍会进入通知中心（用 `--history` 验证）。

---

## 4. 诊断模式

| 命令 | 作用 |
| --- | --- |
| `--history [--limit N] [--aumid X] [--app-name Y] [--icon PATH]` | 调 `AppNotificationManager.GetAllAsync()`，把通知中心里属于本 AUMID 的通知以单行 JSON 打出（证据/自检） |
| `--history-legacy [...]` | 用 `ToastNotificationManager.History.GetHistory(aumid)` 查同一批通知（交叉验证） |
| `--selftest` | 不弹通知，输出环境自检 JSON：CLR/OS、bootstrap 结果、`IsSupported()`、通知开关、AUMID 注册内容、历史条数 |
| `--help` | 用法说明（写 stderr） |
| `--no-fallback` | 与发送请求同时使用，禁用旧版 Toast 降级（排查问题用） |
| 环境变量 `DSH_SINK_TRACE=1` | 把分段耗时打到 stderr：`aumid-set / bootstrap / manager / register / show` |

`--selftest` 实际输出（`native/evidence/selftest.json`，这里已格式化）：

```json
{
  "ok": true,
  "selftest": {
    "osVersion": "Microsoft Windows NT 10.0.26300.0",
    "osArchitecture": "X64",
    "clrVersion": "10.0.12",
    "processAumid": "DeepSeek.DSH.SystemNotification",
    "iconExists": true,
    "aumidRegistration": {
      "keyExists": true,
      "displayName": "DeepSeek Harness",
      "iconUri": "...\\native\\bin\\Release\\assets\\dsh-notification.png"
    },
    "windowsAppSdk": {
      "bootstrapOk": true,
      "bootstrapHResult": "0x00000000",
      "isSupported": true,
      "notificationSetting": "Enabled",
      "historyCount": 15
    }
  }
}
```

---

## 5. 技术路线（本机实测）

| 项 | 取值 | 说明 |
| --- | --- | --- |
| TargetFramework | `net10.0-windows10.0.19041.0` | 本机只装 .NET SDK 10.0.401，用 net10 TFM 省掉下载 net8 目标包；`TargetPlatformMinVersion` = `10.0.17763.0` |
| RuntimeIdentifier | `win-x64` | 只验证 x64 |
| NuGet | `Microsoft.WindowsAppSDK.Runtime` `1.8.250907003` + `Microsoft.WindowsAppSDK.Foundation` `1.8.250906002` | 不引用 `Microsoft.WindowsAppSDK` 元包：元包会带进 WinUI/WebView2/Widgets/AI，产物 36.3 MB → 换成这两个包后 27.3 MB |
| 部署方式 | framework-dependent（不 self-contained、不单文件） | 依赖机器上已装的 Windows App Runtime 1.8；产物 31 个文件 / 27.3 MB，最大的是 `Microsoft.Windows.SDK.NET.dll`（24.3 MB，CsWinRT 的 Windows SDK 投影） |
| `WindowsPackageType` | `None` | 未打包（unpackaged）：不打包 MSIX、不需要管理员权限 |
| 构建 | `pwsh -File native/build.ps1 -Clean` | 冷构建（清 bin/obj + restore + build）实测 **3.1–3.5 s**（NuGet 包已缓存；全新机器首次 restore 需联网，实测 ~25 s） |
| 单次发送 | 实测 **440–560 ms**（`elapsedMs` 与墙钟一致） | 分解见下表；3 s 预算有 5 倍余量 |

分段耗时（`DSH_SINK_TRACE=1`，本机典型值；`--help` 基线启动约 65–83 ms）：

| 阶段 | 耗时 |
| --- | --- |
| 进程启动 → Main | ~65 ms（.NET 10 控制台 apphost） |
| `SetCurrentProcessExplicitAppUserModelID` | < 1 ms |
| `Bootstrap.TryInitialize`（MddBootstrapInitialize） | ~6 ms |
| `AppNotificationManager.Default` 首次访问 | ~37 ms |
| `Register(displayName, iconUri)` | ~150–180 ms（跨进程 RPC，最贵的一段） |
| `Show()` | ~140–150 ms |
| 写 JSON + 进程退出/析构 | ~100–130 ms |

> 想压到 100 ms 级只能长驻进程（进程内 Register 一次、循环 Show）。当前设计是「一次调用一个进程」，
> 见第 10 节。

---

## 6. Windows App Runtime bootstrap（必须做，且不能让它弹窗）

引用 `Microsoft.WindowsAppSDK` 的 **未打包** 应用必须在进程里先调
`MddBootstrapInitialize`（托管封装 `Microsoft.Windows.ApplicationModel.DynamicDependency.Bootstrap`）
把 Windows App Runtime 框架包动态挂进进程，否则 `AppNotificationManager` 这类 WinRT 激活会失败。

NuGet 包默认会给项目塞一个 C# module initializer（`include/MddBootstrapAutoInitializer.cs`）自动做这件事，
但它默认使用 `InitializeOptions.OnNoMatch_ShowUI`：**运行时缺失时弹一个模态错误对话框**，然后
`Environment.Exit(hr)` 退出。对无窗口、由 Node 拉起、正等着读 stdout 的 CLI 助手来说这是灾难
（父进程会一直等那行 JSON）。

所以 `NativeNotificationSink.csproj` 里显式关掉所有自动初始化：

```xml
<WindowsAppSdkAutoInitialize>false</WindowsAppSdkAutoInitialize>
<WindowsAppSdkBootstrapInitialize>false</WindowsAppSdkBootstrapInitialize>
<WindowsAppSdkDeploymentManagerInitialize>false</WindowsAppSdkDeploymentManagerInitialize>
<WindowsAppSdkUndockedRegFreeWinRTInitialize>false</WindowsAppSdkUndockedRegFreeWinRTInitialize>
<WindowsAppSdkCompatibilityInitialize>false</WindowsAppSdkCompatibilityInitialize>
```

改成在 `WinAppRuntimeBootstrap.Ensure()` 里自己调：

```csharp
Bootstrap.TryInitialize(
    majorMinorVersion: 0x00010008,                        // 1.8
    versionTag: string.Empty,                             // stable
    minVersion: new PackageVersion(8000, 616, 304, 0),     // = NuGet 包对应的 Runtime 版本
    options: Bootstrap.InitializeOptions.None,            // 关键：绝不弹 UI
    out var hr);
```

失败时返回 `{"ok":false,"code":"BOOTSTRAP_FAILED",...}`（附 hr 与所需版本），不会卡住调用方。

实测结论（本机）：直接可用。已安装框架包是 `Microsoft.WindowsAppRuntime.1.8` **8000.994.2142.0**
（比 NuGet 包要求的 8000.616.304.0 新），`Main` 包 `MicrosoftCorporationII.WinAppRuntime.Main.1.8`
存在；机器上 **没有** `Microsoft.WinAppRuntime.DDLM.8000.*` 包，bootstrap 依然成功
（`bootstrapHResult=0x00000000`、通知可发），说明 1.8 这条线上 DDLM 不再需要单独安装。

> 维护提醒：升级 NuGet 包时要同步改 `WinAppRuntimeBootstrap.cs` 里的
> `RequiredMajorMinor` 与 `RequiredRuntime{Major,Minor,Build}` 常量（值来自包内
> `include/WindowsAppSDK-VersionInfo.cs`），改完跑 `--selftest` 确认 `bootstrapOk`。

---

## 7. AUMID 注册（未打包应用显示自己的名字和图标）

未打包应用没有 package identity，Windows 默认把通知归属到一个由 exe 路径派生的 AUMID 上，
通知里显示的名字会变成 `DshNotificationSink` 之类的默认值。要显示成我们自己的应用，必须做两件事：

### 7.1 HKCU 注册表键（普通用户权限，不写系统级注册表）

```text
HKEY_CURRENT_USER\Software\Classes\AppUserModelId\DeepSeek.DSH.SystemNotification
    DisplayName  REG_SZ  DeepSeek Harness
    IconUri      REG_SZ  D:\...\native\bin\Release\assets\dsh-notification.png
```

- 由 `AumidRegistrar.Register()` 在每次发送前写入（值相同则不重复写，幂等）；
- `DisplayName` 取自请求的 `appName`（默认 `DeepSeek Harness`），`IconUri` 取自 `appIconPath`
  （缺失时用内置 `assets/dsh-notification.png`，构建时复制到输出目录）；
- 只需要 **HKCU**，不需要管理员、不装 MSIX、不改 HKLM。验证：

```powershell
reg query "HKCU\Software\Classes\AppUserModelId\DeepSeek.DSH.SystemNotification"
```

### 7.2 进程 AUMID + Register

```csharp
SetCurrentProcessExplicitAppUserModelID("DeepSeek.DSH.SystemNotification");   // shell32，必须先做
...
AppNotificationManager.Default.Register("DeepSeek Harness", new Uri(iconPath)); // WinAppSDK 1.8 新重载
```

**踩过的坑（实测）**：AUMID 必须在**第一次访问 `AppNotificationManager.Default` 之前**设置。
先取 `Default` 再 `SetCurrentProcessExplicitAppUserModelID` 时，运行时会把它固化成由 exe 路径派生的
默认 AUMID（注册表里能看到形如 `c:....dshnotificationsink.exe` 的派生键），结果是：

- 通知确实发出去了，但归属到那个派生 AUMID；
- `GetAllAsync()`（History）查本 AUMID 得到 0 条，证据链断掉；
- `DisplayName` / `IconUri` 注册完全不生效。

顺序修正后 `--history` 立刻能查到，通知平台数据库里的 handler 也变成
`DeepSeek.DSH.SystemNotification`（`handlerType=app:desktop`）。现在这个顺序写死在
`AppSdkNotifier.Show()` 开头。

---

## 8. 什么时候降级到旧版 UWP ToastNotificationManager

主路径是 Windows App SDK。**只有**下面这些情况会降级（成功时 `via` 为 `"legacy"`），
因为这时 WinAppSDK 已经无法发通知：

1. `WinAppRuntimeBootstrap.Ensure()` 失败（`BOOTSTRAP_FAILED`，运行时装不上 / 版本过低）；
2. `AppNotificationManager.IsSupported() == false`（`WINAPPSDK_NOT_SUPPORTED`）；
3. `Register()` / `Show()` 抛异常（`REGISTER_FAILED` / `SHOW_FAILED`，例如 payload 被判定非法）；
4. 通知被系统关到 WinAppSDK 无法发送（`NOTIFICATIONS_DISABLED`）。

降级实现：`LegacyToaster` 用同一份 toast XML，
`ToastNotificationManager.CreateToastNotifier(aumid).Show(new ToastNotification(xml))`。
它同样依赖 7.1 的 HKCU AUMID 注册，所以应用名/图标仍然是我们自己的。

降级后的**行为差异**（调用方需要知道）：

| 项 | WinAppSDK 主路径 | 旧版降级路径 |
| --- | --- | --- |
| `notificationId` | 平台回传的真实 id（如 8841） | **固定 `0`**（旧 API 不暴露数字 id） |
| 应用名/图标 | `Register(displayName, iconUri)` + HKCU 双保险 | 仅靠 HKCU AUMID 键 |
| `--history`（GetAllAsync） | 能看到 | **看不到**（只有 `--history-legacy` 能看到） |
| `Priority`（urgency=high） | 生效 | 不生效（只保留 duration/audio 属性） |
| 其它（title/body/tag/group/scenario/actions/attribution） | 生效 | 同样写进 XML，是否被旧 API 完全接受取决于系统版本 |

排查时可用 `--no-fallback` 强制只看主路径，避免降级把真实错误掩盖掉。

---

## 9. 实测证据

> 下面的条数（15）是最后一次抓取证据时的快照；每多跑一次实测发送，`--history` 的条数就会 +1，
> 以仓库里 `native/evidence/` 下的文件为准。
>
> 实测机器：Windows 11 家庭中文版 10.0.26300（x64），.NET SDK 10.0.401，
> 已装 Windows App Runtime 1.7 / 1.8 / 2.x，`Microsoft.WindowsAppRuntime.1.8` = 8000.994.2142.0。

证据文件（可提交，均为文本）：`native/evidence/`

| 文件 | 关键内容 |
| --- | --- |
| `native/evidence/selftest.json` | `bootstrapOk=true`、`bootstrapHResult=0x00000000`、`isSupported=true`、`notificationSetting=Enabled`、`historyCount=15`、AUMID 注册内容含 `DisplayName` / `IconUri` |
| `native/evidence/history-winappsdk.json` | `AppNotificationManager.GetAllAsync()` 返回 15 条本 AUMID 通知，含 `id` / `tag` / `group` 与完整 payload（title/body/attribution/actions 都对得上） |
| `native/evidence/history-legacy.json` | `ToastNotificationManager.History.GetHistory(aumid)` 里同样是这批通知（交叉验证） |
| `native/evidence/notification-db.json` | Windows 通知平台数据库 `wpndatabase.db` 原始记录：handler `DeepSeek.DSH.SystemNotification / app:desktop`，每条通知的到达时间与 payload，以及该应用开关 `s:banner=1, s:toast=1` |
| `native/evidence/capture-summary.json` | `capture-evidence.ps1` 的抓取记录：逐帧时间线、是否检测到横幅窗口（本机为 `false`，即横幅被抑制）、截图落盘位置（`%TEMP%`，不进仓库） |

> 证据 JSON 里的本机绝对路径已用 `native/scripts/sanitize-evidence.ps1` 归一化成 `<repo>` / `%USERPROFILE%` / `%TEMP%`，
> 避免个人信息进仓库；重新生成证据后要再跑一次这个脚本。

关键命令与实际输出（原文摘录）：

```text
PS> native\bin\Release\DshNotificationSink.exe native\samples\basic.json
{"ok":true,"aumid":"DeepSeek.DSH.SystemNotification","notificationId":8841,"elapsedMs":533,"via":"winappsdk"}

PS> native\bin\Release\DshNotificationSink.exe --history --limit 20
{"ok":true,"source":"AppNotificationManager.GetAllAsync","aumid":"DeepSeek.DSH.SystemNotification",
 "appName":"DeepSeek Harness","count":15,"elapsedMs":65,"notifications":[
   {"id":8841,"tag":"dsh-smoke","group":"dsh","expiration":"...",
    "payload":"<toast launch=\"dsh://notification/dsh-native-sink-smoke\"><visual><binding template=\"ToastGeneric\">
      <text>DSH 系统弹窗 · 实测通知</text><text>这条通知由 Windows App SDK 的 AppNotificationManager 发出...</text>
      <text placement=\"attribution\">DeepSeek Harness · 原生发送端</text></binding></visual></toast>"}]}

PS> native\bin\Release\DshNotificationSink.exe --history-legacy --limit 20
{"ok":true,"source":"ToastNotificationManager.History.GetHistory","count":15,...}

PS> node native\samples\invoke-from-node.cjs
[stdin]    ok=true id=8842 via=winappsdk aumid=DeepSeek.DSH.SystemNotification elapsedMs=464
[file-arg] ok=true id=8843 via=winappsdk aumid=DeepSeek.DSH.SystemNotification elapsedMs=442

PS> python native\scripts\export-notification-db.py --out native\evidence\notification-db.json
handler=DeepSeek.DSH.SystemNotification/app:desktop  s:banner=1  s:toast=1  notificationCount=15
```

### 关于「屏幕上没看到横幅」

测试时段屏幕上**没有渲染出横幅**：当时前台是全屏游戏 / 全屏应用，Windows 的勿扰（Do Not Disturb）
与「全屏 / 游戏时静音通知」规则会抑制横幅，只把通知投递进通知中心。用三种方式确认通知确实被
平台接收（而不是发送失败）：

1. `--history`（`GetAllAsync`）里能查到，payload 与请求完全一致；
2. `ToastNotificationManager.History.GetHistory(aumid)` 也能查到同一批；
3. 通知平台数据库里出现 handler 记录 + 逐条通知记录，且该应用 `s:banner=1`（未被系统关闭）。

复现「横幅截图」：关掉勿扰 / 专注助手、且前台不是全屏应用时运行

```powershell
pwsh -File native/scripts/capture-evidence.ps1
```

它会发一条通知并连续截图，把截图留在 `%TEMP%\dsh-native-sink-evidence`
（默认不进仓库，因为截图会拍到用户自己的桌面内容）；检测到 shell/Toast 窗口时会在
`capture-summary.json` 里标记 `bannerWindowDetected=true`。

---

## 10. 已知限制 / 未实现

1. **按钮点击不会回调 Node 侧（明确不支持）**。`actions` 会被渲染成 toast 按钮、参数也会写进 XML，
   但这个助手是「一次调用一个进程」：`Show()` 之后进程立刻退出，
   `AppNotificationManager.NotificationInvoked` 没有任何进程在监听，所以**点击按钮不会有任何回调到 Node**。
   要做回调必须长驻监听进程（`Register()` + 消息泵 + 把激活参数落盘供 Node 读取），当前**没有实现**。
   不需要按钮时请不要传 `actions`，避免用户误以为点了有用。
2. **单次调用 ~0.5 s 而非 100 ms 级**：`Register()` + 跨进程 RPC 是固定开销，每个进程都要重新 Register。
   要压到 100 ms 级需要长驻进程（未实现）。
3. **`tag` ≤ 16 字符、`group` ≤ 64 字符、`actions` ≤ 5 个**：Windows 硬限制。超长会截断/丢弃并 warn；
   不截断的话 `Show()` 会直接失败。
4. **横幅是否显示不可控**：勿扰、全屏应用、系统通知设置都会抑制横幅；助手只能保证「通知被平台接收」。
   `NOTIFICATIONS_DISABLED` 只覆盖 WinAppSDK 能观测到的开关状态。
5. **降级路径的 `notificationId` 恒为 `0`**，且不参与 `--history`（见第 8 节）。
6. **图标是文件路径**：AUMID 的 `IconUri` 指向构建产物里的 `assets/dsh-notification.png`；
   移动/删除该文件后通知图标会丢。Windows 会缓存图标，替换图片后可能不立刻刷新。
7. **AUMID 变更不会清理旧键**：换 `aumid` 会在 `HKCU\Software\Classes\AppUserModelId` 留下旧值，需手工删。
8. **只验证了 x64**（`RuntimeIdentifier=win-x64`），ARM64 未测。
9. **需要 .NET 10 运行时**（framework-dependent）。目标机没有 .NET 10 时要换 TFM 或做 self-contained 发布。
10. **没有做去重/合并**：同 `tag` 连续发送会各自成为通知中心里的独立条目（WinAppSDK 不自动替换）。
11. **没有实现「点击通知打开 DSH 会话」**：`launchArgs` 只是写进 XML，点击行为取决于系统与是否注册了
    activator，当前没有注册。

---

## 11. 故障排查

| 现象 | 排查 |
| --- | --- |
| `BOOTSTRAP_FAILED`，hr=`0x80073D54` | 没装 Windows App Runtime 1.8。装 `WindowsAppRuntimeInstall-x64.exe`（普通用户可装，无需管理员）后 `--selftest` |
| `BOOTSTRAP_FAILED`，hr=`0x80073CF3` | 框架包解析失败：重启机器或重装 Windows App Runtime |
| `REGISTER_FAILED` 且提到 HKCU | 组策略/权限锁了 `HKCU\Software\Classes\AppUserModelId`；用 `reg query` 复现 |
| `NOTIFICATIONS_DISABLED` | 设置 → 系统 → 通知：允许本应用、关掉勿扰 |
| `ok:true` 但用户说没看到 | 先 `--history` 看是否进通知中心，再看勿扰/全屏，必要时 `--selftest` 看 `notificationSetting` |
| 通知里显示的名字不是我们的 | 检查 7.1 的键是否存在且 `DisplayName` 正确；确认 AUMID 在访问 `AppNotificationManager.Default` 之前设置（7.2） |
| stdout 解析失败 | stdout 只应有 1 行 JSON；调用方不要用 `2>&1` 混读 stderr |
| 构建报缺少 `Microsoft.WindowsAppSDK.Runtime` | 不要只引用 `...Foundation`，必须带 `...Runtime`（csproj 已写好） |

---

## 12. 目录与维护

```text
native/
├── NativeNotificationSink.csproj   项目文件（TFM / 包 / 关闭自动初始化 / 扁平输出到 bin/<Configuration>）
├── Program.cs                      CLI：模式分派、请求读取、主路径→降级、结果输出
├── NotificationRequest.cs          请求 DTO + 校验/归一化（tag/group 截断、scenario/urgency 解析）
├── ToastXml.cs                     生成 toast XML（launch/scenario/attribution/actions/audio）
├── AppSdkNotifier.cs               主路径：AppNotificationManager
├── LegacyToaster.cs                降级路径：ToastNotificationManager
├── AumidRegistrar.cs               HKCU AUMID 注册 + 进程 AUMID
├── WinAppRuntimeBootstrap.cs       MddBootstrapInitialize（None 选项，绝不弹 UI）
├── NotificationHistory.cs          --history / --history-legacy
├── JsonOut.cs / SinkException.cs   单行 JSON 输出、错误码与退出码
├── Diag.cs                         DSH_SINK_TRACE 分段计时
├── assets/dsh-notification.png     默认通知图标（构建时复制到输出目录）
├── samples/                        请求样例 + Node 调用样例
├── scripts/capture-evidence.ps1    横幅截图 + History 证据抓取
├── scripts/sanitize-evidence.ps1   证据 JSON 的本机路径归一化（提交前跑）
├── scripts/export-notification-db.py  导出 wpndatabase.db 里本 AUMID 的记录
├── evidence/                       已提交的文本证据（见该目录 README）
└── build.ps1                       冷构建脚本（UTF-8 with BOM，PS 5.1 / pwsh 7 都可跑）
```

- `bin/`、`obj/` 已在仓库 `.gitignore` 里（`**/bin/`、`**/obj/`），构建产物不入库。
- `build.ps1` 存盘为 **UTF-8 with BOM**：Windows PowerShell 5.1 会按系统 ANSI 代码页解码无 BOM 的
  UTF-8，中文注释会破坏大括号结构导致解析失败。
- 升级 Windows App SDK 时：改 `csproj` 里的两个包版本 → 同步 `WinAppRuntimeBootstrap.cs` 的版本常量 →
  `pwsh -File native/build.ps1 -Clean -Check` → 跑 `native/samples/basic.json` 与 `--history` 确认链路。
