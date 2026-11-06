import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeConfig } from '../lib/config.js'
import { compileRules, matches, resolveRule } from '../lib/rules.js'

/** 造一份最小信号。 */
function signal(kind, fields = {}) {
  return { kind, fields: { tool: '', reasonKind: '', ...fields }, dedupeKey: 'k', throttleKey: 'k', isChild: false }
}

test('电脑操控规则优先于通用授权规则', () => {
  const rules = compileRules(normalizeConfig({}).rules)
  const computer = resolveRule(rules, signal('approval', { tool: 'computer_use' }))
  assert.equal(computer.id, 'computer-control')
  const generic = resolveRule(rules, signal('approval', { tool: 'pwsh' }))
  assert.equal(generic.id, 'approval')
})

test('toolName 是不区分大小写的正则', () => {
  const rules = compileRules(normalizeConfig({}).rules)
  assert.equal(resolveRule(rules, signal('approval', { tool: 'OpenCU_computer' })).id, 'computer-control')
})

test('电脑操控走 tool/call 规则（默认开启，带 5 分钟冷却）', () => {
  const config = normalizeConfig({})
  const rule = config.rules.find((item) => item.id === 'computer-control-call')
  assert.equal(rule.signal, 'tool-call')
  assert.equal(rule.enabled, true)
  assert.equal(rule.cooldownMs, 300000)

  const compiled = compileRules(config.rules)
  const signal = { kind: 'tool-call', fields: { tool: 'computer_use', reasonKind: '' }, dedupeKey: 'k', throttleKey: 'k', isChild: false }
  assert.equal(resolveRule(compiled, signal).id, 'computer-control-call')

  const other = { kind: 'tool-call', fields: { tool: 'bash', reasonKind: '' }, dedupeKey: 'k2', throttleKey: 'k2', isChild: false }
  assert.equal(resolveRule(compiled, other), null)
})

test('会话销毁有 running / idle 两条规则，后者默认关闭', () => {
  const rules = compileRules(normalizeConfig({}).rules)
  const running = { kind: 'session-end', fields: { reasonKind: 'running', turn: '3' }, dedupeKey: 'k', throttleKey: 'k', isChild: false }
  const idle = { kind: 'session-end', fields: { reasonKind: 'idle' }, dedupeKey: 'k', throttleKey: 'k', isChild: false }
  assert.equal(resolveRule(rules, running).id, 'session-end')
  assert.equal(resolveRule(rules, running).enabled, true)
  assert.equal(resolveRule(rules, idle).id, 'session-end-idle')
  assert.equal(resolveRule(rules, idle).enabled, false)
})

test('turn-end 按 reasonKind 分派到完成 / 未完成 / 中断', () => {
  const rules = compileRules(normalizeConfig({}).rules)
  assert.equal(resolveRule(rules, signal('turn-end', { reasonKind: 'completed' })).id, 'turn-completed')
  assert.equal(resolveRule(rules, signal('turn-end', { reasonKind: 'error' })).id, 'turn-failed')
  assert.equal(resolveRule(rules, signal('turn-end', { reasonKind: 'blocked' })).id, 'turn-failed')
  assert.equal(resolveRule(rules, signal('turn-end', { reasonKind: 'max-tokens' })).id, 'turn-failed')
  assert.equal(resolveRule(rules, signal('turn-end', { reasonKind: 'aborted' })).id, 'turn-aborted')
  assert.equal(resolveRule(rules, signal('turn-end', { reasonKind: 'unknown' })), null)
})

test('没有任何规则命中时返回 null', () => {
  const rules = compileRules([{ id: 'only-approval', signal: 'approval', match: {} }])
  assert.equal(resolveRule(rules, signal('turn-end', { reasonKind: 'completed' })), null)
})

test('命中的规则即使被停用也照样"归属"，由调用方决定吞掉', () => {
  const rules = compileRules([
    { id: 'a', enabled: false, signal: 'approval', match: {}, title: 't', body: 'b', tag: 'a' },
    { id: 'b', enabled: true, signal: 'approval', match: {}, title: 't', body: 'b', tag: 'b' },
  ])
  assert.equal(resolveRule(rules, signal('approval', { tool: 'pwsh' })).id, 'a')
})

test('非法正则会警告并把规则标记为永不命中', () => {
  const warnings = []
  const rules = compileRules([{ id: 'broken', signal: 'approval', match: { toolName: '([' } }], (message) => warnings.push(message))
  assert.equal(rules[0].broken, true)
  assert.equal(matches(rules[0], signal('approval', { tool: 'anything' })), false)
  assert.ok(warnings.some((message) => message.includes('broken')))
})

test('未声明的约束等于通配', () => {
  const rules = compileRules([{ id: 'any', signal: 'session-end', match: {}, title: 't', body: 'b' }])
  assert.equal(matches(rules[0], signal('session-end')), true)
  assert.equal(matches(rules[0], signal('approval', { tool: 'x' })), false)
})

test('reasonKind 也接受裸字符串写法', () => {
  const rules = compileRules(normalizeConfig({ rules: [{ id: 'x', signal: 'turn-end', match: { reasonKind: 'completed' } }] }).rules)
  assert.equal(matches(rules[0], signal('turn-end', { reasonKind: 'completed' })), true)
  assert.equal(matches(rules[0], signal('turn-end', { reasonKind: 'error' })), false)
})
