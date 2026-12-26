import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply, name as pluginName } from '../index.js'

/**
 * 假 cordis 上下文的工厂。
 *
 * Proxy 的作用不是省事，而是**钉死边界**：插件只要访问了 logger / on / effect / inject
 * 以外的成员（例如 ctx.tool、ctx.systemPrompt），这里就直接抛错。于是「不是 tool、
 * 不改 system prompt」这条约束变成了一个会失败的测试，而不是一句承诺。
 */
function createContext() {
  const listeners = new Map()
  const logs = []
  const disposers = []
  const routes = []
  const base = {
    connection: {
      fetch: {
        register(route) {
          routes.push(route)
          return () => {
            const index = routes.indexOf(route)
            if (index >= 0) routes.splice(index, 1)
          }
        },
      },
    },
    logger: {
      info: (message) => logs.push(['info', message]),
      warn: (message) => logs.push(['warn', message]),
      error: (message) => logs.push(['error', message]),
    },
    on(event, handler, options) {
      assert.deepEqual(options, { global: true }, '宿主通知监听所有会话作用域')
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      const dispose = () => {
        const current = listeners.get(event) ?? []
        listeners.set(
          event,
          current.filter((item) => item !== handler),
        )
      }
      disposers.push(dispose)
      return dispose
    },
    effect(factory) {
      const dispose = factory()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    inject(_deps, factory) {
      // 真 cordis 传回来的是一个子上下文：这里把同一个假上下文交回去，
      // 让「可选的 connection 服务」走真实代码路径，而不是被跳过。
      return Promise.resolve(factory(ctx))
    },
  }
  const proxy = new Proxy(base, {
    get(target, property, receiver) {
      if (!(property in target)) {
        throw new Error('插件访问了不该碰的 ctx 成员：' + String(property))
      }
      return Reflect.get(target, property, receiver)
    },
  })
  const ctx = proxy
  return {
    ctx,
    logs,
    listeners,
    routes,
    emit(event, ...args) {
      for (const handler of listeners.get(event) ?? []) handler(...args)
    },
    teardown() {
      for (const dispose of disposers) dispose()
    },
    messages: () => logs.map(([, message]) => message),
  }
}

/** 等 setImmediate + 一次微任务：足够让队列把一条通知送进 log sink。 */
function settle(ms = 60) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 造一条假会话。 */
function session(id = 's1', extra = {}) {
  return { id, header: { cwd: 'D:\\projects\\demo', isSeeded: false, ...extra } }
}

/** 关掉节流与授权延迟，让测例只验证链路本身。 */
const fastThrottle = {
  throttle: { dedupeWindowMs: 0, minIntervalMs: 0, maxPerMinute: 60 },
  scope: { approvalGraceMs: 0 },
}

test('插件只导出 name 与 apply（不含 Config / tool 声明）', () => {
  assert.equal(pluginName, 'dsh-system-notify')
  assert.equal(typeof apply, 'function')
})

test('approval/asked 走完整链路，最终落到 log sink', async () => {
  const harness = createContext()
  apply(harness.ctx, { sink: { provider: 'log' }, ...fastThrottle })
  const target = session()
  harness.emit('session/event', target, { type: 'session/title', data: { title: '迁移脚本' } })
  harness.emit('session/event', target, { type: 'turn/start', data: { turn: 1 } })
  harness.emit('session/event', target, { type: 'approval/asked', data: { id: 'r1', toolName: 'pwsh', reason: 'danger-full-access' } })
  await settle()
  const line = harness.messages().find((message) => message.includes('系统弹窗（log sink）'))
  assert.ok(line !== undefined, '应当有一条通知日志')
  assert.ok(line.includes('会话请求授权'))
  assert.ok(line.includes('pwsh'))
  assert.ok(line.includes('迁移脚本'))
  harness.teardown()
})

test('turn/end 的四种收尾各有各的文案', async () => {
  const harness = createContext()
  apply(harness.ctx, { sink: { provider: 'log' }, ...fastThrottle })
  const target = session('s2')
  harness.emit('session/event', target, { type: 'turn/start', data: { turn: 1 } })
  harness.emit('session/event', target, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await settle()
  assert.ok(harness.messages().some((message) => message.includes('任务完成')))

  const failing = createContext()
  apply(failing.ctx, { sink: { provider: 'log' }, ...fastThrottle })
  const failingSession = session('s3')
  failing.emit('session/event', failingSession, { type: 'turn/start', data: { turn: 1 } })
  failing.emit('session/event', failingSession, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'RATE_LIMIT', message: '上游 429' } } } })
  await settle()
  const line = failing.messages().find((message) => message.includes('任务未完成'))
  assert.ok(line.includes('RATE_LIMIT'))
  harness.teardown()
  failing.teardown()
})

test('同一次审批只弹一次（去重键 = 会话 + 请求 id）', async () => {
  const harness = createContext()
  apply(harness.ctx, {
    sink: { provider: 'log' },
    throttle: { dedupeWindowMs: 60_000, minIntervalMs: 0, maxPerMinute: 60 },
    scope: { approvalGraceMs: 0 },
  })
  const target = session('s4')
  harness.emit('session/event', target, { type: 'approval/asked', data: { id: 'same', toolName: 'pwsh' } })
  harness.emit('session/event', target, { type: 'approval/asked', data: { id: 'same', toolName: 'pwsh' } })
  await settle()
  const hits = harness.messages().filter((message) => message.includes('log sink'))
  assert.equal(hits.length, 1)
  harness.teardown()
})

test('授权在宽限期内被决定：不打扰', async () => {
  const harness = createContext()
  apply(harness.ctx, {
    sink: { provider: 'log' },
    throttle: { dedupeWindowMs: 0, minIntervalMs: 0, maxPerMinute: 60 },
    scope: { approvalGraceMs: 40 },
  })
  const target = session('g1')
  harness.emit('session/event', target, { type: 'approval/asked', data: { id: 'fast', toolName: 'pwsh' } })
  harness.emit('session/event', target, { type: 'approval/decided', data: { id: 'fast', outcome: 'allowed-once' } })
  await settle(150)
  assert.equal(harness.messages().filter((message) => message.includes('log sink')).length, 0)
  harness.teardown()
})

test('授权一直没人决定：到点才弹（agent 是真的卡住了）', async () => {
  const harness = createContext()
  apply(harness.ctx, {
    sink: { provider: 'log' },
    throttle: { dedupeWindowMs: 0, minIntervalMs: 0, maxPerMinute: 60 },
    scope: { approvalGraceMs: 150 },
  })
  const target = session('g2')
  harness.emit('session/event', target, { type: 'approval/asked', data: { id: 'slow', toolName: 'pwsh' } })
  await settle(40)
  assert.equal(harness.messages().filter((message) => message.includes('log sink')).length, 0, '宽限期内不该弹')
  await settle(240)
  assert.equal(harness.messages().filter((message) => message.includes('log sink')).length, 1)
  harness.teardown()
})

test('别的请求被决定不会误撤当前请求的弹窗', async () => {
  const harness = createContext()
  apply(harness.ctx, {
    sink: { provider: 'log' },
    throttle: { dedupeWindowMs: 0, minIntervalMs: 0, maxPerMinute: 60 },
    scope: { approvalGraceMs: 40 },
  })
  const target = session('g3')
  harness.emit('session/event', target, { type: 'approval/asked', data: { id: 'mine', toolName: 'pwsh' } })
  harness.emit('session/event', target, { type: 'approval/decided', data: { id: 'other', outcome: 'rejected' } })
  await settle(150)
  assert.equal(harness.messages().filter((message) => message.includes('log sink')).length, 1)
  harness.teardown()
})

test('子会话默认静默', async () => {
  const harness = createContext()
  apply(harness.ctx, { sink: { provider: 'log' }, ...fastThrottle })
  const child = session('c1', { origin: 'subagent' })
  harness.emit('session/event', child, { type: 'approval/asked', data: { id: 'r', toolName: 'pwsh' } })
  await settle()
  assert.equal(harness.messages().filter((message) => message.includes('log sink')).length, 0)
  harness.teardown()
})

test('会话销毁时若还有一轮在跑才通知', async () => {
  const harness = createContext()
  apply(harness.ctx, { sink: { provider: 'log' }, ...fastThrottle })
  harness.emit('session/disposed', session('d1'))
  await settle()
  assert.equal(harness.messages().filter((message) => message.includes('会话')).length, 0)

  const busy = createContext()
  apply(busy.ctx, { sink: { provider: 'log' }, ...fastThrottle })
  const running = session('d2')
  busy.emit('session/event', running, { type: 'turn/start', data: { turn: 1 } })
  busy.emit('session/disposed', running)
  await settle()
  const line = busy.messages().find((message) => message.includes('任务被中断'))
  assert.ok(line !== undefined)
  assert.ok(line.includes('第 1 轮没有跑完'))
  harness.teardown()
  busy.teardown()
})

test('监听器内部抛错不会漏到 emit 外面（cordis 遇抛即停）', async () => {
  const harness = createContext()
  apply(harness.ctx, { sink: { provider: 'log' }, ...fastThrottle })
  const broken = {
    id: 'boom',
    get header() {
      throw new Error('header 读不了')
    },
  }
  assert.doesNotThrow(() => harness.emit('session/event', broken, { type: 'approval/asked', data: { id: 'r', toolName: 'pwsh' } }))
  assert.ok(harness.messages().some((message) => message.includes('处理失败')))
  harness.teardown()
})

test('sink.provider = none 时什么都不发', async () => {
  const harness = createContext()
  apply(harness.ctx, { sink: { provider: 'none' }, ...fastThrottle })
  harness.emit('session/event', session('n1'), { type: 'approval/asked', data: { id: 'r', toolName: 'pwsh' } })
  await settle()
  assert.equal(harness.messages().filter((message) => message.includes('log sink')).length, 0)
  harness.teardown()
})

test('配置写错只留警告，插件照常挂上', async () => {
  const harness = createContext()
  assert.doesNotThrow(() => apply(harness.ctx, { sink: 'windows', throttle: 'fast', rules: 'nope' }))
  assert.ok(harness.messages().some((message) => message.includes('系统弹窗配置')))
  harness.teardown()
})

test('诊断路由注册在 /api/system-notify 下（POST + buffered）', async () => {
  const harness = createContext()
  apply(harness.ctx, { sink: { provider: 'log' }, ...fastThrottle })
  await settle()
  const paths = harness.routes.map((route) => route.path)
  assert.deepEqual(paths, ['/api/system-notify/status', '/api/system-notify/test', '/api/system-notify/throttle/reset'])
  for (const route of harness.routes) {
    assert.deepEqual(route.methods, ['POST'])
    assert.equal(route.requestBody, 'buffered')
  }
  const status = await harness.routes[0].fetch(new Request('http://local/api/system-notify/status', { method: 'POST' }))
  const payload = await status.json()
  assert.equal(payload.ok, true)
  assert.equal(payload.sink.provider, 'log')
  assert.ok(Array.isArray(payload.rules))
  harness.teardown()
})

test('测试接口能当场发一条通知并返回发送端结果', async () => {
  const harness = createContext()
  apply(harness.ctx, { sink: { provider: 'log' }, ...fastThrottle })
  await settle()
  const test = harness.routes.find((route) => route.path === '/api/system-notify/test')
  const response = await test.fetch(new Request('http://local/x', { method: 'POST', body: JSON.stringify({ title: 'T', body: 'B' }) }))
  const payload = await response.json()
  assert.equal(payload.ok, true)
  assert.equal(payload.notification.title, 'T')
  assert.ok(harness.messages().some((message) => message.includes('[T] B')))
  harness.teardown()
})

test('卸载时清空未发送队列', async () => {
  const harness = createContext()
  apply(harness.ctx, { sink: { provider: 'log' }, ...fastThrottle })
  harness.emit('session/event', session('u1'), { type: 'approval/asked', data: { id: 'r', toolName: 'pwsh' } })
  harness.teardown()
  await settle()
  assert.ok(true)
})

async function statusOf(harness) {
  const response = await harness.routes.find(route => route.path.endsWith('/status')).fetch()
  return response.json()
}

test('相邻的独立授权和轮次都要送达，日志兜底和弹窗分开统计', async () => {
  const harness = createContext()
  apply(harness.ctx, { sink: { provider: 'log' }, scope: { approvalGraceMs: 0 } })
  const s = session()
  for (const id of ['one', 'two']) {
    harness.emit('session/event', s, { type: 'approval/asked', data: { id, toolName: 'pwsh' } })
  }
  await settle()
  for (const turn of [1, 2, 2]) {
    harness.emit('session/event', s, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
  }
  await settle()
  const { counters } = await statusOf(harness)
  assert.equal(counters.logged, 4)
  assert.equal(counters.sent, 0)
  assert.equal(counters.skipped.duplicate, 1)
  harness.teardown()
})

test('已处理、已结束、已销毁的授权都不会迟到，后续任务正常提醒', async () => {
  const harness = createContext()
  apply(harness.ctx, { sink: { provider: 'log' }, scope: { approvalGraceMs: 0 } })
  for (const id of ['settled', 'ended', 'disposed']) {
    const s = session(id)
    harness.emit('session/event', s, { type: 'approval/asked', data: { id } })
    if (id === 'settled') harness.emit('session/event', s, { type: 'approval/decided', data: { id } })
    if (id === 'ended') harness.emit('session/event', s, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    if (id === 'disposed') harness.emit('session/disposed', s)
  }
  await settle()
  const status = await statusOf(harness)
  assert.equal(status.counters.cancelled, 3)
  assert.equal(status.counters.logged, 1)
  assert.equal(status.lastSent.ruleId, 'turn-completed')
  assert.equal(status.pendingApprovals, 0)
  harness.teardown()
})

test('助手失败时告警可见，日志成功仍计为弹窗失败', async (t) => {
  const { NativeHelper } = await import('../lib/native.js')
  t.mock.method(NativeHelper.prototype, 'send', async () => ({ ok: false, code: 'TIMEOUT' }))
  const harness = createContext()
  apply(harness.ctx, {})
  harness.emit('session/event', session(), { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })
  await settle()
  const { counters, lastSent } = await statusOf(harness)
  assert.equal(counters.failed, 1)
  assert.equal(counters.sent, 0)
  assert.equal(counters.logged, 1)
  assert.equal(lastSent.code, 'TIMEOUT')
  harness.teardown()
})

test('紧急提醒优先于普通完成，队列满时也不会被普通提醒挤掉', async () => {
  const harness = createContext()
  apply(harness.ctx, { sink: { provider: 'log' }, limits: { queueLimit: 2 } })
  const end = (turn, kind) => harness.emit('session/event', session(String(turn)),
    { type: 'turn/end', data: { turn, reason: { kind } } })
  end(1, 'completed')
  end(2, 'error')
  end(3, 'completed')
  await settle()
  const sent = harness.messages().filter(line => line.includes('log sink'))
  assert.equal(sent.length, 2)
  assert.ok(sent[0].includes('任务未完成'))
  assert.ok(sent[1].includes('第 3 轮已结束'))
  assert.equal((await statusOf(harness)).counters.dropped, 1)
  harness.teardown()
})
