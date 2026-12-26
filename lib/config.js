/**
 * 配置的归一化与默认值。
 *
 * 插件不依赖任何第三方包（profile 里的 link: 包解析不到 DSH 自己的依赖树），所以这里是
 * 手写的校验：把 YAML / JSON 里读出来的任意值收拢成一份形状固定、范围受限的配置，并对
 * 每一处「看不懂就退回默认值」的地方留一条可读的警告。
 *
 * 归一化只做「把值放在正确的位置、把越界值夹回范围」，不做业务判断——规则匹配在 rules.js，
 * 节流在 throttle.js，拼装文案在 format.js。三者都不读写文件，于是都能脱离 DSH 直接单测。
 *
 * @module @local/dsh-system-notify/config
 */

/** 检测点（信号）种类：运行时事件的分类，不是文案分类。 */
export const SIGNAL_KINDS = Object.freeze(['approval', 'tool-call', 'turn-end', 'session-end', 'agent-error'])

/** Windows 通知的紧急程度。 */
export const URGENCIES = Object.freeze(['low', 'normal', 'high'])

/** Windows App SDK 的通知场景（AppNotificationScenario）。 */
export const SCENARIOS = Object.freeze(['default', 'urgent', 'reminder', 'alarm'])

/** 发送端（sink）实现。 */
export const PROVIDERS = Object.freeze(['windows', 'log', 'none'])

/**
 * 内置规则。顺序即优先级：第一条命中的启用规则决定这条通知的文案与开关。
 *
 * 检测点是「事件类」（approval / turn-end / session-end / agent-error）；「电脑操控请求」
 * 不是独立事件，而是 approval 里的一个 toolName 子类——所以它必须排在通用的 approval
 * 之前，否则永远轮不到它。
 *
 * @type {ReadonlyArray<object>}
 */
export const BUILTIN_RULES = Object.freeze([
  Object.freeze({
    id: 'computer-control',
    enabled: true,
    signal: 'approval',
    match: { toolName: 'computer|cua|opencu|screen|mouse|keyboard' },
    urgency: 'high',
    scenario: 'urgent',
    title: '电脑操控请求',
    body: '{tool} 请求操控权限{reasonText} · {session}',
    tag: 'computer-control',
  }),
  Object.freeze({
    id: 'approval',
    enabled: true,
    signal: 'approval',
    match: {},
    urgency: 'high',
    scenario: 'urgent',
    title: '会话请求授权',
    body: '{tool} 需要授权{reasonText} · {session}',
    tag: 'approval',
  }),
  Object.freeze({
    /*
     * 电脑操控的**真正**检测点。
     *
     * 运行时调研（docs/research/runtime-hooks.md）确认：OpenCU 那套电脑操控不经过 DSH 的
     * 审批服务（源码对 ctx.approval 零引用，自带 app-approvals.mjs），所以上面的 approval
     * 规则抓不到它。tools/pre-execute 中间件载荷更好，但要 return next() 才能不打断调用，
     * 一个"只读观察者"没有理由插进那条链——于是挂在 tool/call 这个纯事件上。
     *
     * cooldownMs 让同一会话里连续几十次 computer_use 只提醒一次，而不是变成刷屏器。
     */
    id: 'computer-control-call',
    enabled: true,
    signal: 'tool-call',
    match: { toolName: 'computer|cua|opencu|screen|mouse|keyboard' },
    urgency: 'high',
    scenario: 'urgent',
    title: '电脑操控开始',
    body: '{tool} 正在操控这台电脑 · {session}',
    tag: 'control-call',
    cooldownMs: 300000,
  }),
  Object.freeze({
    id: 'turn-completed',
    enabled: true,
    signal: 'turn-end',
    match: { reasonKind: ['completed'] },
    urgency: 'normal',
    scenario: 'default',
    title: '任务完成',
    body: '{session} 第 {turn} 轮已结束',
    tag: 'turn-completed',
  }),
  Object.freeze({
    id: 'turn-failed',
    enabled: true,
    signal: 'turn-end',
    match: { reasonKind: ['error', 'blocked', 'max-tokens'] },
    urgency: 'high',
    scenario: 'urgent',
    title: '任务未完成',
    body: '{session} 第 {turn} 轮：{outcomeText}',
    tag: 'turn-failed',
  }),
  Object.freeze({
    id: 'turn-aborted',
    enabled: false,
    signal: 'turn-end',
    match: { reasonKind: ['aborted'] },
    urgency: 'normal',
    scenario: 'default',
    title: '任务已中断',
    body: '{session} 第 {turn} 轮被中断',
    tag: 'turn-aborted',
  }),
  Object.freeze({
    /*
     * 会话销毁且当时还有一轮在跑：这是"任务被打断"里最值得知道的一种。
     *
     * 注意 session/disposed 的真实含义（运行时调研 §6）：关会话标签、归档、子会话结束都
     * **不**触发它，只有关主窗口（≈退出程序）与插件重载时成批到达。所以文案说的是"会话
     * 被销毁、那一轮没跑完"，而不是"你关掉了会话"。
     */
    id: 'session-end',
    enabled: true,
    signal: 'session-end',
    match: { reasonKind: ['running'] },
    urgency: 'high',
    scenario: 'urgent',
    title: '任务被中断',
    body: '{session} 第 {turn} 轮没有跑完（会话已销毁）',
    tag: 'session-end',
  }),
  Object.freeze({
    id: 'session-end-idle',
    enabled: false,
    signal: 'session-end',
    match: { reasonKind: ['idle'] },
    urgency: 'low',
    scenario: 'default',
    title: '会话已结束',
    body: '{session} 的会话已销毁',
    tag: 'session-end-idle',
  }),
  Object.freeze({
    id: 'agent-error',
    enabled: false,
    signal: 'agent-error',
    match: {},
    urgency: 'high',
    scenario: 'urgent',
    title: '运行错误',
    body: '{session}：{error}',
    tag: 'agent-error',
  }),
])

/**
 * 判断一个值是否是普通记录（排除 null、数组与类实例）。
 *
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 复制一份内置规则的深拷贝，供「用户没写 rules」时使用。
 *
 * @returns {Array<object>}
 */
function builtinRules() {
  return BUILTIN_RULES.map((rule) => ({ ...rule, match: { ...rule.match } }))
}

/**
 * 取一个布尔值，非布尔就地退回默认值并报警。
 *
 * @param {any} value
 * @param {boolean} fallback
 * @param {string} label
 * @param {(message: string) => void} warn
 * @returns {boolean}
 */
function toBoolean(value, fallback, label, warn) {
  if (value === undefined) return fallback
  if (typeof value === 'boolean') return value
  warn('配置项 "' + label + '" 需要布尔值，收到 ' + JSON.stringify(value) + '，已退回 ' + String(fallback))
  return fallback
}

/**
 * 取一个数字并夹在区间内（含边界），非法值退回默认值。
 *
 * @param {any} value
 * @param {number} fallback
 * @param {{ min?: number, max?: number, integer?: boolean }} bounds
 * @param {string} label
 * @param {(message: string) => void} warn
 * @returns {number}
 */
function toNumber(value, fallback, bounds, label, warn) {
  if (value === undefined) return fallback
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof number !== 'number' || !Number.isFinite(number)) {
    warn('配置项 "' + label + '" 需要数字，收到 ' + JSON.stringify(value) + '，已退回 ' + String(fallback))
    return fallback
  }
  let result = bounds.integer === true ? Math.round(number) : number
  if (bounds.min !== undefined && result < bounds.min) {
    warn('配置项 "' + label + '" 不能小于 ' + String(bounds.min) + '，已夹到 ' + String(bounds.min))
    result = bounds.min
  }
  if (bounds.max !== undefined && result > bounds.max) {
    warn('配置项 "' + label + '" 不能大于 ' + String(bounds.max) + '，已夹到 ' + String(bounds.max))
    result = bounds.max
  }
  return result
}

/**
 * 取一个字符串，去掉首尾空白；非字符串退回默认值。
 *
 * @param {any} value
 * @param {string} fallback
 * @param {string} label
 * @param {(message: string) => void} warn
 * @returns {string}
 */
function toString(value, fallback, label, warn) {
  if (value === undefined) return fallback
  if (typeof value === 'string') return value.trim()
  warn('配置项 "' + label + '" 需要字符串，收到 ' + JSON.stringify(value) + '，已退回默认值')
  return fallback
}

/**
 * 取一个枚举值，不在表里就退回默认值。
 *
 * @param {any} value
 * @param {readonly string[]} allowed
 * @param {string} fallback
 * @param {string} label
 * @param {(message: string) => void} warn
 * @returns {string}
 */
function toEnum(value, allowed, fallback, label, warn) {
  if (value === undefined) return fallback
  const text = typeof value === 'string' ? value.trim().toLowerCase() : value
  if (allowed.includes(text)) return text
  warn('配置项 "' + label + '" 只能是 ' + allowed.join(' / ') + '，收到 ' + JSON.stringify(value) + '，已退回 ' + fallback)
  return fallback
}

/**
 * 归一化静音时段的一个端点：HH:mm（24 小时制）或空串（表示不启用）。
 *
 * @param {any} value
 * @param {(message: string) => void} warn
 * @param {string} label
 * @returns {string}
 */
function normalizeClock(value, warn, label) {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value !== 'string') {
    warn('配置项 "' + label + '" 需要 HH:mm 字符串，已忽略')
    return ''
  }
  const text = value.trim()
  const matched = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text)
  if (matched === null) {
    warn('配置项 "' + label + '" 需要 HH:mm（00:00-23:59），收到 ' + JSON.stringify(value) + '，已忽略')
    return ''
  }
  return text
}

/**
 * 归一化一条规则。没有 id 的规则直接丢弃（它既无法被定位，也无法被单独停用）。
 *
 * @param {any} rule
 * @param {number} index
 * @param {(message: string) => void} warn
 * @returns {object | null}
 */
function normalizeRule(rule, index, warn) {
  if (!isPlainObject(rule)) {
    warn('rules[' + String(index) + '] 不是对象，已丢弃')
    return null
  }
  const id = typeof rule.id === 'string' ? rule.id.trim() : ''
  if (id === '') {
    warn('rules[' + String(index) + '] 缺少 id，已丢弃')
    return null
  }
  const signal = toEnum(rule.signal, SIGNAL_KINDS, 'approval', 'rules[' + String(index) + '].signal', warn)
  const match = isPlainObject(rule.match) ? rule.match : {}
  const toolName = typeof match.toolName === 'string' && match.toolName.trim() !== '' ? match.toolName.trim() : null
  let reasonKind = null
  if (match.reasonKind !== undefined) {
    const list = Array.isArray(match.reasonKind) ? match.reasonKind : [match.reasonKind]
    const kinds = list.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
    reasonKind = kinds.length > 0 ? kinds : null
  }
  return {
    id,
    enabled: toBoolean(rule.enabled, true, 'rules[' + String(index) + '].enabled', warn),
    signal,
    match: { toolName, reasonKind },
    urgency: toEnum(rule.urgency, URGENCIES, 'normal', 'rules[' + String(index) + '].urgency', warn),
    scenario: toEnum(rule.scenario, SCENARIOS, 'default', 'rules[' + String(index) + '].scenario', warn),
    title: toString(rule.title, 'DSH 通知', 'rules[' + String(index) + '].title', warn),
    body: toString(rule.body, '{session}', 'rules[' + String(index) + '].body', warn),
    tag: typeof rule.tag === 'string' && rule.tag.trim() !== '' ? rule.tag.trim() : id,
    // 规则级冷却：0 表示沿用全局 throttle.minIntervalMs。
    cooldownMs: toNumber(rule.cooldownMs, 0, { min: 0, max: 3_600_000, integer: true }, 'rules[' + String(index) + '].cooldownMs', warn),
  }
}

/**
 * 归一化整份插件配置。
 *
 * 返回值一定是形状完整的配置对象：调用方不必再做判空。所有「配置写错」都被收进 warnings，
 * 由插件在挂载时用一条日志念出来——写错的配置不该让插件挂不上，但也不该悄悄生效。
 *
 * @param {any} input - cordis 传进来的原始 config（YAML 反序列化结果）。
 * @param {(message: string) => void} [warn] - 警告接收器，默认丢弃。
 * @returns {object} 归一化后的配置。
 */
export function normalizeConfig(input, warn = () => {}) {
  const source = isPlainObject(input) ? input : {}
  if (input !== undefined && !isPlainObject(input)) {
    warn('config 不是一个对象，已整体退回默认配置')
  }
  for (const key of Object.keys(source)) {
    if (!['enabled', 'sink', 'throttle', 'scope', 'limits', 'rules'].includes(key)) {
      warn('未知配置项 "' + key + '"，已忽略（可用项：enabled / sink / throttle / scope / limits / rules）')
    }
  }
  const sink = isPlainObject(source.sink) ? source.sink : {}
  const throttle = isPlainObject(source.throttle) ? source.throttle : {}
  const scope = isPlainObject(source.scope) ? source.scope : {}
  const limits = isPlainObject(source.limits) ? source.limits : {}
  const quietHours = isPlainObject(throttle.quietHours) ? throttle.quietHours : {}
  if (scope.notifyIdleSessionDispose !== undefined) {
    warn('scope.notifyIdleSessionDispose 已由规则 session-end-idle 取代：把那条规则的 enabled 设为 true 即可')
  }

  let rules
  if (source.rules === undefined) {
    rules = builtinRules()
  } else if (!Array.isArray(source.rules)) {
    warn('rules 需要数组，已退回内置规则')
    rules = builtinRules()
  } else {
    rules = []
    const seen = new Set()
    source.rules.forEach((rule, index) => {
      const normalized = normalizeRule(rule, index, warn)
      if (normalized === null) return
      if (seen.has(normalized.id)) {
        warn('rules 里 id 重复："' + normalized.id + '"，后一条已丢弃')
        return
      }
      seen.add(normalized.id)
      rules.push(normalized)
    })
    if (rules.length === 0) warn('rules 归一化后为空：不会有任何通知发出')
  }

  return {
    enabled: toBoolean(source.enabled, true, 'enabled', warn),
    sink: {
      provider: toEnum(sink.provider, PROVIDERS, 'windows', 'sink.provider', warn),
      topmost: toBoolean(sink.topmost, true, 'sink.topmost', warn),
      helperPath: toString(sink.helperPath, '', 'sink.helperPath', warn),
      appName: toString(sink.appName, 'DeepSeek Harness', 'sink.appName', warn),
      appIconPath: toString(sink.appIconPath, '', 'sink.appIconPath', warn),
      timeoutMs: toNumber(sink.timeoutMs, 5000, { min: 500, max: 30000, integer: true }, 'sink.timeoutMs', warn),
      autoBuild: toBoolean(sink.autoBuild, true, 'sink.autoBuild', warn),
      fallbackProvider: toEnum(sink.fallbackProvider, PROVIDERS, 'log', 'sink.fallbackProvider', warn),
    },
    throttle: {
      dedupeWindowMs: toNumber(throttle.dedupeWindowMs, 8000, { min: 0, max: 600000, integer: true }, 'throttle.dedupeWindowMs', warn),
      minIntervalMs: toNumber(throttle.minIntervalMs, 1000, { min: 0, max: 600000, integer: true }, 'throttle.minIntervalMs', warn),
      maxPerMinute: toNumber(throttle.maxPerMinute, 15, { min: 1, max: 240, integer: true }, 'throttle.maxPerMinute', warn),
      quietHours: {
        start: normalizeClock(quietHours.start, warn, 'throttle.quietHours.start'),
        end: normalizeClock(quietHours.end, warn, 'throttle.quietHours.end'),
        allowHighSeverity: toBoolean(quietHours.allowHighSeverity, false, 'throttle.quietHours.allowHighSeverity', warn),
      },
    },
    scope: {
      includeChildSessions: toBoolean(scope.includeChildSessions, false, 'scope.includeChildSessions', warn),
      approvalGraceMs: toNumber(scope.approvalGraceMs, 1500, { min: 0, max: 60000, integer: true }, 'scope.approvalGraceMs', warn),
    },
    limits: {
      maxTitleChars: toNumber(limits.maxTitleChars, 72, { min: 8, max: 200, integer: true }, 'limits.maxTitleChars', warn),
      maxBodyChars: toNumber(limits.maxBodyChars, 220, { min: 16, max: 1000, integer: true }, 'limits.maxBodyChars', warn),
      queueLimit: toNumber(limits.queueLimit, 32, { min: 1, max: 512, integer: true }, 'limits.queueLimit', warn),
    },
    rules,
  }
}
