/**
 * 判定引擎：信号 + 规则 + 节流 → 一条待发送通知，或一个明确的「不发」理由。
 *
 * 这一层是纯函数，没有 IO、没有定时器、没有 ctx：同样的输入永远得到同样的输出，所以
 * 规则优先级、开关语义、节流顺序这些「产品决定」都能用普通单测钉死，而不必起一个 DSH。
 *
 * 判定顺序（每一步都可以早退，早退理由会进统计）：
 *
 *   1. enabled        插件总开关
 *   2. child-session  子 agent / 子会话（默认不打扰）
 *   3. no-rule        没有任何规则命中这份信号
 *   4. rule-disabled  命中的规则被关掉了（有序分派表，命中即定归属）
 *   5. throttle       去重 / 最小间隔（可被规则级 cooldownMs 覆盖）/ 每分钟上限 / 静音时段
 *   6. notify         拼文案，交给发送层
 *
 * "会话空闲销毁要不要打扰"不是这一层的开关，而是规则表里的 session-end-idle——
 * 这样所有"要不要打扰"的决定都只有一处可查。
 *
 * @module @local/dsh-system-notify/engine
 */

import { composeNotification } from './format.js'
import { resolveRule } from './rules.js'

/**
 * 创建一个判定引擎。
 *
 * @param {object} options
 * @param {object} options.config - normalizeConfig 归一化后的配置。
 * @param {Array<object>} options.rules - compileRules 编译后的规则表。
 * @param {import('./throttle.js').Throttle} options.throttle - 节流器。
 * @param {() => string} [options.idFactory] - 通知 id 生成器。
 * @returns {{ decide: (signal: object) => object, stats: () => object }}
 */
export function createEngine({ config, rules, throttle, idFactory }) {
  /** 早退计数：按理由归类，诊断路由直接暴露。 */
  const skipped = {}
  let notified = 0

  /**
   * 判定一份信号。
   *
   * @param {object} signal - signals.js 产出的信号。
   * @returns {{ action: 'notify', notification: object, rule: object } | { action: 'skip', reason: string }}
   */
  function decide(signal) {
    if (config.enabled !== true) return skip('disabled')
    if (signal?.isChild === true && config.scope.includeChildSessions !== true) return skip('child-session')
    const rule = resolveRule(rules, signal)
    if (rule === null) return skip('no-rule')
    if (rule.enabled !== true) return skip('rule-disabled')
    const granted = throttle.check({
      dedupeKey: signal.dedupeKey,
      // 不同轮次、不同授权都要到达。显式配置的规则冷却仍按会话执行。
      throttleKey: !rule.cooldownMs && (signal.kind === 'approval' || signal.kind === 'turn-end')
        ? signal.dedupeKey : signal.throttleKey,
      urgency: rule.urgency,
      // 规则级冷却优先于全局最小间隔。
      intervalMs: rule.cooldownMs > 0 ? rule.cooldownMs : undefined,
    })
    if (granted.allow !== true) return skip(granted.reason)
    notified += 1
    return {
      action: 'notify',
      rule,
      notification: composeNotification({
        rule,
        fields: signal.fields,
        limits: config.limits,
        idFactory,
      }),
    }
  }

  /**
   * 记一次早退。
   *
   * @param {string} reason
   * @returns {{ action: 'skip', reason: string }}
   */
  function skip(reason) {
    skipped[reason] = (skipped[reason] ?? 0) + 1
    return { action: 'skip', reason }
  }

  return {
    decide,
    stats: () => ({ notified, skipped: { ...skipped } }),
  }
}
