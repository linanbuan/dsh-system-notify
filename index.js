/**
 * 系统弹窗 (System notification) —— 宿主侧。
 *
 * 需求的原话是：DSH 目前不管是向用户要授权、任务在终端里跑、还是任务结束，都不会有任何
 * 提示或弹窗；这些提示要由 **agent 层检测** 后发出来，不是让模型自己决定。
 *
 * 因此这个插件刻意做成「不是 tool、不进 tools 列表、不改 system prompt」：
 *
 * - 它是一个纯观察者，挂在 DSH 运行时的既有事件上（session/event 的 approval/asked 与
 *   turn/end、session/disposed、agent/error 总线）。模型不输出任何东西，事件照样会到；
 *   模型输出什么，也影响不了这些事件；
 * - 监听器只读不写：不 append 事件、不改审批结果、不碰 agent 循环。cordis 的 emit 是
 *   「遇抛即停」，所以每个监听器都被 contain() 包住——这里出的任何错都不会传给别的订阅者；
 * - 检测（signals.js）、判定（rules.js + throttle.js + engine.js）、发送（sinks.js +
 *   native.js）三段互不知道对方的细节：规则是配置，发送端是可替换的实现。
 *
 * 运行时所有 IO（子进程、队列）都在 setImmediate 之后：事件回调里只做一次 Map 查表和
 * 一次入队，绝不阻塞 agent 循环。
 *
 * 诊断接口（挂载了 connection 服务时才有）：
 *
 *   POST /api/system-notify/status           → 配置摘要、规则、节流与发送端状态
 *   POST /api/system-notify/test             → 立刻发一条测试通知（绕过节流）
 *   POST /api/system-notify/throttle/reset   → 清空节流状态
 *
 * @module @local/dsh-system-notify
 */

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { normalizeConfig } from './lib/config.js'
import { compileRules } from './lib/rules.js'
import { Throttle } from './lib/throttle.js'
import { createEngine } from './lib/engine.js'
import { SignalBook } from './lib/signals.js'
import { createSink } from './lib/sinks.js'

/** Cordis 插件名（profile 里 - id: system-notify 的 name 指向本包）。 */
export const name = 'dsh-system-notify'

/** 本包根目录：native/ 与 package.json 都在它下面。 */
const ROOT = dirname(fileURLToPath(import.meta.url))

/** 诊断路由前缀。 */
const ROUTE_PREFIX = '/api/system-notify'

/**
 * 统一的 JSON 应答（形状与 DSH 自己的 /api 路由一致）。
 *
 * @param {any} payload
 * @param {number} [status]
 * @returns {Response}
 */
function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * 把一次观察/发送包进 contain：任何异常都只变成一条警告。
 *
 * cordis 的 emit 遇抛即停，监听器里的异常会饿死后面所有订阅者——包括 DSH 自己的持久化
 * 与遥测。这条规矩没有例外。
 *
 * @param {{ warn?: Function }} logger
 * @param {string} label
 * @param {() => void} step
 */
function contain(logger, label, step) {
  try {
    step()
  } catch (error) {
    logger.warn?.('系统弹窗：' + label + ' 处理失败（已忽略，不影响会话）：' + String(error?.message ?? error))
  }
}

/**
 * 挂载插件。
 *
 * @param {any} ctx - cordis 上下文。
 * @param {any} rawConfig - profile 里这一行的 config。
 */
export function apply(ctx, rawConfig) {
  const logger = ctx?.logger ?? console
  const warnings = []
  const config = normalizeConfig(rawConfig, (message) => warnings.push(message))
  for (const message of warnings) logger.warn?.('系统弹窗配置：' + message)

  const rules = compileRules(config.rules, (message) => logger.warn?.('系统弹窗配置：' + message))
  const throttle = new Throttle(config.throttle)
  const engine = createEngine({ config, rules, throttle, idFactory: () => randomUUID() })
  const book = new SignalBook({
    idFactory: () => randomUUID(),
    // 没有启用任何 tool-call 规则时，连工具调用信号都不造。
    trackToolCalls: rules.some((rule) => rule.signal === 'tool-call' && rule.enabled === true),
  })
  const sink = createSink({ rootDir: ROOT, config, logger })

  /**
   * 等待中的授权请求：key = 会话 id + 请求 id，value = { timer, controller, sessionId }。
   *
   * 授权事件一到就弹是错的：approval/asked 之后 approval/decided 往往几十毫秒就到
   * （用户本来就在界面前点了一下、或会话策略是 never 直接自动拒绝）。真正值得打扰的是
   * 「弹出来之后 N 毫秒还没人决定」——那时候 agent 是真的卡住了。所以这里先挂一个定时器，
   * decided 先到就撤掉，否则到点才发。
   */
  const pendingApprovals = new Map()

  const lifetime = new AbortController()

  /** 串行提交，收到窗口已显示的确认即可发送下一条。 */
  const queue = []
  let draining = false
  let dropped = 0
  let closed = false
  const counters = {
    signals: 0, enqueued: 0, sent: 0, topmost: 0, submitted: 0,
    logged: 0, muted: 0, failed: 0, dropped: 0, cancelled: 0, skipped: {},
  }
  let lastSent = null

  /**
   * 把一条通知排进发送队列。
   *
   * @param {object} notification
   * @param {string} ruleId
   * @param {AbortSignal} abort
   */
  function enqueue(notification, ruleId, abort) {
    if (closed) return
    if (queue.length >= config.limits.queueLimit) {
      const firstNormal = queue.findIndex(queued => queued.notification.urgency !== 'high')
      const discardIncoming = firstNormal === -1 && notification.urgency !== 'high'
      if (!discardIncoming) queue.splice(firstNormal === -1 ? 0 : firstNormal, 1)
      dropped += 1
      counters.dropped = dropped
      logger.warn?.('系统弹窗：发送队列已满（' + String(config.limits.queueLimit) + ' 条），优先保留紧急提醒')
      if (discardIncoming) return
    }
    const item = { notification, ruleId, abort }
    const before = notification.urgency === 'high'
      ? queue.findIndex(queued => queued.notification.urgency !== 'high') : -1
    if (before === -1) queue.push(item)
    else queue.splice(before, 0, item)
    counters.enqueued += 1
    if (!draining) {
      draining = true
      setImmediate(() => {
        void drain()
      })
    }
  }

  /** 顺序发送队列里的全部通知。 */
  async function drain() {
    try {
      while (queue.length > 0) {
        const item = queue.shift()
        if (item.abort.aborted) {
          counters.cancelled += 1
          continue
        }
        const result = await sink.send(item.notification, item.abort)
        if (result.code === 'CANCELLED') {
          counters.cancelled += 1
          continue
        }
        if (result.code === 'LOGGED' || result.fallbackCode === 'LOGGED') counters.logged += 1
        if (result.code === 'SKIPPED') counters.muted += 1
        if (!result.ok) counters.failed += 1
        else if (result.code === 'OK') {
          counters.sent += 1
          if (result.via === 'topmost') counters.topmost += 1
          else counters.submitted += 1
        }
        lastSent = { at: Date.now(), ruleId: item.ruleId, ok: result.ok === true,
          code: result.code, via: result.via, fallbackCode: result.fallbackCode }
      }
    } catch (error) {
      logger.warn?.('系统弹窗：发送循环异常：' + String(error?.message ?? error))
    } finally {
      draining = false
      if (queue.length > 0 && !closed) {
        draining = true
        setImmediate(() => {
          void drain()
        })
      }
    }
  }

  /**
   * 判定一份信号并按结论发送/记账。
   *
   * @param {object | null} signal
   * @param {AbortSignal} [abort]
   */
  function dispatch(signal, abort = lifetime.signal) {
    if (signal === null || signal === undefined) return
    counters.signals += 1
    const decision = engine.decide(signal)
    if (decision.action === 'notify') {
      enqueue(decision.notification, decision.rule.id, abort)
      return
    }
    counters.skipped[decision.reason] = (counters.skipped[decision.reason] ?? 0) + 1
  }

  /**
   * 授权请求的入口：按 scope.approvalGraceMs 决定「现在弹」还是「等一会儿再弹」。
   *
   * @param {object} signal
   */
  function scheduleApproval(signal) {
    const grace = config.scope.approvalGraceMs
    const key = JSON.stringify([signal.sessionId, signal.fields.requestId || signal.fields.callId])
    if (pendingApprovals.has(key)) return
    const controller = new AbortController()
    const pending = { controller, sessionId: signal.sessionId, timer: null }
    pendingApprovals.set(key, pending)
    const submit = () => {
      pending.timer = null
      dispatch(signal, controller.signal)
    }
    if (grace <= 0) return submit()
    pending.timer = setTimeout(() => contain(logger, 'approval', submit), grace)
    pending.timer.unref?.()
  }

  // 处理完授权或结束整轮时，撤销宽限期和等待空位的提醒，并关闭还在显示的授权卡片。
  function settleApproval(sessionId, requestId) {
    const cancel = (key, pending) => {
      if (pending.timer !== null) {
        clearTimeout(pending.timer)
        counters.cancelled += 1
      }
      pending.controller.abort()
      pendingApprovals.delete(key)
    }
    if (requestId !== undefined) {
      const key = JSON.stringify([sessionId, requestId])
      const pending = pendingApprovals.get(key)
      if (pending) cancel(key, pending)
      return
    }
    for (const [key, pending] of pendingApprovals) {
      if (pending.sessionId === sessionId) cancel(key, pending)
    }
  }

  /**
   * 处理一条会话事件。
   *
   * @param {any} session
   * @param {any} event
   */
  function onSessionEvent(session, event) {
    const type = event?.type
    if (
      type !== 'approval/asked' &&
      type !== 'approval/decided' &&
      type !== 'turn/start' &&
      type !== 'turn/end' &&
      type !== 'session/title' &&
      type !== 'tool/call'
    ) {
      return
    }
    if (type === 'approval/decided') {
      settleApproval(session?.id, event?.data?.id || event?.data?.callId || '')
      return
    }
    if (type === 'turn/end') settleApproval(session?.id)
    const signal = book.observe(session, event)
    if (signal === null) return
    if (signal.kind === 'approval') {
      scheduleApproval(signal)
      return
    }
    dispatch(signal)
  }

  // 在宿主层订阅所有会话。子会话的静默规则仍由信号层统一判定。
  const listeners = {
    'session/event': onSessionEvent,
    'session/disposed': session => {
      settleApproval(session?.id)
      dispatch(book.observeDisposed(session))
    },
    'agent/error': payload => dispatch(book.observeAgentError(payload)),
  }
  for (const [event, handle] of Object.entries(listeners)) {
    ctx.on(event, (...args) => {
      if (!closed) contain(logger, event, () => handle(...args))
    }, { global: true })
  }

  // 卸载时撤销待发通知、定时器与可见卡片。
  ctx.effect(
    () => () => {
      closed = true
      lifetime.abort()
      for (const pending of pendingApprovals.values()) {
        clearTimeout(pending.timer)
        pending.controller.abort()
      }
      pendingApprovals.clear()
      if (queue.length > 0) {
        logger.warn?.('系统弹窗：卸载时还有 ' + String(queue.length) + ' 条通知未发出，已放弃')
        queue.length = 0
      }
    },
    'dsh-system-notify: outbox',
  )

  const enabledRules = rules.filter((rule) => rule.enabled === true).map((rule) => rule.id)
  logger.info?.(
    '系统弹窗已挂载：发送端 ' +
      sink.name +
      '，启用规则 [' +
      (enabledRules.length > 0 ? enabledRules.join(', ') : '无') +
      ']，每分钟上限 ' +
      String(config.throttle.maxPerMinute) +
      ' 条' +
      (config.enabled ? '' : '（总开关已关闭）'),
  )

  /**
   * 诊断快照。
   *
   * @returns {object}
   */
  function snapshot() {
    return {
      ok: true,
      plugin: { name, module: 'host', root: ROOT },
      enabled: config.enabled,
      sink: sink.status(),
      throttle: { ...config.throttle, stats: throttle.stats() },
      scope: config.scope,
      limits: config.limits,
      rules: rules.map((rule) => ({
        id: rule.id,
        enabled: rule.enabled === true,
        signal: rule.signal,
        match: { toolName: rule.match.toolName, reasonKind: rule.match.reasonKind },
        urgency: rule.urgency,
        scenario: rule.scenario,
        title: rule.title,
        body: rule.body,
        broken: rule.broken === true,
      })),
      counters: { ...counters, skipped: { ...counters.skipped } },
      engine: engine.stats(),
      sessions: book.sessions.size,
      pendingApprovals: pendingApprovals.size,
      queued: queue.length,
      lastSent,
      warnings,
    }
  }

  // 诊断接口：connection 服务是可选依赖，缺了就只是没有 HTTP 面，插件照常工作。
  ctx.inject(['connection'], (scope) => {
    const routes = [
      {
        path: ROUTE_PREFIX + '/status',
        label: 'status route',
        fetch: async () => json(snapshot()),
      },
      {
        path: ROUTE_PREFIX + '/test',
        label: 'test route',
        fetch: async (request) => {
          let body = null
          try {
            body = await request.json()
          } catch {
            body = null
          }
          const fields = body !== null && typeof body === 'object' ? body : {}
          const ruleId = typeof fields.ruleId === 'string' ? fields.ruleId : ''
          const rule = ruleId === '' ? rules.find((item) => item.enabled === true) ?? rules[0] : rules.find((item) => item.id === ruleId)
          if (rule === undefined) return json({ ok: false, code: 'NO_RULE', message: '没有可用的规则，先检查配置' })
          const notification = {
            id: randomUUID(),
            title: typeof fields.title === 'string' && fields.title !== '' ? fields.title : '系统弹窗测试',
            body: typeof fields.body === 'string' && fields.body !== '' ? fields.body : '这是一条 DSH 提醒，点击置顶卡片即可关闭。',
            tag: rule.tag,
            urgency: rule.urgency,
            scenario: rule.scenario,
          }
          const result = await sink.send(notification, lifetime.signal)
          return json({ ok: result.ok === true, rule: rule.id, notification, result })
        },
      },
      {
        path: ROUTE_PREFIX + '/throttle/reset',
        label: 'throttle reset route',
        fetch: async () => {
          throttle.reset()
          counters.skipped = {}
          return json({ ok: true, throttle: throttle.stats() })
        },
      },
    ]
    for (const route of routes) {
      scope.effect(
        () =>
          scope.connection.fetch.register({
            path: route.path,
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: route.fetch,
          }),
        'dsh-system-notify: ' + route.label,
      )
    }
  })
}
