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
4. **原生助手尚不存在时的行为**：`sink.autoBuild` 优先跑 `native/build.ps1`，脚本缺失时退到 `dotnet build native/*.csproj -c Release`；两条都不可用则 `HELPER_MISSING` 并降级到 `log`。

### 验证

- `node --test "test/*.test.mjs"`：68 条用例全通过（含真 cordis Context 的挂载/收发/卸载冒烟）；
- 插件契约用例用 Proxy 卡死 `ctx` 访问面：碰 `ctx.tool` / `ctx.systemPrompt` 即失败；
- 端到端：`lib/sinks.js` 的 windows 发送端调用原生助手，返回 `{"ok":true,"via":"winappsdk"}`，并用 `--history` 在 Windows 通知中心确认该条通知已入列。

### 遗留与风险

- 通知按钮（允许/拒绝）未接回 DSH 会话；原生端支持 `actions`，插件暂不发；
- 非 Windows 平台只有 `log` 发送端；
- 构建产物 `native/bin/` 不入库，用户首次使用需构建（或依赖 autoBuild）。
