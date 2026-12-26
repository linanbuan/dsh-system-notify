import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLogSink, createNoneSink, createSink, createWindowsSink } from '../lib/sinks.js'
import { findHelpers, NativeHelper, parseLastJsonLine, toPayload } from '../lib/native.js'
import { normalizeConfig } from '../lib/config.js'

/** 收集日志的假 logger。 */
function loggerOf() {
  const lines = []
  return {
    lines,
    info: (message) => lines.push(['info', message]),
    warn: (message) => lines.push(['warn', message]),
    error: (message) => lines.push(['error', message]),
  }
}

const notification = {
  id: 'n1',
  title: '会话请求授权',
  body: 'pwsh 需要授权：danger-full-access · 修登录',
  tag: 'approval',
  urgency: 'high',
  scenario: 'urgent',
}

test('log sink 把通知写进日志并报成功', async () => {
  const logger = loggerOf()
  const sink = createLogSink(logger)
  const result = await sink.send(notification)
  assert.equal(result.ok, true)
  assert.equal(result.code, 'LOGGED')
  assert.ok(logger.lines[0][1].includes('会话请求授权'))
})

test('none sink 什么都不做但算成功', async () => {
  const result = await createNoneSink().send(notification)
  assert.equal(result.ok, true)
  assert.equal(result.code, 'SKIPPED')
})

test('windows sink 在助手缺失且不自动构建时失败，并被降级到 log', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-notify-'))
  const logger = loggerOf()
  const config = normalizeConfig({ sink: { provider: 'windows', autoBuild: false, fallbackProvider: 'log' } })
  const sink = createSink({ rootDir: root, config, logger })
  const result = await sink.send(notification)
  assert.equal(result.ok, false, '日志兜底不能计为发送成功')
  assert.equal(result.code, 'HELPER_MISSING')
  assert.equal(result.degraded, true)
  assert.equal(result.fallbackCode, 'LOGGED')
  assert.ok(logger.lines.some(([, message]) => message.includes('改用 log 发送端')))
  assert.equal(sink.status().degraded, true)
})

test('windows sink 不降级时如实报失败', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-notify-'))
  const logger = loggerOf()
  const config = normalizeConfig({ sink: { provider: 'windows', autoBuild: false, fallbackProvider: 'windows' } })
  const sink = createSink({ rootDir: root, config, logger })
  const result = await sink.send(notification)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'HELPER_MISSING')
  assert.equal(sink.status().degraded, false)
})

test('toPayload 只带助手认识的字段，且不写空图标', () => {
  const payload = toPayload(notification, normalizeConfig({}).sink)
  assert.equal(payload.appName, 'DeepSeek Harness')
  assert.equal(payload.group, 'dsh')
  assert.equal(payload.scenario, 'urgent')
  assert.deepEqual(payload.actions, [])
  assert.equal('appIconPath' in payload, false)
})

test('parseLastJsonLine 取最后一行合法 JSON，忽略噪音', () => {
  assert.deepEqual(parseLastJsonLine('building\n{"ok":true}\n'), { ok: true })
  assert.deepEqual(parseLastJsonLine('x\n{"ok":false,"code":"E"}\n'), { ok: false, code: 'E' })
  assert.equal(parseLastJsonLine(''), null)
  assert.equal(parseLastJsonLine('{"broken"'), null)
})

test('findHelpers 在 native/bin 下按 Release 优先找到 exe', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-notify-'))
  mkdirSync(join(root, 'native', 'bin', 'Debug', 'net8.0-windows'), { recursive: true })
  mkdirSync(join(root, 'native', 'bin', 'Release', 'net8.0-windows'), { recursive: true })
  writeFileSync(join(root, 'native', 'bin', 'Debug', 'net8.0-windows', 'dsh-notify.exe'), 'x')
  writeFileSync(join(root, 'native', 'bin', 'Release', 'net8.0-windows', 'dsh-notify.exe'), 'x')
  const found = findHelpers(root)
  assert.equal(found.length, 2)
  assert.ok(/Release/.test(found[0]))
})

test('sink.status 带上发送端细节，便于诊断路由', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-notify-'))
  const sink = createWindowsSink({ rootDir: root, sinkConfig: normalizeConfig({ sink: { autoBuild: false } }).sink, logger: loggerOf() })
  const status = sink.status()
  assert.equal(status.provider, 'windows')
  assert.equal(status.helper.located, null)
  assert.equal(status.helper.autoBuild, false)
})

test('助手暂时超时，下一次主动恢复，诊断仍保留上次失败原因', async (t) => {
  let attempts = 0
  t.mock.method(NativeHelper.prototype, 'send', async () => ++attempts === 1
    ? { ok: false, code: 'TIMEOUT' }
    : { ok: true, code: 'OK', via: 'topmost' })
  const sink = createSink({ rootDir: '.', config: normalizeConfig({}), logger: loggerOf() })
  assert.equal((await sink.send(notification)).fallbackCode, 'LOGGED')
  assert.equal((await sink.send(notification)).via, 'topmost')
  assert.equal(sink.status().degraded, false)
  assert.equal(sink.status().lastFailure.code, 'TIMEOUT')
  assert.equal(sink.status().lastResult.ok, true)
  assert.equal(attempts, 2)
})

test('置顶默认启用，可以关闭，每次独立分配 Windows 历史标记', () => {
  const payload = toPayload(notification, normalizeConfig({}).sink)
  assert.equal(payload.topmost, true)
  const next = toPayload({ ...notification, id: 'a1234567-0123-4256-9123-333344445555' },
    normalizeConfig({ sink: { topmost: false } }).sink)
  assert.equal(next.topmost, false)
  assert.equal(next.tag.length, 16)
  assert.notEqual(next.tag, payload.tag)
})

test('授权在等待卡片位置时已处理，不会再启动助手', async () => {
  const helper = new NativeHelper({ rootDir: '.', sinkConfig: normalizeConfig({}).sink })
  helper.ensure = async () => 'not-a-real-executable'
  let free
  const slot = new Promise(resolve => { free = resolve })
  helper.slots = new Map([[0, slot], [1, slot], [2, slot]])
  const controller = new AbortController()
  const waiting = helper.send(notification, controller.signal)
  await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  free()
  assert.equal((await waiting).code, 'CANCELLED')
})
