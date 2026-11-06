import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import * as plugin from '../index.js'

/**
 * 真 cordis 上下文里的冒烟测试。
 *
 * 这个文件的存在理由：假 ctx 只能证明「插件调用了我以为的 API」，不能证明「真 cordis 上
 * 装得上、事件收得到、卸载后收得到停止」。有 @deepseek-ai/cordis 可解析时（装进 DSH
 * profile 之后就是这样），它在 npm test 里真跑；裸仓库里解析不到就整组跳过——跳过是
 * 明确的 skip，不是伪装成通过。
 *
 * 想在没有装依赖的仓库里跑它，把 DSH_CORDIS_PATH 指向一份能解析依赖的 cordis 目录：
 *
 *   DSH_CORDIS_PATH=<...>/node_modules/@deepseek-ai/cordis node --test test/cordis-integration.test.mjs
 */

/** 试着拿到 cordis 的 Context；拿不到就返回 null（整组测试跳过）。 */
async function loadContext() {
  const explicit = process.env.DSH_CORDIS_PATH
  if (typeof explicit === 'string' && explicit !== '') {
    const module = await import(pathToFileURL(join(explicit, 'lib', 'index.js')).href)
    return module.Context ?? module.default?.Context ?? null
  }
  try {
    const module = await import('@deepseek-ai/cordis')
    return module.Context ?? module.default?.Context ?? null
  } catch {
    return null
  }
}

const Context = await loadContext()
const skip = Context === null ? '没有可解析的 @deepseek-ai/cordis（设置 DSH_CORDIS_PATH 可强制运行）' : false

/** 造一个只收集日志的 logger。 */
function collect() {
  const lines = []
  return {
    lines,
    info: (message) => lines.push(['info', message]),
    warn: (message) => lines.push(['warn', message]),
    error: (message) => lines.push(['error', message]),
  }
}

/** 等异步发送队列排空。 */
function settle(ms = 120) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('真 cordis：装得上、收得到 session/event、卸载后不再发', { skip }, async () => {
  const logger = collect()
  const ctx = new Context()
  ctx.logger = logger
  const fiber = ctx.plugin(plugin, {
    sink: { provider: 'log' },
    throttle: { dedupeWindowMs: 0, minIntervalMs: 0, maxPerMinute: 60 },
    scope: { approvalGraceMs: 0 },
  })
  await fiber

  const session = { id: 'real-1', header: { cwd: 'D:\\projects\\demo', isSeeded: false } }
  ctx.emit('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  ctx.emit('session/event', session, { type: 'approval/asked', data: { id: 'r1', toolName: 'pwsh', reason: 'danger-full-access' } })
  await settle()
  const approval = logger.lines.find(([, message]) => message.includes('会话请求授权'))
  assert.ok(approval !== undefined, '真 cordis 上应当收到一条授权通知')
  assert.ok(approval[1].includes('pwsh'))

  ctx.emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await settle()
  assert.ok(logger.lines.some(([, message]) => message.includes('任务完成')))

  await fiber.dispose()
  const before = logger.lines.filter(([, message]) => message.includes('log sink')).length
  ctx.emit('session/event', session, { type: 'approval/asked', data: { id: 'r2', toolName: 'pwsh' } })
  await settle()
  const after = logger.lines.filter(([, message]) => message.includes('log sink')).length
  assert.equal(after, before, '卸载之后不该再有通知')
})

test('真 cordis：connection 缺失时插件照样挂上（诊断路由只是没有 HTTP 面）', { skip }, async () => {
  const logger = collect()
  const ctx = new Context()
  ctx.logger = logger
  const fiber = ctx.plugin(plugin, { sink: { provider: 'log' } })
  await fiber
  assert.ok(logger.lines.some(([, message]) => message.includes('系统弹窗已挂载')))
  await fiber.dispose()
})
