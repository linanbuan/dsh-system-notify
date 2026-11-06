/**
 * 发送端（sink）：规则判定之后，「怎么把这条通知送到用户眼前」。
 *
 * 规则层只产出一种数据结构（composeNotification 的结果），sink 只认它。于是：
 *
 * - 想在 Windows 上弹系统通知，用 windows sink（Windows App SDK 原生助手）；
 * - 想先看流程通不通，用 log sink（写进 DSH 日志，零依赖）；
 * - 想彻底关掉发送，用 none。
 *
 * windows sink 失败（助手没构建、崩溃、超时）时按 sink.fallbackProvider 降级一次并只警告
 * 一次：一台机器上的一次失败不该让日志每 30 秒重复一遍同样的错误。
 *
 * send() 永远不抛异常，永远返回 { ok, code, message }。
 *
 * @module @local/dsh-system-notify/sinks
 */

import { NativeHelper } from './native.js'

/**
 * 日志发送端：把通知写进 DSH 日志。用于排障与无原生助手的机器。
 *
 * @param {{ info?: Function }} logger
 * @returns {object}
 */
export function createLogSink(logger) {
  return {
    name: 'log',
    status: () => ({ provider: 'log' }),
    /**
     * @param {object} notification
     * @returns {Promise<{ ok: boolean, code: string, message: string }>}
     */
    async send(notification) {
      try {
        logger.info?.('系统弹窗（log sink）：[' + notification.title + '] ' + notification.body)
        return { ok: true, code: 'LOGGED', message: '写进日志' }
      } catch (error) {
        return { ok: false, code: 'LOG_FAILED', message: String(error?.message ?? error) }
      }
    },
  }
}

/**
 * 空发送端：什么都不做，只统计。
 *
 * @returns {object}
 */
export function createNoneSink() {
  return {
    name: 'none',
    status: () => ({ provider: 'none' }),
    async send() {
      return { ok: true, code: 'SKIPPED', message: 'sink.provider = none' }
    },
  }
}

/**
 * Windows 发送端：经原生助手调用 Windows App SDK 的 AppNotificationManager。
 *
 * @param {{ rootDir: string, sinkConfig: object, logger: object }} options
 * @returns {object}
 */
export function createWindowsSink({ rootDir, sinkConfig, logger }) {
  const helper = new NativeHelper({ rootDir, sinkConfig, logger })
  return {
    name: 'windows',
    status: () => ({ provider: 'windows', helper: helper.status() }),
    /**
     * @param {object} notification
     * @returns {Promise<{ ok: boolean, code: string, message: string }>}
     */
    async send(notification) {
      try {
        return await helper.send(notification)
      } catch (error) {
        return { ok: false, code: 'SINK_THREW', message: String(error?.message ?? error) }
      }
    },
  }
}

/**
 * 按配置造一个发送端（含降级包装）。
 *
 * @param {{ rootDir: string, config: object, logger: object }} options
 * @returns {{ name: string, send: (notification: object) => Promise<object>, status: () => object }}
 */
export function createSink({ rootDir, config, logger }) {
  const sinkConfig = config.sink
  const make = (provider) => {
    if (provider === 'windows') return createWindowsSink({ rootDir, sinkConfig, logger })
    if (provider === 'log') return createLogSink(logger)
    return createNoneSink()
  }
  const primary = make(sinkConfig.provider)
  const fallbackProvider = sinkConfig.fallbackProvider
  const fallback = fallbackProvider !== sinkConfig.provider ? make(fallbackProvider) : null
  let degraded = false
  let lastResult = null

  return {
    name: primary.name,
    status() {
      return {
        provider: primary.name,
        degraded,
        fallback: fallback?.name ?? null,
        lastResult,
        detail: primary.status(),
      }
    },
    /**
     * 发一条通知；主发送端失败时降级一次。
     *
     * @param {object} notification
     * @returns {Promise<object>}
     */
    async send(notification) {
      const target = degraded && fallback !== null ? fallback : primary
      const result = await target.send(notification)
      lastResult = { at: Date.now(), ok: result.ok === true, code: result.code, message: result.message }
      if (result.ok !== true && degraded !== true && fallback !== null) {
        degraded = true
        logger.warn?.('系统弹窗：' + primary.name + ' 发送端不可用（' + result.code + '：' + result.message + '），本次及后续改用 ' + fallback.name + ' 发送端')
        const second = await fallback.send(notification)
        lastResult = { at: Date.now(), ok: second.ok === true, code: second.code, message: second.message }
        return { ...second, degraded: true, primaryFailure: result }
      }
      return result
    },
  }
}
