# System notification · dsh-system-notify

**1.1.0 · DeepSeek Harness 0.4.0-alpha.1**

Cordis delivers events from all session scopes. The notification rules still filter child sessions and duplicates. Unloading releases the listeners.


DeepSeek Harness stays silent: it never tells you that a session wants authorization, that an agent wants to take over your computer, that a turn finished, or that a turn died. This plugin watches the **agent runtime** and raises a **Windows App SDK** toast for each of those.

It is not a tool. It is not in function calling. It does not touch the system prompt. The model can stay completely silent — the notifications still fire.

- Package: `@local/dsh-system-notify`
- Kind: host plugin (no client half)
- Requires: Windows 10 1809+ / Windows 11, DSH desktop
- Dependencies: none on the Node side; Windows App SDK + .NET for the native sender

## What it covers

| You are waiting for | Detection point | Notification |
| --- | --- | --- |
| Authorization (escalation, file writes, commands) | `approval/asked` session event | "会话请求授权" with tool name and reason |
| Computer control (OpenCU and friends) | same event, tool-name rule | "电脑操控请求" |
| Turn finished | `turn/end` session event | "任务完成" with session name and turn number |
| Turn failed / blocked / out of tokens | `turn/end` | "任务未完成" with code and message |
| Session destroyed while a turn was running | `session/disposed` | "任务被中断" (only fires on app quit / plugin reload, not on closing a tab) |
| A control tool actually being invoked | `tool/call` | "电脑操控开始" — OpenCU never reaches DSH approvals (it ships its own), so `tool/call` is the only event-level hook; 5-minute cooldown per session |

Two details that decide whether this is pleasant or noisy:

1. **Authorizations wait a moment** (`scope.approvalGraceMs`, 1500 ms). `approval/asked` is usually followed by `approval/decided` within milliseconds — you were already at the dialog, or the policy was `never` and rejected it automatically. What deserves a toast is an approval that is *still pending* after the grace period, because that is when the agent is genuinely stuck.
2. **Child sessions are silent by default** (`scope.includeChildSessions: false`). A swarm of subagents must not produce ten toasts.

## Why it is not a tool

- No tool is registered; nothing appears in the tools list;
- No system prompt is read or written; the model does not know this exists;
- Triggers are cordis events produced by the approval service, the agent loop and the session store — independent of anything the model emits;
- Listeners are read-only, and every one is wrapped in `contain()`: cordis' emit stops at the first throw, so a bug here can only produce a warning, never starve other subscribers.

`test/plugin-contract.test.mjs` enforces the boundary with a Proxy: touching `ctx.tool` or `ctx.systemPrompt` fails the suite.

## Install

Add the package to your profile (plugin manager, or by hand):

    {
      "dependencies": { "@local/dsh-system-notify": "link:<absolute path to this folder>" },
      "dsh": { "profile": { "bundles": ["...", "@local/dsh-system-notify"] } }
    }

Then build the native sender once — or let `sink.autoBuild` (default on) do it on the first notification:

    pwsh -NoProfile -File native/build.ps1     # needs .NET SDK 10 (targets net10.0-windows)
    nativeinReleaseDshNotificationSink.exe --selftest

## Configure

In the profile's `cordis.patch.yml`:

    - id: system-notify
      config:
        enabled: true
        sink:
          provider: windows          # windows | log | none
          autoBuild: true
          fallbackProvider: log
        throttle:
          dedupeWindowMs: 8000
          minIntervalMs: 1000
          maxPerMinute: 15
          quietHours: { start: '', end: '', allowHighSeverity: false }
        scope:
          includeChildSessions: false
          approvalGraceMs: 1500
        limits: { maxTitleChars: 72, maxBodyChars: 220, queueLimit: 32 }

Rules are an **ordered dispatch table**: the first matching rule owns the notification, and `enabled: false` on it *swallows* the notification instead of falling through to a broader rule. Nine rules ship built in (`computer-control`, `approval`, `computer-control-call`, `turn-completed`, `turn-failed`, `turn-aborted`, `session-end`, `session-end-idle`, `agent-error`); writing your own `rules` replaces the whole table. `signal` is one of `approval`, `tool-call`, `turn-end`, `session-end`, `agent-error`; `cooldownMs` (0–3600000) overrides the global per-key interval for that rule.

Placeholders: `{session}` `{project}` `{sessionId}` `{cwd}` `{tool}` `{reason}` `{reasonText}` `{turn}` `{reasonKind}` `{outcomeText}` `{error}` `{time}`.

Four throttle gates run after the rule match: duplicate key, per-key interval, global per-minute rate, quiet hours. Rejected signals do not consume quota.

## Diagnostics

    POST /api/system-notify/status           config, rules, throttle and sink state
    POST /api/system-notify/test             send one toast now (bypasses throttle)
    POST /api/system-notify/throttle/reset   clear throttle state

`/status` reports `sink.detail.helper.located` (did we find the native sender) and `counters.skipped` (disabled, throttled, or no rule matched).

## Tests

    node --test "test/*.test.mjs"

72 cases: config normalization, signal translation, rule priority, throttling (including quiet hours across midnight), formatting, decision order, sink fallback, the plugin contract, and a smoke suite against a **real cordis Context** (mounts, receives `session/event`, goes silent after dispose). The cordis suite skips in a bare checkout; set `DSH_CORDIS_PATH` to force it.

## Limits

- Windows only for the sending half (`log` elsewhere).
- `session/disposed` means "session destroyed" (app quit / plugin reload) — closing a tab does not fire it.
- A hard kill leaves no `turn/end`, so that turn is never announced; catching it would need a startup compensation sweep.
- Notifications during shutdown are best effort: the host gets ~5 s, then SIGTERM→SIGKILL after ~10 s.
- Computer control does **not** go through DSH approvals, so it is detected on `tool/call` (default on, 5 minute per-rule cooldown) rather than on `approval/asked`.
- Notification **buttons do nothing**: the native helper is one process per call, so nothing is listening for `NotificationInvoked` after `Show()`. The plugin therefore sends no `actions`.
- One send costs ~0.5 s (`Register()` plus cross-process RPC per call), so notifications are queued, not fired concurrently.
- The native helper is framework-dependent: it needs the .NET 10 runtime, and only x64 is tested.
- Toasts on the same `tag` do not replace each other; each one becomes its own Notification Center entry.
- Whether a banner is rendered at all is up to Windows: Do Not Disturb, full-screen apps and per-app toggles can suppress it. The helper only guarantees the notification was accepted by the platform (`--history` proves it).
- No screenshot is shipped: the capture runs taken during development had a full-screen app in the foreground, so Windows suppressed the banners and only delivered them to the Notification Center. `native/scripts/capture-evidence.ps1` reproduces it on a quiet desktop.
- When the Windows App SDK path fails, the native helper falls back to the legacy `ToastNotificationManager` by design and reports it on stderr and in `/status`.

## License

MIT
