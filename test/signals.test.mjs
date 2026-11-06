import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SignalBook, basenameOf, describeTurnReason } from '../lib/signals.js'

/** 造一条假会话：只要 id 与 header，够 describe() 用。 */
function session(id = 's1', header = { cwd: 'D:\\projects\\demo', isSeeded: false }) {
  return { id, header }
}

test('basenameOf 同时认两种分隔符', () => {
  assert.equal(basenameOf('D:\\projects\\demo'), 'demo')
  assert.equal(basenameOf('/home/me/proj/'), 'proj')
  assert.equal(basenameOf(''), '')
  assert.equal(basenameOf(undefined), '')
})

test('describeTurnReason 覆盖 agent-loop 的全部收尾原因', () => {
  assert.deepEqual(describeTurnReason({ kind: 'completed' }), { kind: 'completed', outcomeText: '正常结束' })
  assert.equal(describeTurnReason({ kind: 'blocked' }).outcomeText, '被阻塞')
  assert.equal(describeTurnReason({ kind: 'max-tokens' }).outcomeText, '达到输出上限')
  assert.equal(describeTurnReason({ kind: 'aborted', reason: { kind: 'user' } }).outcomeText, '用户中止')
  assert.equal(describeTurnReason({ kind: 'aborted', reason: { kind: 'hook', reason: 'stop' } }).outcomeText, '钩子中止：stop')
  assert.equal(describeTurnReason({ kind: 'error', error: { code: 'RATE_LIMIT', message: '429' } }).outcomeText, 'RATE_LIMIT · 429')
  assert.equal(describeTurnReason({ kind: 'weird' }).outcomeText, 'weird')
  assert.equal(describeTurnReason(undefined).kind, 'unknown')
})

test('无关事件不产生信号，也不做分配（只认四个类型）', () => {
  const book = new SignalBook()
  assert.equal(book.observe(session(), { type: 'tool/result', data: {} }), null)
  assert.equal(book.observe(session(), { type: 'assistant/message', data: {} }), null)
  assert.equal(book.observe(session(), {}), null)
  assert.equal(book.sessions.size, 0)
})

test('approval/asked → 授权信号，带工具名与原因', () => {
  const book = new SignalBook()
  const target = session('s1', { cwd: 'D:\\projects\\demo', isSeeded: false })
  book.observe(target, { type: 'session/title', data: { title: '迁移脚本' } })
  book.observe(target, { type: 'turn/start', data: { turn: 2 } })
  const signal = book.observe(target, { type: 'approval/asked', data: { id: 'req-9', toolName: 'pwsh', reason: 'danger-full-access', callId: 'c1' } })
  assert.equal(signal.kind, 'approval')
  assert.equal(signal.fields.tool, 'pwsh')
  assert.equal(signal.fields.reason, 'danger-full-access')
  assert.equal(signal.fields.reasonText, '：danger-full-access')
  assert.equal(signal.fields.session, '迁移脚本')
  assert.equal(signal.dedupeKey, 'approval:s1:req-9')
  assert.equal(signal.throttleKey, 'approval:s1')
  assert.equal(signal.isChild, false)
})

test('没有标题时用 cwd 最后一段，再退到会话 id', () => {
  const book = new SignalBook()
  const signal = book.observe(session('abc', { cwd: 'D:\\projects\\demo', isSeeded: false }), {
    type: 'approval/asked',
    data: { id: 'r', toolName: 'bash' },
  })
  assert.equal(signal.fields.session, 'demo')
  assert.equal(signal.fields.project, 'demo')

  const nameless = new SignalBook()
  const other = nameless.observe(session('abc', { isSeeded: false }), { type: 'approval/asked', data: { id: 'r', toolName: 'bash' } })
  assert.equal(other.fields.session, 'abc')
})

test('turn/end → 结束信号，带上轮次与解释', () => {
  const book = new SignalBook()
  const target = session()
  book.observe(target, { type: 'turn/start', data: { turn: 5 } })
  const signal = book.observe(target, { type: 'turn/end', data: { turn: 5, reason: { kind: 'completed' } } })
  assert.equal(signal.kind, 'turn-end')
  assert.equal(signal.fields.turn, '5')
  assert.equal(signal.fields.reasonKind, 'completed')
  assert.equal(signal.fields.outcomeText, '正常结束')
  assert.equal(signal.dedupeKey, 'turn:s1:5')
  assert.equal(signal.throttleKey, 'turn:s1')
})

test('会话销毁：如实带出销毁时是否还有一轮在跑，并忘记这条会话', () => {
  const book = new SignalBook()
  const running = session()
  book.observe(running, { type: 'turn/start', data: { turn: 1 } })
  const busy = book.observeDisposed(running)
  assert.equal(busy.kind, 'session-end')
  assert.equal(busy.fields.wasRunning, 'true')
  assert.equal(busy.fields.reasonKind, 'running')
  assert.equal(book.sessions.size, 0)

  const idleBook = new SignalBook()
  const idle = session('s2')
  const quiet = idleBook.observeDisposed(idle)
  assert.equal(quiet.fields.wasRunning, 'false')
  assert.equal(quiet.fields.reasonKind, 'idle')
})

test('子会话（origin=subagent 或带 parentSession）被标记为 isChild', () => {
  const book = new SignalBook()
  const subagent = book.observe({ id: 'x', header: { origin: 'subagent', isSeeded: false } }, { type: 'approval/asked', data: { id: 'r', toolName: 'bash' } })
  assert.equal(subagent.isChild, true)

  const child = book.observe({ id: 'y', header: { parentSession: 'p', isSeeded: false } }, { type: 'approval/asked', data: { id: 'r', toolName: 'bash' } })
  assert.equal(child.isChild, true)
})

test('tool/call 默认不造信号；打开 trackToolCalls 后才翻译成 tool-call 信号', () => {
  const target = session('t1')
  const event = { type: 'tool/call', data: { turn: 3, step: 1, callId: 'call-1', name: 'computer_use', arguments: {} } }

  const off = new SignalBook()
  assert.equal(off.observe(target, event), null)

  const on = new SignalBook({ trackToolCalls: true })
  const signal = on.observe(target, event)
  assert.equal(signal.kind, 'tool-call')
  assert.equal(signal.fields.tool, 'computer_use')
  assert.equal(signal.fields.turn, '3')
  assert.equal(signal.dedupeKey, 'tool:t1:call-1')
  assert.equal(signal.throttleKey, 'tool:t1')
})

test('agent/error → 错误信号，去重键带轮次与步骤', () => {
  const book = new SignalBook()
  const signal = book.observeAgentError({
    agent: { session: session('s9') },
    turn: 2,
    step: 3,
    error: new RangeError('boom'),
  })
  assert.equal(signal.kind, 'agent-error')
  assert.equal(signal.fields.error, 'RangeError: boom')
  assert.equal(signal.dedupeKey, 'error:s9:2:3:RangeError')
  assert.equal(book.observeAgentError({ agent: {}, turn: 1 }), null)
})

test('标题事件只更新身份，不产生信号；标题长度有上限', () => {
  const book = new SignalBook()
  const target = session()
  assert.equal(book.observe(target, { type: 'session/title', data: { title: 'x'.repeat(500) } }), null)
  const signal = book.observe(target, { type: 'approval/asked', data: { id: 'r', toolName: 'bash' } })
  assert.equal(signal.fields.session.length, 120)
})
