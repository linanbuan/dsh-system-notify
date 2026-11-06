import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeConfig } from '../lib/config.js'
import { compileRules } from '../lib/rules.js'
import { Throttle } from '../lib/throttle.js'
import { createEngine } from '../lib/engine.js'

/** 按配置造一套引擎。 */
function harness(overrides = {}, throttleOptions = { dedupeWindowMs: 0, minIntervalMs: 0, maxPerMinute: 100 }) {
  const config = normalizeConfig(overrides)
  const rules = compileRules(config.rules)
  const throttle = new Throttle(throttleOptions)
  const engine = createEngine({ config, rules, throttle, idFactory: () => 'fixed-id' })
  return { config, rules, throttle, engine }
}

/** 造一份信号。 */
function signal(kind, fields = {}, extra = {}) {
  return {
    kind,
    fields: { session: '修登录', tool: '', reasonText: '', turn: '2', reasonKind: '', outcomeText: '', wasRunning: 'false', ...fields },
    dedupeKey: 'd:' + kind,
    throttleKey: 't:' + kind,
    isChild: false,
    ...extra,
  }
}

test('总开关关掉时一条都不发', () => {
  const { engine } = harness({ enabled: false })
  assert.deepEqual(engine.decide(signal('approval', { tool: 'pwsh' })), { action: 'skip', reason: 'disabled' })
})

test('子会话默认不打扰，打开 scope.includeChildSessions 后照常发', () => {
  const { engine } = harness({})
  assert.deepEqual(engine.decide(signal('approval', { tool: 'pwsh' }, { isChild: true })), { action: 'skip', reason: 'child-session' })
  const permissive = harness({ scope: { includeChildSessions: true } }).engine
  assert.equal(permissive.decide(signal('approval', { tool: 'pwsh' }, { isChild: true })).action, 'notify')
})

test('会话销毁：running 通知、idle 默认被规则关掉', () => {
  const { engine } = harness({})
  assert.equal(engine.decide(signal('session-end', { reasonKind: 'running', wasRunning: 'true' })).action, 'notify')
  assert.deepEqual(engine.decide(signal('session-end', { reasonKind: 'idle' })), { action: 'skip', reason: 'rule-disabled' })

  const noisy = harness({ rules: [{ id: 'session-end-idle', enabled: true, signal: 'session-end', match: { reasonKind: ['idle'] }, title: 't', body: 'b' }] }).engine
  assert.equal(noisy.decide(signal('session-end', { reasonKind: 'idle' })).action, 'notify')
})

test('没有规则命中 / 规则被停用 / 节流拒绝都各自留下理由', () => {
  const noRule = harness({ rules: [{ id: 'only', signal: 'session-end', match: {} }] }).engine
  assert.deepEqual(noRule.decide(signal('approval', { tool: 'pwsh' })), { action: 'skip', reason: 'no-rule' })

  const disabled = harness({ rules: [{ id: 'approval', enabled: false, signal: 'approval', match: {} }] }).engine
  assert.deepEqual(disabled.decide(signal('approval', { tool: 'pwsh' })), { action: 'skip', reason: 'rule-disabled' })

  const tight = harness({}, { dedupeWindowMs: 60_000, minIntervalMs: 0, maxPerMinute: 100 })
  assert.equal(tight.engine.decide(signal('approval', { tool: 'pwsh' })).action, 'notify')
  assert.deepEqual(tight.engine.decide(signal('approval', { tool: 'pwsh' })), { action: 'skip', reason: 'duplicate' })
  assert.equal(tight.throttle.stats().suppressed.duplicate, 1)
})

test('通知内容来自命中的规则', () => {
  const { engine } = harness({ rules: [{ id: 'mine', signal: 'approval', match: {}, title: '我的标题', body: '{tool}@{session}', tag: 'mine', urgency: 'low' }] })
  const decision = engine.decide(signal('approval', { tool: 'pwsh' }))
  assert.equal(decision.action, 'notify')
  assert.equal(decision.rule.id, 'mine')
  assert.deepEqual(decision.notification, {
    id: 'fixed-id',
    title: '我的标题',
    body: 'pwsh@修登录',
    tag: 'mine',
    urgency: 'low',
    scenario: 'default',
  })
})

test('统计把放行与各条早退理由分开记', () => {
  const { engine } = harness({})
  engine.decide(signal('approval', { tool: 'pwsh' }))
  engine.decide(signal('session-end', { reasonKind: 'idle' }))
  engine.decide(signal('turn-end', { reasonKind: 'unknown' }))
  const stats = engine.stats()
  assert.equal(stats.notified, 1)
  assert.equal(stats.skipped['rule-disabled'], 1)
  assert.equal(stats.skipped['no-rule'], 1)
})
