# System notification · dsh-system-notify

**1.2.1 · DeepSeek Harness 0.4.0-rc.1**

Cordis delivers events from all session scopes. The notification rules still filter child sessions and duplicates. Unloading releases the listeners.


DSH events trigger non-activating topmost cards on Windows. Up to three cards stack on the foreground monitor for 8 seconds, or 14 seconds for high priority. Click to dismiss. Cards use black text on white with up to two lines of body text. An exclamation mark identifies urgent alerts. No permission is granted. The helper tries to write a silent copy to Notification Center.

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
    native/bin/Release/DshNotificationSink.exe --selftest

## Configure

In the profile's `cordis.patch.yml`:

    - id: system-notify
      config:
        enabled: true
        sink:
          provider: windows          # windows | log | none
          topmost: true              # false uses system banners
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
    POST /api/system-notify/test             send a test notification (bypass throttle)
    POST /api/system-notify/throttle/reset   clear throttle state

`/status` distinguishes visible cards (`topmost`), submitted system notifications (`submitted`), log output (`logged`) and failures (`failed`). Each failure falls back for that event alone. The next notification retries the primary sender. Check `sink.lastFailure` and `counters.skipped`.

## Tests

    node --test "test/*.test.mjs"

79 tests cover event handling, configuration, throttling, scheduling, cancellation, sender recovery, diagnostics and Cordis integration.

## Limits

- Windows only for the sending half (`log` elsewhere).
- `session/disposed` means "session destroyed" (app quit / plugin reload) — closing a tab does not fire it.
- A hard kill leaves no `turn/end`, so that turn is never announced; catching it would need a startup compensation sweep.
- Notifications during shutdown are best effort: the host gets ~5 s, then SIGTERM→SIGKILL after ~10 s.
- Computer control does **not** go through DSH approvals, so it is detected on `tool/call` (default on, 5 minute per-rule cooldown) rather than on `approval/asked`.
- Notification **buttons do nothing**: the native helper is one process per call, so nothing is listening for `NotificationInvoked` after `Show()`. The plugin therefore sends no `actions`.
- High-priority notifications go first in the bounded queue. Distinct approvals and turns have independent interval keys unless a rule specifies a cooldown.
- The helper needs .NET 10 Desktop Runtime (x64).
- Each host notification gets a unique Windows history tag.
- Topmost cards follow plugin quiet hours independently of Windows Do Not Disturb. Secure desktops, exclusive fullscreen apps or other topmost windows can cover them. Disable topmost mode for Windows-managed banners and sounds.
- Failure to show a card triggers a system banner attempt. If the Windows App SDK fails, the helper tries the legacy API. A failed history write never triggers a second banner.

## License

MIT
