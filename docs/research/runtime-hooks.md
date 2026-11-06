# DSH 运行时检测点调研（agent 层）

> 供 `index.js`（宿主半插件）实现使用。本文件只写**源码里真实存在**的东西，每条结论给出
> `文件:行号`。读不到证据的地方标 **未确认** 并说明还缺什么。
>
> 调研对象：装机版 DSH（`app.asar` 内的 `/dsh/` 树）。除 Electron 主进程外，所有 `@deepseek-ai/*`
> 包都已抽取到 `.local/dsh-src/`，可直接用编辑器打开核对行号；`app.asar` 专有文件抽到
> `.local/asar/` 并在下面注明。

---

## 0. 结论速览（先看这七条）

1. **会话事件总线是 `ctx.on('session/event', (session, event) => …)`**，回调两个参数，事件对象是
   深冻结的 `{ type, seq, time, data, surfaceOp?, sourceEventSeqs? }`。它不是 waterfall，**只读观察
   不可能改变任何决策**（监听器异常被逐条 contain）。
2. **授权请求**有专门的会话事件 `approval/asked` / `approval/decided`，字段
   `{ id, toolName, callId?, reason? }` 与 `{ id, outcome }`；`outcome` 只有四个取值。
   沙箱提权（`sandbox_permissions`）**走同一条路径**，只是 `reason` 文本以 `escalate sandbox to ` 开头。
3. **电脑操控（OpenCU）不经过 DSH 审批**：`computer_use` 是普通 `ctx.tools.register()` 工具，
   它的「应用访问授权」是 OpenCU 自己的 `app-approvals`（内存表 + JSON 文件 + 自己的 HTTP 路由），
   源码里对 `ctx.approval` / `userQuestions` **零引用**。想为它弹窗，挂 **`tool/call` 会话事件
   且 `data.name === 'computer_use'`**（或 `tools/pre-execute` 的 `exec.name`）。
4. **任务结束**：`turn/end` 的 `data.reason.kind` 是封闭七值集合
   （completed / aborted / blocked / error / max-tokens / interrupted / forked），成功/失败/被打断
   都能判；**一次「提问」可能连续开多个 turn**，所以要按会话去抖。
5. **会话终止**：`session/disposed` 只在 SessionStore 的 detach 时发；**归档会话不会发**，
   关标签页也不会发；桌面版里它基本上等同于「宿主退出 / 插件重载」。进程退出时插件**能**收到
   事件，但预算只有 **≤5 s**（宿主自设上限），桌面主进程最多再等 **10 s** 就 SIGTERM→SIGKILL。
6. **子 agent 的 `turn/end` 不会冒泡到父会话**（各写各的日志），但**根上下文上的监听器两条
   都收得到**——用 `session.header.origin === 'subagent'` / `parentSession` / `delegationDepth` 过滤。
7. **`ask_user_question` 没有自己的会话事件**。可观察点是 `tool/call`（`data.name === 'ask_user_question'`）
   与 `tool/result` 的 `{ pending: true }`，或者 `user-questions/request` waterfall。

---

## 0.5 对照 Lead 的五问（速答，细节见对应章节）

### (1) 四处检测点在当前打包版本里的可达性 + `approval/asked` 在 `never` 策略下是否照样写入

**会照样写入。** 因为 `asked` 在决策**之前** append，`never` 的拒绝发生在决策函数**内部**：

| 检测点 | 是否可达 | 证据 |
| --- | --- | --- |
| `approval/asked` / `approval/decided` | 可达，但有前提 | 写入点 `.local/dsh-src/@deepseek-ai/dsh-user-approval/lib/index.js:157-163`（asked）、`:164-167`（decided） |
| `turn/start` / `turn/end` | 可达，活体必成对 | `.local/dsh-src/@deepseek-ai/dsh-agent-loop/lib/index.js:731`（start）、`:817-826`（end，finally 里） |
| `session/disposed` | 可达（总线级事件，非 session/event） | `.local/dsh-src/@deepseek-ai/dsh-session/lib/index.js:1901-1908`、`:1944-1956` |
| `agent/error` | 可达（bus emit，载荷注入 `agent`） | `.local/dsh-src/@deepseek-ai/dsh-agent-loop/lib/index.js:641-650` |

`never` 策略下的确切顺序（同一个 `request()` 调用内）：

```js
// dsh-user-approval/lib/index.js:153-169
session.append("approval/asked", { id, toolName, … });   // ① 先写审计对的上半条
const outcome = await this.decide(req, session);          // ② never 在这里返回 'rejected'（:191-192）
session.append("approval/decided", { id, outcome });      // ③ 再写下半条
```

所以：**`never` 下 asked + decided{outcome:'rejected'} 都会出现在会话流里**，只是
`approval/request` waterfall **完全不派发**（`:191-192` 提前 return，应答者不会被问）。

但给出两条**必须知道的例外**（否则会误以为"总会收到 asked"）：

1. **没有打开的 turn 时不会写**：`request()` 第一行就检查 `approvalStateOf(session).turnOpen`，
   不成立直接抛错、什么都不 append（`:155`）。
2. **没有人调用 `approval.request` 时不会写**。生产调用方只有两处：
   - `tools/pre-execute` 的某监听器返回 `{ kind: 'ask' }` → `serviceAsk()`
     （`.local/dsh-src/@deepseek-ai/dsh-tools/lib/pipeline.js:386-390`、`:608-660`）；
   - 沙箱提权 `approveEscalation()`（`.local/dsh-src/@deepseek-ai/dsh-sandbox/lib/index.js:143-150`），
     来自 bash/pwsh/fs/ptc/plugin-manager 的 `sandbox_permissions`。
   默认预设下普通工具调用两者都不触发 → **不会产生 approval/asked**（这也是 §3 里
   `computer_use` 收不到 asked 的原因）。

### (2) `turn/end` 的 reason 全集、loaded 语义，以及「不写 turn/end 就退出」的路径

全集七值见 §4.2；**活体只会产生五个**：`completed` / `max-tokens` / `error` / `aborted` / `blocked`。
`interrupted` 与 `forked` 是**合成 closer**，而且**不会经过 `session/event`**：

- 崩溃恢复：resume 时 `const closers = interruptedTurnClosers(persisted); await handle.append(closers);`
  写的是**持久化写句柄**，再把 closers 塞进 seed
  （`.local/dsh-src/@deepseek-ai/dsh-agent-loop/lib/index.js:1739-1746`；closer 生成在
  `.local/dsh-src/@deepseek-ai/dsh-session/lib/types/repair.js:76`）；
- 而 **seed 事件不发 `session/event`**（`.local/dsh-src/@deepseek-ai/dsh-session/lib/index.js:1351-1352`）。

⇒ 监听器**永远看不到** `interrupted` / `forked` 这两种 turn/end（除非你自己去读持久化日志）。

**「不写 turn/end 就退出」确实存在**，两条：

1. 进程被硬杀 / 崩溃 / 断电：`finally` 根本没机会跑（`turn()` 的 finally 在
   `.local/dsh-src/@deepseek-ai/dsh-agent-loop/lib/index.js:817-826`）。
2. 优雅关停但事件只留在内存：`dsh-agent-loop` 自己记录了
   "Root shutdown persistence — shutting down the root context with an active Agent can leave its final
   `turn/end` in memory but absent from the persisted log"
   （`.local/dsh-src/@deepseek-ai/dsh-agent-loop/README.md:216`）。

**替代检测点**（按可用性排序）：

- 优雅退出：`session/disposed`（§5.3，有 ≤5 s 预算）+ `agent/disposed`
  （`.local/dsh-src/@deepseek-ai/dsh-agent/lib/index.js:678-692`）。此时能判断"退出时还有 turn 开着"
  ——插件自己维护 `turn/start`→`turn/end` 的开合表即可。
- 异常退出（连事件都没有）：只能在**下次启动**做补偿自检——遍历活会话
  `ctx.get('sessions').list()`（`.local/dsh-src/@deepseek-ai/dsh-session/lib/index.js:2006`）
  或历史会话 `ctx.get('sessionQuery').readSession(id)`
  （`.local/dsh-src/@deepseek-ai/dsh-session-query/lib/index.js:1081`），找"末尾 `turn/start`
  没有配对 `turn/end`"的会话，补一条"上次被异常中断"。**不要**指望 interrupted closer 触发回调。

### (3) 电脑操控是否走 DSH approval —— 不走；挂载点与载荷

见 §3。一句话：`ctx.approval` / `userQuestions` 在 `oh-my-dsh/vendor/opencu/src/` 里**零引用**；
应用访问授权是 `src/dsh/app-approvals.mjs` 自己的内存表 + `app-approvals.json`。

不改它代码的可观察点，按推荐顺序：

| 挂载点 | 载荷 | 备注 |
| --- | --- | --- |
| `session/event` → `tool/call` | `{ turn, step, callId, name:'computer_use', arguments(原始 JSON 串) }` | 最干净；`.local/dsh-src/@deepseek-ai/dsh-tools/lib/pipeline.js:185-195` 生产，`:104-108` 证明它在工具体之前 |
| `tools/pre-execute` waterfall | `exec = { token, callId, rootCallId, name, arguments(已解析深冻结), signal, agent?, toolSet?, parent?, schema? }` | 载荷更好用，但**必须 `return next()`**，否则调用被打挂（`:387-434`） |
| `tools/result`（emit） | `(exec, result)` | 只用于"操控结束" |
| `ctx.get('opencu').request('events', { after })` | `{ ok, revision, sessions:[…], appApprovals:[{ id, conversationId, targetId, request:{ appDisplayName, connectorName:'OpenCU', persistModes, riskLevel } }] }` | 唯一能拿到"应用访问待批准"的进程内通道；长轮询（`src/dsh/activity.mjs:82-95`，25 s 心跳）；**可用性未确认**（§9.4） |

### (4) `session/disposed` 在四种场景下是否触发

| 场景 | 触发？ | 依据 |
| --- | --- | --- |
| 关闭**会话标签/切换会话** | **否** | 无 detach 路径；会话仍在 `ctx.sessions.list()` |
| 关闭**主窗口**（Windows） | **是**（因为等价于退出程序） | `window-all-closed` → `app.quit()`：`.local/asar/lib/main.js:21278-21280`，随后走 §5.3 的优雅 dispose |
| 退出程序（托盘退出 / `before-quit`） | **是** | `.local/asar/lib/main.js:21314-21347` → Host `stop()` `:10127-10144` → 根 fiber dispose |
| 删除会话 | **没有"删除"这个操作**；**归档**不触发 | `archiveSession()` 只写归档集 + 发 `workspace/session-stop`：`.local/dsh-src/@deepseek-ai/dsh-workspace/lib/index.js:526-543`、`:623` |
| 子会话结束 | **否** | 子会话正常收尾后仍留在 store，随宿主卸载才 dispose |

**更精确的替代信号**：

- 子会话/子代理收尾 → `subagent/end`（`{ runId, provider, id, local, stopReason, lastAssistantMessage? }`，
  `.local/dsh-src/@deepseek-ai/dsh-subagent/lib/index.js:188-208`）；
- 一轮任务收尾 → `turn/end`（§4.3），或 `agent/status` 的 `running→idle`（§4.4，注意 maintenance 假 idle）；
- "会话是否还在" → `ctx.get('sessions').get(id)`；
- 归档 → `permission/preset` 之外的 `workspace/session-stop` 总线事件（`dsh-workspace` 发，
  `dsh-jobs` 收：`.local/dsh-src/@deepseek-ai/dsh-jobs/lib/index.js:32-38`）。

### (5) 事件回调里能做 / 不能做什么

| 行为 | 结论 | 证据 |
| --- | --- | --- |
| 读 `session.id/header/seq/snapshotEvents()` | 可以 | `.local/dsh-src/@deepseek-ai/dsh-session/lib/index.js:1346-1353` |
| 改 `event` / `event.data` | **不行**，`deepFreeze` | `:1536-1542` |
| **在同一会话里 `session.append(...)`** | **不行（抛错）**：`publicationEntry()` 发现 `entry.appending === true` 就抛 `session append cannot reenter while another append is being published`；`commit()` 在派发前置位、`finally` 才清 | `:1576-1582`、`:1591`、`:1599-1606` |
| 抛异常 | 被 **contain**：只 `logger.warn`，append 不受影响，其它监听器照常 | `:1231-1240` |
| 返回 rejected Promise | 同上，只 warn（不阻塞、不传播） | `:1231-1240` |
| 同步做重活 / 同步 IO | **会拖慢 append**：`emit` 是同步的，回调在 `commit()` 的同步路径里 | `:1601`；cordis `emit` `.local/dsh-src/@deepseek-ai/cordis/src/events.ts:203-206` |
| 异步 fire-and-forget | 可以；返回值没人 await，出错只 warn | `:1231-1240` |
| 在回调里再触发一次审批 / 提问 waterfall | 不建议：`approval.request()` 需要打开的 turn 且会再 append；重入风险高 | `:155`、`:1576-1582` |

实践口径：回调里**只做转译 + 入队**，网络/进程/原生通知全部放到队列消费侧；同一会话的写入
放到"下一个微任务/下一轮"再做。

---

## 1. 会话事件总线（宿主插件怎么监听）

### 1.1 事件从哪发出来

`Session.append(type, data, opts)` 造一个深冻结信封，然后 `commit()` 推日志 + 通知监听器：

```js
// .local/dsh-src/@deepseek-ai/dsh-session/lib/index.js:1524-1546
append(type, data, ...opts) {
  …
  const event = deepFreeze({ type, seq: SessionSeq(this.log.length), time: Date.now(), data: dataSnapshot, ...surfaceMetadataSnapshot });
  validateSessionEventData(event, …);
  this.commit(event, entry);      // ← 先落日志，再通知
  return event;
}
```

```js
// .local/dsh-src/@deepseek-ai/dsh-session/lib/index.js:1589-1608
commit(event, entry) {
  …
  const callbackArgs = [this, event];                       // ← 回调参数就是 (session, event)
  const callbacks = entry === void 0 ? void 0 : collectSessionCallbacks(entry.emitCtx, [entry.carrier, "session/event", ...callbackArgs]);
  this.log.push(event);
  this.eventsSnapshot = void 0;
  if (entry !== void 0 && callbacks !== void 0) invokeContainedSessionObservers(entry.emitCtx, "session/event", entry.id, callbackArgs, callbacks);
}
```

要点：

- **同步派发**（`emit` 模式）：`append()` 返回时，你的回调已经跑过一遍。
- **事件已在日志里**才通知，所以「看见了」＝「已经提交」。
- **逐监听器 contain**：抛异常只记 `logger.warn`，不会打断 append，也不会影响别的监听器
  （`.local/dsh-src/@deepseek-ai/dsh-session/lib/index.js:1231-1240`）。返回的 Promise 被 reject
  同样只记警告。
- **代价**：同步阻塞的监听器会拖慢 append。不要在回调里做同步 IO。

### 1.2 回调签名与事件对象

```js
(session, event) => void
```

- `session` 是 `Session` 实例（不是 id）：`session.id`（= `session.header.id`，
  `.local/dsh-src/@deepseek-ai/dsh-session/lib/index.js:1346-1348`）、`session.header`、
  `session.seq`（最后一条 seq）、`session.snapshotEvents()`、`session.getSnapshot()`（含 `running`）。
- `event`：

  | 字段 | 说明 |
  | --- | --- |
  | `type` | 事件名，如 `turn/end` |
  | `seq` | 该会话内的连续序号（从 0 起），**去重主键** |
  | `time` | `Date.now()` 毫秒 |
  | `data` | 载荷，深冻结 |
  | `surfaceOp` | 仅消息类事件：`'append'` 或 `{ op:'replace', startSeq, endSeq }` |
  | `sourceEventSeqs` | 仅替换/派生类事件 |
  | `ignorable` | 仅插件记录（`plugin:` 命名空间）为 `true` |

每个 type 的 `data` 形状以官方类型目录为准。装机版把这些声明以字符串形式打在
`typert.host.js` 里，可以直接读出完整接口，例如
`.local/dsh-src/@deepseek-ai/dsh-subagent/lib/typert.host.js:761`（整份 `SessionEventMap`）：

```ts
'turn/start': { turn: number; };
'turn/end':   { turn: number; reason: TurnEndReason; };
'approval/asked':   { id: ApprovalRequestId; toolName: string; callId?: ToolCallId; reason?: string; };
'approval/decided': { id: ApprovalRequestId; outcome: ApprovalOutcome; };
'tool/call':   { turn: number; step: number; callId: ToolCallId; name: string; arguments: string; };
'tool/result': { turn: number; step: number; message: ToolResultMessage; error?: { name: string; code: string; reason?: string; }; meta?: JsonValue; };
'job/registered': JobRegisteredData;
'job/settled':    JobSettledData;
```

`arguments` 是**模型原始 JSON 字符串**（未解析），`tool/result.message` 是完整
`ToolResultMessage`（`content` 块数组 + `isError`）。

### 1.3 作用域（scope）与 `{ global: true }`

会话事件的派发用了一个「scope 载体」：`entry.carrier = scopeTarget(session, scopeOf(this.ctx))`
（`.local/dsh-src/@deepseek-ai/dsh-session/lib/index.js:1871`），过滤规则在
`.local/dsh-src/@deepseek-ai/dsh-scope/lib/index.js:327-338`：

```js
const tag = scopeOf(ctx);
if (tag === undefined) return true;                    // 没有作用域标记的监听器：全收
for (let cursor = key; …) if (cursor === tag) return true;   // 打了标记的：只收同 key / 祖先
return false;
```

配合 cordis 的 `EventOptions`（`.local/dsh-src/@deepseek-ai/cordis/src/events.ts:111-116`）：

```ts
export interface EventOptions {
  prepend?: boolean   // 排到现有监听器前面
  global?: boolean    // 忽略上下文过滤，必定收到
}
```

`_resolve()` 里 `hook.global || !filter || filter.call(thisArg, hook.ctx)`
（`.local/dsh-src/@deepseek-ai/cordis/src/events.ts:168-170`）。结论：

- **宿主级插件（加载在 profile 根上下文、没有 agent 作用域标记）天然收全量事件**，`{ global: true }` 不是必需的。
- 写在 agent 组合里（例如某个 preset 内）的插件会被 scope 过滤，**必须** `{ global: true }` 才能看全。
- 建议宿主插件显式写 `{ global: true }`：语义明确，且将来被挪进作用域也不会静默失效。

### 1.4 最小可运行示例（基于真实 API）

```js
// index.js —— 宿主半插件（Node 侧）
export const name = 'dsh-system-notify'

/** 不注入任何服务也能挂监听；要读会话对象时用 ctx.get('sessions')。 */
export const inject = []

export function apply(ctx) {
  // ctx.on() 返回的 disposer 已经绑定在当前 fiber 上（卸载时自动移除），
  // 不需要再包一层 ctx.effect。
  ctx.on('session/event', (session, event) => {
    // 事件对象 deepFreeze：只读，别改。
    switch (event.type) {
      case 'approval/asked': {
        const { id, toolName, callId, reason } = event.data
        onApprovalAsked(session, { id, toolName, callId, reason, seq: event.seq })
        break
      }
      case 'turn/end': {
        const { turn, reason } = event.data
        onTurnEnd(session, { turn, reason, seq: event.seq })
        break
      }
      default:
        break
    }
  }, { global: true })

  // 会话销毁是**总线级**事件，不在 session/event 流里：
  ctx.on('session/disposed', (session) => {
    onSessionDisposed(session)
  }, { global: true })
}

function onApprovalAsked(session, info) { /* 见 §2.3 */ }
function onTurnEnd(session, info) { /* 见 §4.3 */ }
function onSessionDisposed(session) { /* 见 §5 */ }
```

真实代码里的同款写法（可对照）：

- `.local/dsh-src/@deepseek-ai/dsh-acp/lib/index.js:1077-1080`（不带 global，只在自有 scope 内）
- `.local/dsh-src/@deepseek-ai/dsh-api-session-controller/lib/index.js:1267-1288`（`session/event` + `session/created`，都带 `{ global: true }`）
- `oh-my-dsh/vendor/opencu/src/dsh/shared.mjs:78-99`（`session/event` + `session/disposed`，都带 `{ global: true }`）
- agent 作用域内的写法：`.local/dsh-src/@deepseek-ai/dsh-agent-loop/lib/index.js:318-325`
  （`ctx.on("session/event", (subject, event) => { if (subject !== session) return; … })`）

### 1.5 其它宿主 API（什么时候需要它们）

服务名都是 cordis 服务，用 `ctx.get('xxx')` 取，取不到返回 `undefined`（可选依赖，不必 inject）。

| 服务 | 名称 | 用途 | 证据 |
| --- | --- | --- | --- |
| SessionStore | `sessions` | `get(id)` 取活会话、`list()` 全部活会话 | `.local/dsh-src/@deepseek-ai/dsh-session/lib/index.js:1748,1999,2006` |
| Session 投影 | `sessionProjections` | 注册/读取纯投影（如 `userQuestions`、`approvalState`） | `.local/dsh-src/@deepseek-ai/dsh-session-projection/lib/index.js:66,84` |
| 持久化查询 | `sessionQuery` | `observeSession(id)` / `readSession(id)` 读**非内存**的历史会话 | `.local/dsh-src/@deepseek-ai/dsh-session-query/lib/index.js:1048,1064,1081` |
| Agent 注册表 | `agents` | `get(id)` / `list()` / `roots()`；判断会话是不是运行时根 | `.local/dsh-src/@deepseek-ai/dsh-agent/lib/index.js:725,743,752` |
| 审批 | `approval` | `request()`（写）、`effectivePolicy()`、`overrideOf()`（读） | `.local/dsh-src/@deepseek-ai/dsh-user-approval/lib/index.js:91-99,177-190` |
| 提问 | `userQuestions` | `ask()` / `continued()` / `answer()` | `.local/dsh-src/@deepseek-ai/dsh-user-questions/lib/index.js:492,544,676` |
| 后台任务 | `jobs` | `list(owner)` / `events.subscribe` | `.local/dsh-src/@deepseek-ai/dsh-jobs-local/lib/index.js:408-411` |
| OpenCU | `opencu` | 只有 `provide` 进来的组合才有 | `oh-my-dsh/vendor/opencu/src/dsh/shared.mjs:161-162` |

### 1.6 风险与坑

- **别做同步重活**：回调在 append 的同步路径里（§1.1）。要发通知就丢进自己的串行队列。
- **抛异常会被吞掉**，只留一条 `logger.warn`：调试期不要指望「监听器报错＝崩溃」。
- **`session/event` 不覆盖总线级事件**：`session/created` / `session/disposed` / `session/flush`
  是**独立的 cordis 事件**，参数只有一个 `session`（`.local/dsh-src/@deepseek-ai/dsh-session/lib/index.js:1921-1928`、`:1945-1951`）。
- **种子事件不发**：`seed`（回放/分支继承的历史）**不会**经 `session/event` 派发
  （`.local/dsh-src/@deepseek-ai/dsh-session/lib/index.js:1351-1352`）。想补历史只能
  `session.snapshotEvents()` 或 `sessionQuery.readSession()`。
- **`event.data` 是快照**：`append` 时 `snapshotJsonValue` 过，读到的永远不是调用方后续可变的对象。

---

## 2. 授权（提权）请求

### 2.1 会话事件：`approval/asked` 与 `approval/decided`

唯一的生产者：`ApprovalService.request()`
（`.local/dsh-src/@deepseek-ai/dsh-user-approval/lib/index.js:153-169`）：

```js
async request(req) {
  const session = req.agent.session;
  if (!this.approvalStateOf(session).turnOpen) throw new Error("approval.request() outside an open turn: …");
  const id = ApprovalRequestId(randomUUID());
  session.append("approval/asked", {
    id,
    toolName: req.toolName,
    ...req.callId !== void 0 ? { callId: req.callId } : {},
    ...req.reason !== void 0 ? { reason: req.reason } : {}
  });
  const outcome = await this.decide(req, session);
  session.append("approval/decided", { id, outcome });
  return outcome;
}
```

| 事件 | 字段 | 时机 |
| --- | --- | --- |
| `approval/asked` | `id`(uuid) / `toolName` / `callId?` / `reason?` | 决策**之前**，要求此刻有打开的 turn |
| `approval/decided` | `id` / `outcome` | 决策**之后**，与 asked 用 `id` 配对 |

`outcome` 的封闭取值集（`.local/dsh-src/@deepseek-ai/dsh-user-approval/lib/index.js:30-35`）：

```js
const OUTCOMES = ["allowed-once", "rejected", "cancelled", "unavailable"];
```

- `allowed-once` 是**唯一**的允许值（一次性）；
- `cancelled` = 请求信号被 abort；
- `unavailable` = 没有应答者 / 应答者抛错 / 返回了词表外的值（fail-closed）。

**注意**：`reason` 会被写进日志，`displayReason` **不会**
（`dsh-tools` 与 `dsh-sandbox` 都传了它，见 §2.4）。弹窗要展示给人看，优先用 `reason`。

### 2.2 触发时机与完整调用链

```
agent 决定调用工具
  └─ tools 批调度 startCall()
       ├─ settlement.start(block) → session.append('tool/call')      ← 先有 tool/call
       └─ pipeline.prepare(exec)
            ├─ waterfall('tools/pre-execute', exec, next)            ← 策略闸门，可返回 {kind:'ask'}
            └─ serviceAsk(exec, ask) → ctx.approval.request({...})   ← approval/asked + approval/decided
```

- `tool/call` 在审批**之前**落盘：`.local/dsh-src/@deepseek-ai/dsh-tools/lib/pipeline.js:104-108`（`settlement.start` 先于 `prepare`），
  事件本身在 `:185-195`。
- 闸门：`:386`；`serviceAsk`：`:608-660`；真正调审批：`:624-631`，载荷
  `{ agent, toolName: exec.name, callId: exec.callId, reason?, displayReason?, signal: exec.signal }`。

### 2.3 只读观察，且**不可能**影响决策

**首选：听会话事件。** 理由（全部有源码依据）：

1. `session/event` 是 `emit` 派发，返回值被丢弃、异常被 contain
   （`.local/dsh-src/@deepseek-ai/dsh-session/lib/index.js:1231-1240`），监听器没有语义上的否决权；
2. 事件在 `commit()` 里**日志 push 之后**才派发，你看到的就是已提交事实；
3. 官方服务自己就这么用：`ApprovalService` 的投影只 fold `approval/*`、`turn/*`
   （`.local/dsh-src/@deepseek-ai/dsh-user-approval/lib/index.js:58-74`）。

```js
ctx.on('session/event', (session, event) => {
  if (event.type !== 'approval/asked') return
  const { id, toolName, callId, reason } = event.data
  const key = 'approval:' + session.id + ':' + id      // 去重键：一次审批一个
  notifyOnce(key, { toolName, callId, reason })
}, { global: true })
```

**不要**为了「顺便知道什么时候被决定」去监听 `approval/request` waterfall —— 见 §2.4 的坑。
若确实需要「决定」这一侧，继续听 `approval/decided` 并用 `id` 配对。

### 2.4 `approval/request` waterfall 的注册方式（及为什么别用它做观察）

派发点（`.local/dsh-src/@deepseek-ai/dsh-user-approval/lib/index.js:197-203`）：

```js
const answer = Promise.resolve()
  .then(() => this.ctx.waterfall(scopeTarget(req.agent, req.agent), 'approval/request', req, () => Promise.resolve('unavailable')))
  .then(outcome => OUTCOMES.includes(outcome) ? outcome : 'unavailable', () => 'unavailable');
```

注册（真实应答者，可直接照抄形状）：

```js
// .local/dsh-src/@deepseek-ai/dsh-acp/lib/index.js:1093-1116
ctx.on("approval/request", (request, next) => {
  // request = { agent, toolName, callId?, reason?, displayReason?, signal }
  if (!mine(request.agent)) return next()          // ← 不认领：必须 next()
  return answer(request).then(({ outcome }) => outcome === 'allow' ? 'allowed-once' : 'rejected')
});
```

规则（cordis waterfall，`.local/dsh-src/@deepseek-ai/cordis/src/events.ts:246-261`）：

- 每个监听器拿到 `(req, next)`；**必须 `return next()`** 才把决策权交下去；
- 不调 `next()` ＝ 否决，返回值 `undefined` → 服务侧归一化成 `'unavailable'`（§2.1）；
- 想作纯观察者：`ctx.on('approval/request', (req, next) => next(), { prepend: true })`。
  技术上无害（返回值原样透传），但**只要这个监听器抛错，整次审批就变成 `unavailable`**
  ——服务侧把同步/异步异常都归一化为 `unavailable`（`:197-203` 的第二个参数）。
- 另外：策略为 `never` 时**根本不会派发** waterfall（`:191-192` 先返回 `rejected`），
  所以靠它观察会漏掉「自动拒绝」的那一类。

**结论：观察用途一律走 `approval/asked`。**

### 2.5 沙箱提权走同一条路径 —— 是

`sandbox_permissions` 的审批在共享函数里完成
（`.local/dsh-src/@deepseek-ai/dsh-sandbox/lib/index.js:137-158`）：

```js
const outcome = await approval.approver.request({
  agent: approval.agent,
  toolName: approval.toolName,
  callId: approval.callId,
  reason: 'escalate sandbox to ' + mode + ': ' + justification,   // ← 写进 approval/asked.reason
  displayReason: escalationDisplayReason(mode, justification),
  ...approval.signal ? { signal: approval.signal } : {}
});
```

调用方：`bash`（`.local/dsh-src/@deepseek-ai/dsh-tool-bash/lib/index.js:360-375`，`toolName:'bash'`，
在 `execute()` 里 `:658` 调）、`pwsh`、`fs`、`ptc` 执行器、plugin-manager
（`app.asar:/dsh/node_modules/@deepseek-ai/dsh-tool-pwsh/lib/index.js:337` 等）。

判定提权的稳定依据：`event.data.reason` 以 **`escalate sandbox to `** 开头，且形如
`escalate sandbox to danger-full-access: <justification>`。

### 2.6 风险与坑

- **`approval/asked` 只在 turn 打开时存在**（`:155`）。空闲会话不会有。
- **它只覆盖「DSH 核心审批」**：工具自带的授权（OpenCU 的应用访问，见 §3）不走这里。
  默认预设下，普通工具调用也不会问。唯一的例外是组合里另外挂了 `tools/pre-execute` 策略：
  `dsh-experimental-auto-review` 在权限预设为 **auto** 时会对每个工具做风险分类并可能返回
  `{ kind: 'ask' }`（`.local/dsh-src/@deepseek-ai/dsh-experimental-auto-review/lib/index.js:565-589`），
  那时 `approval/asked.toolName` 可能是任意工具名，包括 `computer_use`。
- **`id` 是 uuid，不是 callId**：同一 `callId` 可以被问多次（重试），去重用 `id`。
- **决策可能立刻到来**：`approval/asked` 之后常常紧接 `approval/decided`（策略 never、用户已在界面上点过、
  信号已 abort）。弹窗最好延迟一小段时间再发，确认它「仍然悬着」——现有实现的
  `approvalGraceMs` 就是这个作用。

---

## 3. 电脑操控请求（OpenCU / `computer_use`）

### 3.1 `computer_use` 就是一个普通工具

```js
// oh-my-dsh/vendor/opencu/src/dsh/tools.mjs:28（工具表），48（注册）
{ name: 'computer_use', description: computerDescription, inputSchema: { … }, }
ctx.effect(() => ctx.tools.register({ name, description, parameters, output, async execute(args, exec) { … } }), …)
```

`exec.agent?.session?.id` 就是会话 id（`tools.mjs:54`）。所以它**完整流经** §2.2 的工具管线：
`tool/call` → `tools/pre-execute` → `execute` → `tools/post-execute` → `tool/result`。

### 3.2 应用访问授权**不**经过 DSH 核心审批（已核实）

`oh-my-dsh/vendor/opencu/src/` 全域搜索 `ctx.approval` / `approval/request` / `userQuestions` /
`ask_user_question`：**零命中**。它自己实现了一套：

| 位置 | 内容 |
| --- | --- |
| `src/dsh/app-approvals.mjs:16` | `createAppApprovals(getDirectory, onChange)`：内存 `pending` 表 + `app-approvals.json` 持久化 |
| `src/dsh/app-approvals.mjs:56-121` | `authorize(target, sessionId, signal, readMetadata, onWaiting)`：挂起一个 `pending` 请求并等 `respond` |
| `src/dsh/app-approvals.mjs:114` | `onWaiting?.({ requestId, targetId, appDisplayName })` —— 唯一「我在等批准」的内部回调 |
| `src/dsh/app-approvals.mjs:122-128` | `snapshot()` / `pending(sessionId)` 对外形状：`{ id, conversationId, targetId, request: { appDisplayName, connectorName:'OpenCU', persistModes, riskLevel } }` |
| `src/dsh/app-approvals.mjs:129-146` | `respond({ conversationId, requestId, action, persist })` |
| `src/dsh/runtime.mjs:232` | 只有 `target.backend === 'native'` 才 `appApprovals.authorize(...)`；浏览器目标不弹 |
| `src/dsh/runtime.mjs:240-244` | 自己的 HTTP 端点 `appApprovals/read` `remove` `pending` `respond` |
| `src/dsh/shared.mjs:173-184` | 这些端点挂在 `/api/opencu`（`connection.fetch`，需要浏览器会话鉴权） |

`onWaiting` 的去向只是把 run 的阶段标成 `application-approval`（`src/dsh/computer.mjs:64-69`），
随后经 worker 的 progress 回到模型侧——**不是 DSH 事件**。

### 3.3 插件能挂的真实检测点

按「越靠近真实事件越好」排序：

**(A) 会话事件 `tool/call`，`data.name === 'computer_use'`（推荐）**

```js
ctx.on('session/event', (session, event) => {
  if (event.type !== 'tool/call') return
  if (event.data.name !== 'computer_use') return
  // data: { turn, step, callId, name, arguments }
  notifyOnce('computer:' + session.id + ':' + event.data.callId, { turn: event.data.turn })
}, { global: true })
```

- 纯观察、不可能干扰执行；
- 时点在工具体之前（`.local/dsh-src/@deepseek-ai/dsh-tools/lib/pipeline.js:104-108`），
  也就是**早于**任何应用访问授权；
- 缺点：它只说明「模型要用电脑」，不区分「这次会不会弹应用授权」。想更精确只能退到 (C)。

**(B) waterfall `tools/pre-execute`：`exec.name` 与完整 exec 对象**

```js
ctx.on('tools/pre-execute', (exec, next) => {
  if (exec.name === 'computer_use') observe(exec)   // exec: { token, callId, rootCallId, name, arguments, signal, agent?, toolSet?, parent?, schema? }
  return next()                                      // ← 绝对必须
}, { global: true })
```

- `exec.arguments` 是**已解析且深冻结**的对象（`.local/dsh-src/@deepseek-ai/dsh-tools/lib/pipeline.js:293-332`），
  比 `tool/call` 的原始字符串好用；
- **风险**：不 `return next()` 会把这次调用打进 `undefined.kind` 的异常分支从而失败
  （`:387-434`）；抛错同样让调用失败（`:428-434`）。要么严格 `try/catch` + `return next()`，
  要么干脆用 (A)。

**(C) `opencu` 服务的 `events` 长轮询：唯一能拿到「应用访问待批准」的进程内通道**

OpenCU 在根上下文 `provide('opencu', …)`（`src/dsh/shared.mjs:161-162`），服务面是
`{ request, acquire, installTools, leaseCount }`。`request('events', { after })` 返回的活动快照里带
**未决的应用授权**（`src/dsh/shared.mjs:108-111` → `src/dsh/runtime.mjs:454 pendingAppApprovals()`）：

```js
const opencu = ctx.get('opencu')                      // 没装 OpenCU 时是 undefined
const snap = await opencu.request('events', { after: revision }, { signal })
// snap.appApprovals = [{ id, conversationId, targetId, request: { appDisplayName, connectorName, persistModes, riskLevel } }]
```

`entry.activity.wait(after, signal, …)`（`src/dsh/activity.mjs:82-95`）在 revision 变化时立即返回、
否则 25 s 后返回同一 revision，所以这是一个**事件驱动的长轮询**，不是忙轮询：

```js
let revision = 0
for (;;) {
  const snap = await opencu.request('events', { after: revision, heartbeat: true }, { signal })
  if (snap.unchanged) continue
  revision = snap.revision
  for (const p of snap.appApprovals ?? []) notifyOnce('appapproval:' + p.id, p)
}
```

去重键用 `p.id`（`randomUUID`，`src/dsh/app-approvals.mjs:92`）。
**未确认**：这条路径是否在 desktop profile 里可用（取决于是否安装了 oh-my-dsh/OpenCU 且会话真的调用了
`computer_use`）；另外 `events` 的 `appApprovals` 只在「非常量快照」分支返回（`shared.mjs:110`），
所以必须保存并推进 `revision`。

**(D) `tools/result`（只用于「操控结束」）**：`(exec, result)` 的 emit 观察者，
`result.content` 里是 JSON 化的模型视图（`tools.mjs:36-42`）。

### 3.4 风险与坑

- **别把 `approval/asked` 当成电脑操控信号**：默认预设下 `computer_use` 不会产生它（§3.2）。
- `computer_use` 一次调用可以跑很久（REPL 多步操控），`tool/call` → `tool/result` 之间可能夹着
  好几次原生应用授权，中间**没有任何 DSH 事件**。
- `opencu_*` 那 12 个低层工具（`opencu_act` / `opencu_select` …）**同样**会触发应用授权
  （`src/dsh/runtime.mjs:205-234` 的 `authorizeApplication` 对 select/observe/act/focus/resume/preview 生效），
  所以「只看 `computer_use`」会漏掉它们；需要的话把工具名做成配置项。
- OpenCU 未安装时 `ctx.get('opencu')` 是 `undefined`，所有相关逻辑必须判空。

---

## 4. 任务结束（`turn/end`）

### 4.1 `turn/start` 与 `turn/end` 的关系

`.local/dsh-src/@deepseek-ai/dsh-agent-loop/lib/index.js:724-832`（`turn()`）：

- 进 turn 先 `this.session.append('turn/start', { turn })`（`:731`），`turn = phase.turn + 1` 单调递增；
- 无论成功/失败/中止，`finally` 里必发 `turn/end`（`:817-826`），`data = { turn, reason }`；
- **一次「用户提问」可能连续开多个 turn**：`kick()` 是 `while (await this.turn())`（`:651-653`），
  `turn()` 在 `inbox` 还有下一条消息时返回 `true`（`:827-831`）。所以插话/steering 会让同一轮
  任务出现多个 `turn/end`。**按会话去抖，不要在每条 `turn/end` 上无条件弹窗。**

### 4.2 `data.reason` 的全集（封闭七值）

类型目录：`.local/dsh-src/@deepseek-ai/dsh-subagent/lib/typert.host.js:1033`

```ts
export interface TurnEndReasonMap {
  completed:    { kind: 'completed'; };
  aborted:      { kind: 'aborted'; reason: TurnEndCancelCause; };
  blocked:      { kind: 'blocked'; };
  error:        { kind: 'error'; error: LlmFailure; };
  'max-tokens': { kind: 'max-tokens'; };
  interrupted:  { kind: 'interrupted'; };
  forked:       { kind: 'forked'; };
}
// TurnEndCancelCause = AgentCancelCause | { readonly kind: 'legacy' }
// AgentCancelCause    = {kind:'user'} | {kind:'parent'} | {kind:'hook', reason:string} | {kind:'disposed'}
//                       （.local/dsh-src/@deepseek-ai/dsh-subagent/lib/typert.host.js:301,1025,1029,1033）
```

生产点逐个对上：

| kind | 何时 | 证据 |
| --- | --- | --- |
| `completed` | 模型没发工具调用就收尾；或工具批声明 `concluded` | `:956-958`、`:973`、`:752-754` |
| `max-tokens` | 适配器 finish = max-tokens | `:956` |
| `error` | 抛错（含 `LlmError.failure`、`ToolActivationError.code`，否则 `code:'UNKNOWN'`） | `:809-816` |
| `aborted` | 信号被 abort，带 `reason: { kind: 'user'`parent`hook`disposed', reason? }` | `:800-808` + `:495-509` |
| `blocked` | `agent/pre-step` 监听器返回 `{ kind:'reject' }` | `:746-749`、`:685-702` |
| `interrupted` | **不是对话产生的**：加载崩溃尾日志时补的合成 closer | `.local/dsh-src/@deepseek-ai/dsh-session/lib/types/repair.js:76,187-189` |
| `forked` | **不是对话产生的**：分支种子在继承边界补的合成 closer | `.local/dsh-src/@deepseek-ai/dsh-session/lib/types/fork.js:26` |

`error` 的 `LlmFailure` 字段：`{ message, code, … }`（`reason.error.message` / `reason.error.code` 可直接展示）。

### 4.3 怎么判「成功 / 失败 / 被打断」

```js
function classify(reason) {
  switch (reason?.kind) {
    case 'completed':  return 'ok'
    case 'aborted':    return reason.reason?.kind === 'user' ? 'user-stop' : 'aborted'
    case 'error':      return 'failed'
    case 'max-tokens': return 'truncated'
    case 'blocked':    return 'blocked'
    // interrupted / forked 只会在回放/分支时出现，活监听里基本看不到
    default:           return 'other'
  }
}
```

再叠加两个补充信号：

- `header.origin === 'subagent'`：子代理的轮次，见 §6；
- `agent/error`（`{ agent, turn, step, error }`，`.local/dsh-src/@deepseek-ai/dsh-agent-loop/lib/index.js:641-650`）：
  比 `turn/end` 更早到，可用作「失败」的前置提示，但它不是终止信号（turn/end 随后仍会来）。

### 4.4 更稳的「这一轮真的结束了」：`agent/status`

`.local/dsh-src/@deepseek-ai/dsh-agent-loop/lib/index.js:554-563`：

```js
get status() { return this.phase.kind === 'idle' || this.phase.kind === 'maintenance' ? 'idle' : 'running' }
setPhase(next) {
  const previousStatus = this.status; this.phase = next; const status = this.status;
  if (status !== previousStatus) this.dispatch.emit('agent/status', { status });   // 载荷会被注入 agent
}
```

`kick()` 的 `finally` 里把 phase 置为 `idle`（`:654-664`），所以 **`running → idle` 的这次跳动 ＝ 整个
driver 结束**（多 turn 全部跑完）。载荷形状是 `{ status, agent }`（`agent` 由
`.local/dsh-src/@deepseek-ai/dsh-agent/lib/types/dispatch.js:37-42,49` 注入）。

**坑**：`runMaintenance()` 也把 status 算成 `idle`（`:586-609`，`maintenance` phase），
压缩之类的维护作业会造成一次假的 `idle`。所以：`agent/status` 只当**去抖辅助**，
不要当唯一依据。

### 4.5 后台任务：`job/registered` / `job/settled`

由 `dsh-jobs-local` 写进会话日志（`.local/dsh-src/@deepseek-ai/dsh-jobs-local/lib/index.js:604-620`）：

```js
if (settlement === void 0) session.append('job/registered', data)
else session.append('job/settled', { ...data, finishedAt, status, cause, producerReported, detail? })
```

```ts
// .local/dsh-src/@deepseek-ai/dsh-subagent/lib/typert.host.js:525-543
interface JobRegisteredData { jobId; owner: SessionId; kind; label; startedAt; toolCall? }
interface JobSettledData extends JobRegisteredData { finishedAt; status: 'completed'|'killed'|'failed'; cause: 'producer'|'kill'|'teardown'; producerReported: boolean; detail? }
```

另有服务级事件（不走会话日志）：`ctx.jobs.events.subscribe(filter, listener)`，`filter` 是
`{ owner: sessionId }` / `{ owners: 'all' }` / `{ owners: 'scope' }`，事件形如
`{ type: 'registered'|'settled', job, cause?, awaited? }`（`.local/dsh-src/@deepseek-ai/dsh-jobs-local/lib/index.js:408-411`、
`:472-475`、`:789-794`；`JobEventHub` 在 `:34-90`）。

**坑**：进程被硬杀时最后一条 `job/settled` 可能没写进持久化（`.local/dsh-src/@deepseek-ai/dsh-jobs-local/README.md:145`）。

### 4.6 子代理结束：`subagent/end`

`.local/dsh-src/@deepseek-ai/dsh-subagent/lib/index.js:188-208` 发 `subagent/start` / `subagent/end`，
载荷 `{ runId, provider, id(子会话 id), local, stopReason, lastAssistantMessage? }`，
`stopReason: 'completed' | 'aborted' | 'error' | 'max-tokens' | 'refusal'`
（`.local/dsh-src/@deepseek-ai/dsh-subagent/lib/typert.host.js:909-919`）。
派发载体是**父 agent**（`:198`、`:201-205` 的第二参 `parent`），scope 过滤按父作用域。

### 4.7 其它终止类事件（备查）

| 事件 | 载荷 | 证据 |
| --- | --- | --- |
| `command/done` | `{ commandId, kind:'success'`'error', text?, sourceEventSeq? }` | typert.host.js:761 的 `SessionEventMap` |
| `compaction/end` | `{ compactionId, turn, error? }` | 同上 |
| `agent/disposed` | `{ agent }`，与 `agent/created` 配对 | `.local/dsh-src/@deepseek-ai/dsh-agent/lib/index.js:678-692`、`:703-719` |

---

## 5. 会话终止（`session/disposed`）

### 5.1 只有一个发送点

```js
// .local/dsh-src/@deepseek-ai/dsh-session/lib/index.js:1901-1908
detachEntered(entry) {
  entry.detachRequested = false;
  if (this.store.get(entry.id) !== entry) return;
  this.store.delete(entry.id);
  attachments.set(entry.session, null);
  if (entry.announcement !== 'pending') this.emitDisposed(entry);   // ← 唯一触发
}
// :1944-1956 emitDisposed → collectSessionCallbacks(…, 'session/disposed', entry.session)
```

回调参数是 **单个 `session`**（`:1945-1951`），不是 `(session, event)`。

### 5.2 什么会 detach（= 会发 `session/disposed`）

detach 的 disposer 由 **创建该会话的 fiber** 拥有（`:1869-1899` 的 `enter()` 返回它；
`dsh-agent-loop` 的创建事务把它挂进 agent 的生命周期）。
桌面组合里这条链是：`dsh-api-session-controller` 调 `ctx.agents.create()` 拿到 `.agent` 后**丢掉 handle**
（`.local/dsh-src/@deepseek-ai/dsh-api-session-controller/lib/index.js:424-438`），
agent 的生命周期因此绑定在 **该 API 控制器插件的 fiber** 上。由此：

| 用户动作 | 是否发 `session/disposed` | 依据 |
| --- | --- | --- |
| 关闭/切换标签页、切换会话 | **否** | 没有任何 detach 路径；会话仍在 `ctx.sessions.list()` |
| **归档**会话 | **否** | `archiveSession()` 只写归档集 + 发 `workspace/session-stop`，不碰 SessionStore：`.local/dsh-src/@deepseek-ai/dsh-workspace/lib/index.js:526-543`、`:623` |
| 宿主进程退出（关窗口→app.quit） | **是**（在 dispose 过程中） | §5.3 |
| 插件热重载/卸载（fiber dispose） | **是** | 同上，fiber 级联 |
| 会话被 fork/clear 替换 | **未确认** | 见 §9 |

**这与任务书里的假设不同**：归档、关页面都**不会**产生 `session/disposed`。所以它作为「会话终止」
信号，在桌面版里的真实语义接近「宿主要把所有会话拆掉了（退出/重载）」。

### 5.3 进程退出时能不能收到、来不来得及

**能收到**：退出走的是**优雅 dispose**，不是 `process.exit` 直接跳。链路：

1. 桌面主进程 `before-quit` → `finishQuit()` → `backend.close()`（`.local/asar/lib/main.js:21284-21313`、`:21314-21347`）；
2. Host 侧 `stop()` 给子进程发 `{ type:'shutdown' }`，然后 `exitsWithin(exited, 1e4)` 等 **10 s**，
   超时 SIGTERM，再 5 s 超时 SIGKILL（`.local/asar/lib/main.js:10127-10144`）；
3. Host 收到 `shutdown` → `running.shutdown.shutdown(0)` → dispose 完成后再发
   `{ type:'shutdown-complete' }` 并 `process.exit()`（`.local/dsh-src/@deepseek-ai/dsh-desktop-host/lib/index.js:480-488`）；
4. dispose 本体是 `app.current.fiber.dispose()`（根 fiber 级联），**自带 5 s 上限**：
   `const PROCESS_SHUTDOWN_TIMEOUT_MS = 5e3`，超时 `process.exit(code)`
   （`.local/asar/dsh/node_modules/@deepseek-ai/dsh/lib/profile-boot-e2mS45fC.js:13,47-59`；dispose 定义在 `:262-271`）。

所以：**你的监听器会在退出过程中被调用，可用预算 ≈ 5 s（再受主进程 10 s 外层限制），
超时被 SIGKILL 就意味着什么都发不出去。**

配套证据：`dsh-agent-loop` 自己承认根上下文关停时最后的 `turn/end` 可能只留在内存里
（`.local/dsh-src/@deepseek-ai/dsh-agent-loop/README.md:216`）——即「退出时有些事件来不及」是已知行为。

### 5.4 建议

- **不要**把「会话终止」绑在 `session/disposed` 上逐条弹（退出时会一次抖出 N 条）。
  要么按会话节流成一条汇总，要么默认关闭，只在「退出时还有未完成的 turn」这种条件下弹。
- 想区分「退出」与「插件重载」：`session/disposed` 自身给不出。**未确认**：没有找到可靠的
  总线级 shutting-down 事件，也没有找到形如 `hostShutdown` 的服务；可行做法是观察多条 disposed
  的时间聚集度。
- 通知发送要做成**不依赖进程存活**（起独立进程/detached，或同步阻塞到确认已交出去），
  否则 5 s 之后的 SIGKILL 会把它吞掉。

---

## 6. 子 agent / Agent Team

### 6.1 会不会冒泡

**不会。** 子代理是**独立 Session**：

```js
// .local/dsh-src/@deepseek-ai/dsh-subagent/lib/index.js:347-358
return { ...{cwd}, parentSession: parentHeader.id, isSeeded, origin: 'subagent', delegationDepth: childDepth }
```

- 子会话的 `turn/end` 只 append 到**子会话自己的日志**，父会话日志里没有它；
- 子代理的 agent 事件（`agent/status`、`agent/error` 等）用 `scopeTarget(agent, agent)` 派发
  （`.local/dsh-src/@deepseek-ai/dsh-agent/lib/types/dispatch.js:19-21,49`），而**没有任何代码把
  子 agent 的 scope 绑到父 agent 的 scope**：`bindScopeParent` 在全仓只被
  `dsh-agent-preset-registry` 使用（`app.asar:/dsh/node_modules/@deepseek-ai/dsh-agent-preset-registry/lib/index.js:686`）。

所以「作用域内」的监听器不会看到子代理；**但根上下文/`{global:true}` 的监听器两条都看得到**
（`.local/dsh-src/@deepseek-ai/dsh-scope/lib/index.js:331-334`：无 tag 的监听器全收）。
→ **重复弹窗的风险在插件侧，不在事件侧。**

### 6.2 怎么区分会话类型

`session.header`（深冻结，创建时定死）：`.local/dsh-src/@deepseek-ai/dsh-session/lib/index.js:1040-1057`

```ts
{ version: 4, id, createdAt, cwd?, parentSession?, origin?: 'subagent', delegationDepth?: number, isSeeded, agentPreset? }
```

判定（按可靠性排序）：

1. `session.header.origin === 'subagent'` —— 作者显式打的标（`dsh-subagent` 唯一写入方）；
2. `typeof session.header.parentSession === 'string'` —— 有父即子；
3. `(session.header.delegationDepth ?? 0) >= 1`；
4. 运行时口径：`ctx.get('agents')?.roots().includes(agent)`（`dsh-user-questions` 就这么判「是不是根」，
   `.local/dsh-src/@deepseek-ai/dsh-user-questions/lib/index.js:539-543`）—— 注意这是「运行时根」，
   与「持久谱系根」不是一回事。

**建议**：`isChild = header.origin === 'subagent' || typeof header.parentSession === 'string'`，
子会话默认不弹「任务结束」，只在其父会话收尾时弹一次。

### 6.3 Agent Team

`team/member` / `team/task` / `team/message/queued` / `team/message/delivered` 都是会话事件
（`SessionEventMap` 里有）。团队成员的会话同样是 `origin === 'subagent'` 的独立会话（同 §6.1），
所以同一条过滤规则适用。**未确认**：team 成员的 `delegationDepth` 是否一定 ≥1（取决于
`dsh-experimental-tool-agent-team` 的创建路径，未逐行核对）。

---

## 7. `ask_user_question` 等「卡住等人」的阻塞点

### 7.1 没有专属会话事件

`UserQuestionService` 只挂了三个总线监听（`agent/inbox/claimed`、`agent/inbox/discarded`、
`session/event`），**没有 append 任何 user-questions 事件**：
`.local/dsh-src/@deepseek-ai/dsh-user-questions/lib/index.js:491-523`。

唯一的持久痕迹是：

- `tool/call` 且 `data.name === 'ask_user_question'`（参数里有 `questions[]`）；
- `tool/result` 的文本是 `{"pending":true,"callId":…}`（超时未答）或 `TOOL_OUTCOME_UNKNOWN`（进程没答完）；
- 回答以 `user/message`、`source.kind === 'user-question-reply'` 落盘。

依据：投影定义 `.local/dsh-src/@deepseek-ai/dsh-user-questions/lib/types/projection.js:197-271`
（`tool/call` 在 `:208-222`，`tool/result` 在 `:223-245`，`user/message` 在 `:261-267`），
工具名常量 `:6`，投影注册 `:281-297`。

### 7.2 推荐观察方式

```js
// 「现在卡在问用户」= 有 tool/call(ask_user_question) 且尚无对应 tool/result
const pending = new Set()
ctx.on('session/event', (session, event) => {
  if (event.type === 'tool/call' && event.data.name === 'ask_user_question') {
    pending.add(session.id + ':' + event.data.callId)
    notifyOnce('question:' + session.id + ':' + event.data.callId, { questions: event.data.arguments })
  } else if (event.type === 'tool/result') {
    pending.delete(session.id + ':' + event.data.message.toolCallId)
  }
}, { global: true })
```

阻塞式（无 `timeout` 参数）的 `ask_user_question` 会一直挂着直到用户回答，所以「问了」≈「卡住了」。
带 `timeout` 的调用会在超时后返回 `pending:true` 并让 run 继续
（`.local/dsh-src/@deepseek-ai/dsh-user-questions/lib/index.js:648-651`）。

### 7.3 另一条可用的 waterfall：`user-questions/request`

`.local/dsh-src/@deepseek-ai/dsh-user-questions/lib/index.js:708-712`：
`ctx.waterfall(scopeTarget(agent, agent), 'user-questions/request', request, noAnswerer)`，
`request = { questions, agent?, signal?, wait? }`。同样**不要**在这里做观察者（不 `next()` 会让
提问失败），仅在需要「提问的确切瞬间 + 完整 questions」时才用，且必须 `return next()`。

### 7.4 其它值得弹窗的阻塞/中断点

| 场景 | 可观察点 |
| --- | --- |
| 计划模式等待确认 | `plan/mode` 会话事件 `{ active: boolean }`（`SessionEventMap`） |
| 压缩作业进行中 | `compaction/start` / `compaction/end`（`{ compactionId, turn, error? }`） |
| 长命令/后台任务 | `job/registered` / `job/settled`（§4.5） |
| 权限预设切换 | `permission/preset` 会话事件 `{ preset }` |

---

## 8. 检测点清单表

| signal | 来源（事件/API） | 判定条件 | 去重键建议 | 建议默认开关 |
| --- | --- | --- | --- | --- |
| **授权请求** | `session/event` → `approval/asked` | 直接命中；延迟 1–2 s 后若仍无 `approval/decided` 才弹 | `approval:{sessionId}:{data.id}` | 开 |
| 其中**提权/沙箱升级** | 同上 | `data.reason` 以 `escalate sandbox to ` 开头 | 同上（或前缀 `escalate:` 单列一类） | 开 |
| **电脑操控** | `session/event` → `tool/call` 且 `data.name === 'computer_use'`（可选加 `opencu_*` 白名单） | 工具名命中；子会话按 §6 过滤 | `computer:{sessionId}:{data.callId}` | 开 |
| 应用访问待批准（可选） | `ctx.get('opencu').request('events',…)` 的 `appApprovals[]` | 出现新 `id` | `appapproval:{id}` | 关（依赖未确认，§3.3C） |
| **等你回答** | `session/event` → `tool/call` 且 `data.name === 'ask_user_question'` | 出现且对应 `tool/result` 未到 | `question:{sessionId}:{data.callId}` | 开 |
| **任务结束（成功）** | `session/event` → `turn/end` | `data.reason.kind === 'completed'` 且 `origin !== 'subagent'`；按会话去抖 | `turn:{sessionId}:{data.turn}` | 开 |
| 任务结束（失败/中断） | 同上 | kind ∈ `error` / `aborted`(≠user) / `max-tokens` / `blocked` | 同上 | 开（`aborted:user` 默认关） |
| 运行错误（提前提醒） | `ctx.on('agent/error')` | 直接命中；仅作前置提示 | `error:{sessionId}:{turn}:{step}` | 关 |
| 后台任务结束 | `session/event` → `job/settled` | `data.status` ∈ completed/killed/failed | `job:{sessionId}:{data.jobId}` | 关 |
| 子代理结束 | `ctx.on('subagent/end')` | 只看 `stopReason` | `subagent:{info.runId}` | 关 |
| **会话终止** | `ctx.on('session/disposed')` | 直接命中；**必须**按批节流（退出时会连发） | `session:{sessionId}` | 关（或「仅 `turnOpen` 时开」） |

去抖/节流要点：

- `turn/end` 一次提问可能来多次（§4.1）→ 同会话 1–3 s 静默窗口，或用 `agent/status` 的 `idle` 收口；
- `session/disposed` 在退出时成批到达 → 用 200–500 ms 聚合窗口，或干脆只统计；
- **子会话判定统一走 `isChild`（§6.2）**，不要用 id 前缀之类猜。

---

## 9. 未确认事项 / 还缺什么证据

1. **`/clear`、压缩、分支是否会让旧会话 `session/disposed`**：`SessionStartSource` 含
   `'clear'` / `'compact'`（`.local/dsh-src/@deepseek-ai/dsh-agent/README.zh.md:217` 提到），但没有找到
   实际调用点（`announce(agent, source)` 只有 `.local/dsh-src/@deepseek-ai/dsh-agent-loop/lib/index.js:1579` 一处）。
   **缺**：读 `dsh-command-compact` / `dsh-compaction` 的调用链，或一次带日志的运行探针。
2. **桌面组合默认是否加载 `dsh-experimental-auto-review`、默认预设是否为 auto**：这决定
   `computer_use` 会不会也走 `approval/asked`。**缺**：profile 的实际 bundle 清单
   （`~/.dsh` 下的 profile 配置；本次未读）。
3. **进程退出时 `session/disposed` 与 `turn/end` 的实际到达顺序**：源码只能证明「会 dispose、
   有 5 s 上限」，到达顺序与「最后一个事件是否落盘」没有保证（README 自己承认）。
   **缺**：`docs/research/probes/` 下的运行探针（宿主启动时写一条日志、退出时再写一条）。
4. **`opencu` 的 `events` 长轮询在宿主插件里是否可用**（鉴权是通过 `connection.fetch` 暴露给浏览器的，
   进程内直调服务应无鉴权问题，但未实测）。
5. **Agent Team 成员的 `delegationDepth`**：未逐行核对 `dsh-experimental-tool-agent-team` 的创建路径。

---

## 附 A：与现有实现（`lib/signals.js`）的差异，供后续修正参考

只陈述源码事实，不评价实现：

1. 现有 `approval` 信号只覆盖 `approval/asked`。按 §3.2，**`computer_use` 默认不会产生它**，
   所以「电脑操控」需要另加 `tool/call` 的 `data.name === 'computer_use'` 分支（清单表第 3 行）。
2. 现有注释写「`session/disposed` 不区分关闭、删除还是进程退出」。按 §5.2，**归档与关标签页根本
   不触发它**，桌面版里它基本只在退出/重载时来。措辞可以更准确，策略也应据此调整
   （退出时成批到达 → 必须聚合）。
3. 现有 `turn/end` 去重键 `turn:{id}:{turn}` 可用；但需注意一次提问多 turn（§4.1），
   建议加同会话静默窗口。
4. 缺 `ask_user_question`（§7）与 `job/settled`（§4.5）两个可选检测点。

## 附 B：证据路径说明

- `.local/dsh-src/@deepseek-ai/<pkg>/…`：从 `app.asar` 的 `/dsh/node_modules/` 抽出的真实源码，行号即仓库内文件行号；
- `.local/asar/dsh/node_modules/@deepseek-ai/dsh/lib/profile-boot-e2mS45fC.js`：`app.asar:/dsh/node_modules/@deepseek-ai/dsh/lib/profile-boot-e2mS45fC.js`；
- `.local/asar/lib/main.js`：`app.asar:/lib/main.js`（Electron 主进程）；
- `typert.host.js`：装机版把类型声明以 JSON 字符串形式打包在此文件，读 `"declaration"` 字段即得完整 TS 接口；
- `oh-my-dsh/vendor/opencu/…`：profile 的 `node_modules/oh-my-dsh/vendor/opencu/`（未抽取，按原路径核对）。
