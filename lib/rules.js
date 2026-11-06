/**
 * 规则匹配：把「一份运行时信号」翻译成「一条规则，或什么都不做」。
 *
 * 规则的语义刻意做成**有序分派表 + 首个命中者说了算**：
 *
 * - 按数组顺序逐条比对，第一条 match 命中的规则就是这条通知的归属，之后不再看；
 * - 命中但 enabled: false 就是**吞掉**这条通知（不再往下找更宽的规则）。
 *
 * 这样「关掉电脑操控弹窗」就真的不会再收到电脑操控弹窗，而不会悄悄降级成一条泛泛的
 * 「会话请求授权」。反过来想让某类事件完全不弹，就把所有能命中它的规则都关掉。
 *
 * 本模块是纯函数：不做节流、不拼文案、不碰 ctx。
 *
 * @module @local/dsh-system-notify/rules
 */

/**
 * 给规则里的正则先编译一遍。编译不过的规则**保留**但标记为永不命中，并留一条警告：
 * 静默丢弃会让人以为规则生效了。
 *
 * @param {Array<object>} rules - normalizeConfig 归一化后的规则表。
 * @param {(message: string) => void} [warn]
 * @returns {Array<object>} 编译后的规则表（带 matcher）。
 */
export function compileRules(rules, warn = () => {}) {
  const list = Array.isArray(rules) ? rules : []
  return list.map((rule) => {
    const pattern = rule?.match?.toolName ?? null
    let toolNameRegExp = null
    let broken = false
    if (typeof pattern === 'string' && pattern !== '') {
      try {
        toolNameRegExp = new RegExp(pattern, 'i')
      } catch (error) {
        broken = true
        warn('规则 "' + String(rule?.id) + '" 的 match.toolName 不是合法正则（' + String(error?.message ?? error) + '），该规则永不命中')
      }
    }
    return {
      ...rule,
      toolNameRegExp,
      broken,
      reasonKinds: Array.isArray(rule?.match?.reasonKind) ? rule.match.reasonKind : null,
    }
  })
}

/**
 * 判断一条规则是否命中一份信号。
 *
 * 未声明的约束等于通配：只有 match.toolName 存在时才比对工具名，只有 match.reasonKind
 * 存在时才比对结束原因。
 *
 * @param {object} rule - compileRules 编译后的规则。
 * @param {object} signal - 运行时信号。
 * @returns {boolean}
 */
export function matches(rule, signal) {
  if (rule === null || typeof rule !== 'object') return false
  if (rule.broken === true) return false
  if (rule.signal !== signal?.kind) return false
  if (rule.toolNameRegExp !== null) {
    const tool = typeof signal?.fields?.tool === 'string' ? signal.fields.tool : ''
    if (!rule.toolNameRegExp.test(tool)) return false
  }
  if (rule.reasonKinds !== null) {
    const kind = typeof signal?.fields?.reasonKind === 'string' ? signal.fields.reasonKind : ''
    if (!rule.reasonKinds.includes(kind)) return false
  }
  return true
}

/**
 * 找出这份信号的归属规则（第一条命中的规则，无论它是否启用）。
 *
 * @param {Array<object>} compiledRules
 * @param {object} signal
 * @returns {object | null} 命中的规则；没有任何规则命中时返回 null。
 */
export function resolveRule(compiledRules, signal) {
  const list = Array.isArray(compiledRules) ? compiledRules : []
  for (const rule of list) {
    if (matches(rule, signal)) return rule
  }
  return null
}
