/**
 * 节流：去重、最小间隔、每分钟上限、静音时段。
 *
 * 这是「规则判定通过之后、真正发送之前」的唯一一道闸门。它**有状态**，所以时钟从外面
 * 注入（constructor 的第二个参数），单测里可以把一分钟压成零毫秒。
 *
 * 四道闸门按代价从低到高排列，命中即拒绝，拒绝原因会记进统计里，方便在
 * /api/system-notify/status 上看清「到底是关掉了，还是被节流压掉了」：
 *
 * - duplicate  同一个 dedupeKey 在 dedupeWindowMs 内重复出现（同一次审批、同一轮结束）；
 * - interval   同一个 throttleKey 距上次成功发送不足 minIntervalMs；
 * - rate       全局滑动窗口内已经发满 maxPerMinute 条；
 * - quiet      落在静音时段内（allowHighSeverity 为真时高优先级仍放行）。
 *
 * 被拒绝的信号**不会**占用名额：只有放行的那一次才写进状态。
 *
 * @module @local/dsh-system-notify/throttle
 */

/** 全局滑动窗口长度：一分钟。 */
const WINDOW_MS = 60_000

/** 去重表 / 间隔表的软上限，超过就先做一次惰性清理。 */
const TABLE_SOFT_LIMIT = 512

/**
 * 判断一个时间点是否落在静音时段里。
 *
 * 支持跨零点（例如 22:00-07:00）：start > end 时区间是「两段」的并集。
 * 任一端点为空即视为未启用静音时段。
 *
 * @param {number} now - 毫秒时间戳。
 * @param {string} start - HH:mm。
 * @param {string} end - HH:mm。
 * @returns {boolean}
 */
export function inQuietHours(now, start, end) {
  if (typeof start !== 'string' || typeof end !== 'string' || start === '' || end === '') return false
  const minutes = parseClock(start)
  const until = parseClock(end)
  if (minutes === null || until === null) return false
  const date = new Date(now)
  const current = date.getHours() * 60 + date.getMinutes()
  if (minutes === until) return false
  if (minutes < until) return current >= minutes && current < until
  return current >= minutes || current < until
}

/**
 * 把 HH:mm 解析成当日分钟数。
 *
 * @param {string} value
 * @returns {number | null}
 */
function parseClock(value) {
  const matched = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value)
  if (matched === null) return null
  return Number(matched[1]) * 60 + Number(matched[2])
}

/**
 * 节流器。
 */
export class Throttle {
  /** dedupeKey → 上次放行时间。 */
  dedupe = new Map()

  /** throttleKey → 上次放行时间。 */
  lastByKey = new Map()

  /** 全局滑动窗口（最近一分钟内放行的时间戳，升序）。 */
  window = []

  /** 拒绝计数：{ duplicate, interval, rate, quiet }。 */
  suppressed = { duplicate: 0, interval: 0, rate: 0, quiet: 0 }

  /** 放行计数。 */
  allowed = 0

  /**
   * @param {object} [options]
   * @param {number} [options.dedupeWindowMs]
   * @param {number} [options.minIntervalMs]
   * @param {number} [options.maxPerMinute]
   * @param {{ start?: string, end?: string, allowHighSeverity?: boolean }} [options.quietHours]
   * @param {() => number} [clock] - 毫秒时钟，默认 Date.now。
   */
  constructor(options = {}, clock = Date.now) {
    this.options = {
      dedupeWindowMs: Number(options.dedupeWindowMs) >= 0 ? Number(options.dedupeWindowMs) : 8000,
      minIntervalMs: Number(options.minIntervalMs) >= 0 ? Number(options.minIntervalMs) : 1000,
      maxPerMinute: Number(options.maxPerMinute) > 0 ? Number(options.maxPerMinute) : 15,
      quietHours: {
        start: typeof options.quietHours?.start === 'string' ? options.quietHours.start : '',
        end: typeof options.quietHours?.end === 'string' ? options.quietHours.end : '',
        allowHighSeverity: options.quietHours?.allowHighSeverity === true,
      },
    }
    this.clock = typeof clock === 'function' ? clock : Date.now
  }

  /**
   * 过闸门。放行时**就地记账**，所以调用方只该在真要发送时调用它。
   *
   * @param {{ dedupeKey?: string, throttleKey?: string, urgency?: string, intervalMs?: number }} grant
   *   intervalMs 覆盖全局 minIntervalMs：规则级冷却（例如「同一会话的电脑操控每 5 分钟
   *   最多提醒一次」）走这里，而不是给每条规则再造一套计时器。
   * @returns {{ allow: boolean, reason: string }} reason 在放行时为 'ok'。
   */
  check(grant = {}) {
    const now = this.clock()
    const dedupeKey = typeof grant.dedupeKey === 'string' ? grant.dedupeKey : ''
    const throttleKey = typeof grant.throttleKey === 'string' && grant.throttleKey !== '' ? grant.throttleKey : dedupeKey
    const quiet = this.options.quietHours
    const urgent = grant.urgency === 'high'

    if (inQuietHours(now, quiet.start, quiet.end) && !(quiet.allowHighSeverity && urgent)) {
      this.suppressed.quiet += 1
      return { allow: false, reason: 'quiet' }
    }
    if (dedupeKey !== '') {
      const last = this.dedupe.get(dedupeKey)
      if (last !== undefined && now - last < this.options.dedupeWindowMs) {
        this.suppressed.duplicate += 1
        return { allow: false, reason: 'duplicate' }
      }
    }
    const intervalMs =
      typeof grant.intervalMs === 'number' && Number.isFinite(grant.intervalMs) && grant.intervalMs >= 0
        ? grant.intervalMs
        : this.options.minIntervalMs
    const lastOfKey = this.lastByKey.get(throttleKey)
    if (lastOfKey !== undefined && now - lastOfKey < intervalMs) {
      this.suppressed.interval += 1
      return { allow: false, reason: 'interval' }
    }
    this.pruneWindow(now)
    if (this.window.length >= this.options.maxPerMinute) {
      this.suppressed.rate += 1
      return { allow: false, reason: 'rate' }
    }

    if (dedupeKey !== '') this.dedupe.set(dedupeKey, now)
    this.lastByKey.set(throttleKey, now)
    this.window.push(now)
    this.allowed += 1
    this.compact(now)
    return { allow: true, reason: 'ok' }
  }

  /**
   * 丢掉一分钟以前的窗口条目。
   *
   * @param {number} now
   */
  pruneWindow(now) {
    while (this.window.length > 0 && now - this.window[0] >= WINDOW_MS) this.window.shift()
  }

  /**
   * 惰性清理两张表，避免长期运行后把每条会话的每个轮次都留在内存里。
   *
   * @param {number} now
   */
  compact(now) {
    const horizon = Math.max(this.options.dedupeWindowMs, this.options.minIntervalMs, 60_000)
    if (this.dedupe.size > TABLE_SOFT_LIMIT) {
      for (const [key, at] of this.dedupe) {
        if (now - at >= horizon) this.dedupe.delete(key)
      }
    }
    if (this.lastByKey.size > TABLE_SOFT_LIMIT) {
      for (const [key, at] of this.lastByKey) {
        if (now - at >= horizon) this.lastByKey.delete(key)
      }
    }
  }

  /**
   * 统计快照（给诊断路由用）。
   *
   * @returns {{ allowed: number, suppressed: { duplicate: number, interval: number, rate: number, quiet: number }, dedupeKeys: number, throttleKeys: number }}
   */
  stats() {
    return {
      allowed: this.allowed,
      suppressed: { ...this.suppressed },
      dedupeKeys: this.dedupe.size,
      throttleKeys: this.lastByKey.size,
    }
  }

  /** 清空全部状态（测试与「恢复默认」用）。 */
  reset() {
    this.dedupe.clear()
    this.lastByKey.clear()
    this.window = []
    this.suppressed = { duplicate: 0, interval: 0, rate: 0, quiet: 0 }
    this.allowed = 0
  }
}
