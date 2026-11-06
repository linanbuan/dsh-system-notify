import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeConfig, BUILTIN_RULES } from '../lib/config.js'

test('空配置得到完整的默认形状', () => {
  const config = normalizeConfig(undefined)
  assert.equal(config.enabled, true)
  assert.equal(config.sink.provider, 'windows')
  assert.equal(config.sink.fallbackProvider, 'log')
  assert.equal(config.sink.timeoutMs, 5000)
  assert.equal(config.throttle.maxPerMinute, 15)
  assert.equal(config.throttle.dedupeWindowMs, 8000)
  assert.equal(config.scope.includeChildSessions, false)
  assert.equal(config.limits.queueLimit, 32)
  assert.equal(config.rules.length, BUILTIN_RULES.length)
  assert.deepEqual(config.rules.map((rule) => rule.id), BUILTIN_RULES.map((rule) => rule.id))
})

test('默认规则表顺序：电脑操控必须排在通用授权之前', () => {
  const config = normalizeConfig({})
  const ids = config.rules.map((rule) => rule.id)
  assert.ok(ids.indexOf('computer-control') < ids.indexOf('approval'))
  assert.equal(config.rules.find((rule) => rule.id === 'turn-aborted').enabled, false)
  assert.equal(config.rules.find((rule) => rule.id === 'agent-error').enabled, false)
})

test('非法值就地退回默认并留下警告', () => {
  const warnings = []
  const config = normalizeConfig(
    {
      enabled: 'yes',
      sink: { provider: 'telegram', timeoutMs: 10, autoBuild: 'sure' },
      throttle: { maxPerMinute: 0, quietHours: { start: '25:99' } },
      limits: { maxBodyChars: 2 },
    },
    (message) => warnings.push(message),
  )
  assert.equal(config.enabled, true)
  assert.equal(config.sink.provider, 'windows')
  assert.equal(config.sink.timeoutMs, 500)
  assert.equal(config.sink.autoBuild, true)
  assert.equal(config.throttle.maxPerMinute, 1)
  assert.equal(config.throttle.quietHours.start, '')
  assert.equal(config.limits.maxBodyChars, 16)
  assert.ok(warnings.length >= 6)
  assert.ok(warnings.some((message) => message.includes('sink.provider')))
})

test('未知配置项被警告但不影响其它配置', () => {
  const warnings = []
  const config = normalizeConfig({ colours: 'blue', throttle: { minIntervalMs: 0 } }, (message) => warnings.push(message))
  assert.equal(config.throttle.minIntervalMs, 0)
  assert.ok(warnings.some((message) => message.includes('colours')))
})

test('规则归一化：缺 id 丢弃，重复 id 保留第一条', () => {
  const warnings = []
  const config = normalizeConfig(
    {
      rules: [
        { signal: 'approval' },
        { id: 'a', signal: 'approval', title: 'A' },
        { id: 'a', signal: 'approval', title: 'B' },
        { id: 'b', signal: 'nonsense', urgency: 'panic', scenario: 'x', match: { reasonKind: 'completed' } },
      ],
    },
    (message) => warnings.push(message),
  )
  assert.deepEqual(config.rules.map((rule) => rule.id), ['a', 'b'])
  assert.equal(config.rules[0].title, 'A')
  assert.equal(config.rules[1].signal, 'approval')
  assert.deepEqual(config.rules[1].match.reasonKind, ['completed'])
  assert.equal(config.rules[1].urgency, 'normal')
  assert.equal(config.rules[1].scenario, 'default')
  assert.ok(warnings.some((message) => message.includes('缺少 id')))
  assert.ok(warnings.some((message) => message.includes('id 重复')))
})

test('rules 不是数组时退回内置规则', () => {
  const warnings = []
  const config = normalizeConfig({ rules: { id: 'x' } }, (message) => warnings.push(message))
  assert.equal(config.rules.length, BUILTIN_RULES.length)
  assert.ok(warnings.some((message) => message.includes('rules 需要数组')))
})

test('tag 缺省时退用规则 id', () => {
  const config = normalizeConfig({ rules: [{ id: 'mine' }] })
  assert.equal(config.rules[0].tag, 'mine')
})
