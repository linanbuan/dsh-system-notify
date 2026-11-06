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
 *   3. idle-dispose   会话在空闲状态下结束（通常是关窗口或退出程序，默认不打扰）
 *   4. no-rule        没有任何规则命中这份信号
 *   5. rule-disabled  命中的规则被关掉了（有序分派表，命中即定归属）
 *   6. throttle       去重 / 最小间隔 / 每分钟上限 / 静音时段
 *   7. notify         拼文案，交给发送层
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
    if (signal?.kind === 'session-end' && config.scope.notifyIdleSessionDispose !== true && signal?.fields?.wasRunning !== 'true') {
      return skip('idle-dispose')
    }
    const rule = resolveRule(rules, signal)
    if (rule === null) return skip('no-rule')
    if (rule.enabled !== true) return skip('rule-disabled')
    const granted = throttle.check({
      dedupeKey: signal.dedupeKey,
      throttleKey: signal.throttleKey,
      urgency: rule.urgency,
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
