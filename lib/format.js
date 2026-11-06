/**
 * 文案拼装：占位符替换、单行化与截断。
 *
 * 通知文案是**配置**，不是代码：规则里写 "{tool} 需要授权{reasonText} · {session}"，
 * 这里负责把运行时字段填进去。四个规矩：
 *
 * 1. 字段一定先按「一行、无控制字符、有限长度」清洗——工具名和错误消息是外部输入，
 *    一条带换行的错误能把通知撑成三行，直接破坏系统弹窗的排版；
 * 2. 未知占位符原样保留，让人一眼看出配置写错了，而不是悄悄变成空字符串；
 * 3. 标题与正文各自截断，超长就断在字边界加省略号；
 * 4. 本模块是纯函数，不碰 ctx、不碰文件，能直接单测。
 *
 * @module @local/dsh-system-notify/format
 */

/** 单个字段在拼装前允许的最大长度（超出先截断，再拼进模板）。 */
const FIELD_LIMIT = 400

/** 省略号。 */
const ELLIPSIS = '…'

/**
 * 把任意值清洗成「单行、无控制字符、有限长度」的字符串。
 *
 * @param {unknown} value
 * @param {number} [limit] - 清洗后的最大长度。
 * @returns {string}
 */
export function oneLine(value, limit = FIELD_LIMIT) {
  if (value === undefined || value === null) return ''
  const text = typeof value === 'string' ? value : String(value)
  // 控制字符（含 \n、\r、\t）与零宽字符一律换成空格，再压掉连续空白。
  const cleaned = text.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim()
  return truncate(cleaned, limit)
}

/**
 * 按字符数截断，超出时用省略号收尾（不会把一个字符切成两半）。
 *
 * @param {string} text
 * @param {number} limit
 * @returns {string}
 */
export function truncate(text, limit) {
  if (typeof text !== 'string') return ''
  const size = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0
  if (size === 0) return ''
  const chars = Array.from(text)
  if (chars.length <= size) return text
  if (size === 1) return ELLIPSIS
  return chars.slice(0, size - 1).join('') + ELLIPSIS
}

/**
 * 按 {name} 占位符渲染一段模板。
 *
 * 未知占位符原样保留；字段值先经过 oneLine 清洗。
 *
 * @param {string} template
 * @param {Record<string, unknown>} fields
 * @returns {string}
 */
export function renderTemplate(template, fields) {
  if (typeof template !== 'string' || template === '') return ''
  const source = fields !== null && typeof fields === 'object' ? fields : {}
  return template.replace(/\{([a-zA-Z][a-zA-Z0-9_-]*)\}/g, (whole, name) => {
    if (!Object.hasOwn(source, name)) return whole
    return oneLine(source[name])
  })
}

/**
 * 把一条命中规则与一份信号拼成一条「待发送通知」。
 *
 * 这个对象是规则层与发送层之间唯一的数据契约：sink 只认这些字段，因此换一个 sink
 * （Windows App SDK / 日志 / 未来别的平台）不需要碰规则。
 *
 * @param {object} options
 * @param {object} options.rule - 命中并已启用的规则。
 * @param {Record<string, unknown>} options.fields - 模板字段。
 * @param {{ maxTitleChars: number, maxBodyChars: number }} options.limits
 * @param {() => string} [options.idFactory] - 通知 id 生成器，默认用时间戳。
 * @returns {{ id: string, title: string, body: string, tag: string, urgency: string, scenario: string }}
 */
export function composeNotification({ rule, fields, limits, idFactory }) {
  const makeId = typeof idFactory === 'function' ? idFactory : () => String(Date.now())
  const title = truncate(oneLine(renderTemplate(rule.title, fields), limits.maxTitleChars), limits.maxTitleChars)
  const body = truncate(oneLine(renderTemplate(rule.body, fields), limits.maxBodyChars), limits.maxBodyChars)
  return {
    id: makeId(),
    title: title === '' ? 'DSH 通知' : title,
    body,
    tag: oneLine(rule.tag, 64) || oneLine(rule.id, 64) || 'dsh',
    urgency: rule.urgency,
    scenario: rule.scenario,
  }
}
