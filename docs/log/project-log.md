# 项目日志 · 系统弹窗 (dsh-system-notify)

本文件按轮次追加，不重写。只记事实、决定与验证结果。

## 第 1 轮 · 建立插件骨架与检测链路

### 目标与范围

用户提出的约束（本项目的验收线）：

1. 用 DSH 插件规范实现，通知经 **Windows App SDK** 弹出；
2. 覆盖会话要求授权（含提权、电脑操控）、会话终止、任务结束；
3. 通知**不是 tool**，不进 function calling / tools 列表；
4. **不改 system prompt**，不让 LLM 决定是否弹窗；
5. 触发逻辑**独立于 LLM 输出**，检测点位于 agent 运行时的钩子/事件/中间件/状态机；
6. 规则配置与发送解耦，支持开关与节流。

范围：宿主插件（无客户端半边）+ 原生发送端 + 文档 + 测试。

### 实际改动

宿主侧（Node，零第三方依赖）：

- `index.js`：订阅 `session/event`、`session/disposed`、`agent/error`；串行发送队列；可选诊断路由；
- `lib/signals.js`：运行时事件 → 信号（会话标题/轮次记忆，四个受关注事件类型的早退表）；
- `lib/rules.js`：有序分派表，首个命中者定归属；
- `lib/throttle.js`：去重 / 最小间隔 / 每分钟上限 / 静音时段（时钟可注入）；
- `lib/engine.js`：判定顺序 enabled → child-session → idle-dispose → no-rule → rule-disabled → throttle → notify；
- `lib/format.js`：占位符渲染、单行化、截断；
- `lib/sinks.js` / `lib/native.js`：windows / log / none 发送端、降级、原生助手定位与调用；
- `lib/config.js`：手写配置校验（不用 schemastery，原因见下）。

原生侧：`native/` 下的 C# 助手，Windows App SDK `AppNotificationManager`，stdin 读 JSON、stdout 单行 JSON 回结果，失败按设计降级到旧版 `ToastNotificationManager`。

文档：`README.md`、`README.en.md`、`docs/native-sink.md`、`docs/research/`（运行时检测点调研）。

### 关键决定

- **不引入 schemastery / cordis 之外的类型依赖**：profile 用 `link:` 装本地插件，插件的真实路径不在 profile 的 `node_modules` 树里，`import '@deepseek-ai/schemastery'` 解析不到。改为手写归一化，错误以警告形式在挂载日志里念出。已装插件（用量、会话重试）同样只用 Node 内置模块，与此一致。
- **命中的规则即使 `enabled: false` 也照样"归属"**：这样"关掉电脑操控弹窗"是真的不弹，而不是悄悄降级成一条泛泛的授权弹窗。
- **授权通知延迟 `scope.approvalGraceMs`（默认 1500 ms）**：`approval/asked` 之后常常立刻 `approval/decided`（用户在界面前点了，或策略为 never 自动拒绝）。只有"仍然悬着"的授权才值得打扰。
- **空闲会话销毁不弹**：DSH 的 `session/disposed` 不区分关窗口与退出程序，全弹会在每次退出时抖一堆。
- **监听器全部 contain()**：cordis emit 遇抛即停，插件里的异常会饿死 DSH 自己的持久化与遥测。

### 遇到的问题与解决

1. **无法读取 checkout 目录**：DSH 打包在 `app.asar` 里，按目录读不到源码。做法：写脚本解析 asar 头，在头部缓冲里定位首个 `{` 后取得完整文件索引，再按包抽取需要的模块。据此确认了事件名、`turn/end` 的 reason 取值、`session/header` 字段与审批服务的事件载荷。
2. **热路径开销**：`session/event` 每秒数十上百条。`signals.js` 里加了一张 `WATCHED` 表，不在表内的事件在任何分配之前返回。
3. **测试时序**：授权延迟是定时器，早期用例按固定等待写，`settle(ms)` 一度忽略参数导致误判；已改为可传参并对边界用例拉开时序。
4. **构建脚本在 PowerShell 5.1 下解析失败**：插件最初用 `powershell.exe` 调 `native/build.ps1`，报 `function Resolve-DotNet … 缺少结束符 '}'`。原因是 5.1 按系统 ANSI 代码页解码无 BOM 的 UTF-8 脚本，中文注释把结构打乱——这条错看起来像语法错，其实是编码错。解决：`lib/native.js` 里先探测 `pwsh`（PowerShell 7）再退回 5.1，并把这一条写进 README 排障；同时请原生侧给脚本补 UTF-8 BOM。冷构建复测：miss → build.ps1(pwsh) → 找到 exe → 真实弹出通知（`via=winappsdk`），全程 4.3 s（NuGet 缓存已热）。
5. **原生助手尚不存在时的行为**：`sink.autoBuild` 优先跑 `native/build.ps1`，脚本缺失时退到 `dotnet build native/*.csproj -c Release`；两条都不可用则 `HELPER_MISSING` 并降级到 `log`。

### 验证

- `node --test "test/*.test.mjs"`：68 条用例全通过（含真 cordis Context 的挂载/收发/卸载冒烟）；
- 插件契约用例用 Proxy 卡死 `ctx` 访问面：碰 `ctx.tool` / `ctx.systemPrompt` 即失败；
- 端到端：`lib/sinks.js` 的 windows 发送端调用原生助手，返回 `{"ok":true,"via":"winappsdk"}`，并用 `--history` 在 Windows 通知中心确认该条通知已入列。

### 遗留与风险

- 电脑操控是否走 DSH 审批链路尚未由运行时调研确认，因此额外提供 **`tool/call` 备用检测点**（规则 `computer-control-call`，默认关闭）：若操控类工具用的是自己的授权面板，打开这条即可，代价是与审批那条各弹一次。调研结论到位后再决定默认值；
- 通知按钮（允许/拒绝）未接回 DSH 会话；原生端支持 `actions`，插件暂不发；
- 非 Windows 平台只有 `log` 发送端；
- 构建产物 `native/bin/` 不入库，用户首次使用需构建（或依赖 autoBuild）。

## 第 2 轮 · 按运行时调研修正检测语义

### 依据

运行时检测点调研（`docs/research/runtime-hooks.md`，966 行，结论逐条带 `文件:行号`）给出五条会改变实现的结论：

1. `approval/asked` 在审批策略为 never 时**照样写入**（asked 在决策前 append，never 的拒绝发生在 `decide()` 内部），前提是 turn 已打开且确实有人调用 `ctx.approval.request`；
2. `turn/end` 活体只产生 5 种 reason（completed / max-tokens / error / aborted / blocked）；`interrupted`、`forked` 是合成收尾，**永远不经过** `session/event`，不要为它们写规则；
3. `session/disposed` **不等于**关会话标签/归档/子会话结束，只在关主窗口（≈退出程序）与插件重载时成批到达；
4. 电脑操控（OpenCU / `computer_use`）**不经过** DSH 审批，自带 `app-approvals.mjs`，源码对 `ctx.approval` 零引用——只看审批事件永远抓不到它；
5. 事件回调里**不能** `session.append`（同会话重入会抛错），不能同步阻塞（emit 在 commit 同步路径上）；抛异常只被 contain 成一条 warn。

### 改动

- 新增信号 `tool-call`（`session/event` 的 `tool/call`，载荷 `{turn,step,callId,name,arguments}`），默认只在有启用的 `tool-call` 规则时才造对象；
- `computer-control-call` 规则改为**默认开启**（这才是电脑操控的真正检测点），并引入**规则级冷却** `rules[].cooldownMs`（默认 300000），由 `Throttle.check({ intervalMs })` 覆盖全局最小间隔；
- `session-end` 拆成两条：`session-end`（`reasonKind: running`，默认开，文案"任务被中断"）与 `session-end-idle`（`reasonKind: idle`，默认关），并移除 `scope.notifyIdleSessionDispose`——"要不要打扰"只留规则表一处；
- `lib/engine.js` 去掉 `idle-dispose` 早退，判定顺序简化为 enabled → child-session → no-rule → rule-disabled → throttle → notify；
- 会话销毁信号的节流桶从全局 `session` 改为 `session:<id>`，避免多会话同时销毁时互相挤占（本来也只会弹一条）。

### 验证

- `node --test "test/*.test.mjs"`：72 条用例全通过；
- 真 cordis 上下文里连发 3 次 `computer_use` 的 `tool/call`：只产生 1 条"电脑操控开始"（冷却生效），同会话的 `bash` 调用产生 0 条；
- 端到端：真 cordis + windows sink 触发一次授权事件，Windows 通知中心里拿到 `tag=approval`、`scenario=urgent` 的那条，正文为渲染后的 "pwsh 需要授权：… · 端到端联调"。

### 遗留与风险

- 硬杀/崩溃路径没有 `turn/end`，要兜住只能做启动补偿自检（遍历会话找末尾未闭合的 turn）；
- 退出路径（`session/disposed` 成批到达，宿主预算 5 s）上的通知是尽力而为；
- 自定义 `rules` 会整体替换内置表（含新增的 `computer-control-call`），文档已注明。

## 第 3 轮 · 原生发送端收尾

### 改动

- \`native/build.ps1\`、\`capture-evidence.ps1\`、\`sanitize-evidence.ps1\` 补 UTF-8 BOM，Windows PowerShell 5.1 下也能跑（实测 5.1.26100：\`-Clean -Check\` exit 0，3.3 s；\`-Clean -Quiet\` exit 0，4.1 s）；
- NuGet 从 \`Microsoft.WindowsAppSDK\` 元包改为 \`Runtime\` + \`Foundation\`，产物 36.3 MB → 27.3 MB（31 个文件）；
- 输出 JSON 不再做 \`\uXXXX\` 转义，中文原样输出；新增 \`scripts/sanitize-evidence.ps1\`，证据 JSON 里的本机路径归一化为 \`<repo>\` / \`%USERPROFILE%\` / \`%TEMP%\`；
- \`capture-evidence.ps1\` 修掉"把任何 CoreWindow 当通知横幅"的误报，改为按 Toast 类名 + ShellExperienceHost/ShellHost/explorer 进程判定；
- \`docs/native-sink.md\`（12 节）落地：输入/输出协议、10 个错误码 ↔ 退出码、bootstrap 决策、AUMID 注册、降级触发条件、实测证据索引、11 条已知限制、排障表。

### 验证

- 三条输入路径均通（argv 文件 / argv 内联 JSON / stdin），\`via=winappsdk\`；缺 title 返回 \`INVALID_INPUT\` exit=2；
- \`--history\` 与 \`--history-legacy\` 各 15 条同一批通知，\`notification-db.json\` 里 \`s:banner=1\` \`s:toast=1\`；
- 精简后重新构建的助手再跑一次插件侧 e2e：\`{"ok":true,"via":"winappsdk"}\`，\`--history\` 里 \`tag=e2e group=dsh\`，说明 Node 侧契约没有被改动打破。

### 遗留与风险（原生侧）

- 按钮点击不回调 Node（one-shot 进程，\`NotificationInvoked\` 无人监听）；插件因此不发 \`actions\`；
- 单次发送约 0.5 s（\`Register()\` + 跨进程 RPC），要 100 ms 级需长驻进程，未实现；
- 只验证 x64；framework-dependent，需要 .NET 10 运行时；
- 横幅截图未取得：测试时段前台是全屏应用，系统把横幅压掉、只投递到通知中心（三条证据确认通知已被平台接收，文档第 9 节如实记录，未粉饰）。

## 第 4 轮 · 装进本机 profile

用户确认后，把插件注册到本机 desktop profile：

- \`dependencies\` 增加 \`"@local/dsh-system-notify": "link:<本仓库>"\`（与该 profile 里其他 \`@local/*\` 同一形式）；
- \`dsh.profile.bundles\` 末尾追加 \`@local/dsh-system-notify\`（排在最后加载，只注入可选的 \`connection\`，不抢别人的服务）；
- 在 profile 的 \`node_modules/@local/\` 下建立指向本仓库的目录联接（Junction），与其余五个 \`@local/*\` 一致，不必联网重装依赖；
- 改动前把 profile 的 \`package.json\` 与 \`pnpm-lock.yaml\` 备份到仓库外的临时备份目录。

验证（在 profile 目录里跑 Node，按 DSH 的模块解析走）：

- \`createRequire(...).resolve('@local/dsh-system-notify/package.json')\` 解析到本仓库真实路径，说明目录联接生效、\`ROOT\` 也落在真实路径上（原生助手路径因此正确）；
- 动态 \`import('@local/dsh-system-notify')\` 成功，导出 \`apply\` / \`name\`，顶层不依赖 \`@deepseek-ai/cordis\`（peer 依赖由宿主运行时提供），所以加载期不会因为解析不到 cordis 而失败。

注意：手写的依赖项没有进 \`pnpm-lock.yaml\`。这不影响启动（bundle 列表与目录联接已经把包接上），但若之后在 profile 里跑带 \`--frozen-lockfile\` 的安装，需要先跑一次普通 \`pnpm install\` 让锁文件对齐。

## 第 5 轮 · 公开发布

- 仓库：<https://github.com/linanbuan/dsh-system-notify>（public，默认分支 \`main\`，8 个提交）
- 推送：插件源码（\`index.js\`、\`lib/\`）、\`cordis.patch.yml\`、原生发送端源码与脚本、\`test/\`、文档（中英 README、原生协议、运行时调研、本日志）、脱敏后的原生端证据 JSON。
- 不推送：\`.local/\`（asar 提取物、cordis 校验目录、profile 备份）、\`native/bin\` 与 \`native/obj\`（构建产物）、以及本机的 AI 工作指南。最后这个此前是被跟踪的，本轮用 \`git filter-branch\` 从**全部历史**里移除，并把文件名写进 \`.gitignore\`，本地文件原样保留。
- 公开前清理：测试夹具里的本机演示路径换成中性路径；原生文档里一处由 exe 路径派生的 AUMID 片段改成占位形态；英文 README 补齐已知限制并把用例数从 68 改成 72；\`package.json\` 补 \`repository\` / \`homepage\` / \`bugs\`。
- 验证：\`git log --all -- AGENTS\` 为空；远端 tree 共 56 个 blob，无 \`.local\` / \`bin\` / \`obj\` / \`.env\` / \`.bak\`；仓库页返回 200、README 正常渲染、License 被识别为 MIT；所有 markdown 相对链接都能解析。

## 2026-12-24 · 1.1.0 适配 DSH 0.4.0-alpha.1

插件通过 Cordis 的全局事件订阅监听会话事件、会话关闭和智能体错误。通知规则仍负责过滤子会话和重复消息，卸载会释放监听器。

72 项测试通过，包含实际 Cordis 加载、事件及卸载。已验证诊断路由，未向桌面发送测试通知。

## 2026-12-26 · 1.2.0 置顶提醒与发送恢复

排查间歇漏弹和窗口被遮挡。旧版在原生助手失败后会持续改用日志，日志成功也会算作弹窗成功。同一会话不同授权或轮次会共用间隔限制，系统横幅的优先级也无法指定窗口层级。

现在单次故障只兜底该条，下一条重试。分开记录实际置顶、提交系统、写入日志和失败，按请求及轮次去重。紧急消息在队列中优先，授权已处理或轮次结束时撤销待发卡片。原生助手默认以不激活窗口的方式叠放最多三张卡片，同时尝试静默写入通知中心。可设置 sink.topmost 为 false 使用系统横幅。

Release 构建通过，宿主自带 Cordis 下 79 项测试全部通过。隔离的 DSH 0.4 宿主验证了真实发送、自动关闭及位置回收。本机两张测试卡片的窗口样式、坐标和焦点检查通过。正常重启后，在插件页核对版本和两级启用开关。仅移除本轮生成的测试通知。未覆盖独占全屏、系统安全桌面及其他持续置顶窗口相互遮挡的情况。

## 2026-12-27 · 置顶提醒改为白底黑字

原卡片固定高度，短消息底部留白较多。现在使用白色背景和黑色标题、正文，应用名放到标题旁，普通和紧急通知分别使用铃铛与感叹号。正文一至两行，按显示器缩放测量高度，统一槽位间距以避免混排重叠。保留置顶、点击关闭、焦点与历史记录行为。

Release 构建和 79 项测试通过。在 Windows 150% 缩放下，用独立进程检查短消息、两行授权消息及超长文本省略，窗口显示前后前台句柄未变。未测试其他缩放比例。
