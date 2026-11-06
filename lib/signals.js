/**
 * 检测层：把运行时事件翻译成一份「信号」。
 *
 * 这是整个插件最重要的边界。上游是 DSH 的会话事件流（session/event、session/disposed、
 * agent/error），下游是规则表。中间这一层只做**翻译**，不做判断：
 *
 * - 事件里有什么就翻译什么，缺字段就留空字符串——绝不猜；
 * - 每条信号带一个 dedupeKey（同一次审批 / 同一轮结束）与一个 throttleKey（同一类事件的
 *   节流桶），节流策略留给 throttle.js；
 * - 事件是 DSH 的**冷冻对象**，这里只读不写；会话状态（标题、当前轮次）记在自己的表里，
 *   会话销毁时一并忘掉，不留泄漏。
 *
 * 检测点全部是 agent 运行时的既有事件，因此与 LLM 是否输出、输出什么完全无关：
 *
 *   session/event  approval/asked   → kind: approval      （要求授权 / 提权 / 电脑操控）
 *   session/event  turn/end         → kind: turn-end      （任务结束、失败、被中断）
 *   session/disposed                → kind: session-end   （会话终止）
 *   agent/error                     → kind: agent-error   （运行错误）
 *
 * @module @local/dsh-system-notify/signals
 */

/** 会话标题的最大记忆长度（防止把整段标题常驻内存）。 */
const TITLE_LIMIT = 120

/**
 * 需要观察的会话事件类型。
 *
 * 这张表是热路径上的第一道闸门：会话事件每秒可能有几十上百条（tool/result、message
 * 分片……），不在表里的事件必须在**任何分配之前**返回，否则监听器本身就会成为开销。
 */
const WATCHED = new Set(['session/title', 'turn/start', 'approval/asked', 'turn/end', 'tool/call'])

/**
 * 取路径的最后一段，作为「项目名」的默认值。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function basenameOf(value) {
  if (typeof value !== 'string' || value === '') return ''
  const trimmed = value.replace(/[\\/]+$/, '')
  if (trimmed === '') return ''
  const parts = trimmed.split(/[\\/]+/)
  return parts[parts.length - 1] ?? ''
}

/**
 * 把 turn/end 的 reason 翻译成一句中文。
 *
 * 取值来自 agent-loop 的 turnEnds：completed / blocked / max-tokens / aborted / error。
 * aborted 还带一层 cause（user / parent / disposed / hook），一并翻出来。
 *
 * @param {any} reason - event.data.reason。
 * @returns {{ kind: string, outcomeText: string }}
 */
export function describeTurnReason(reason) {
  const kind = typeof reason?.kind === 'string' ? reason.kind : 'unknown'
  switch (kind) {
    case 'completed':
      return { kind, outcomeText: '正常结束' }
    case 'blocked':
      return { kind, outcomeText: '被阻塞' }
    case 'max-tokens':
      return { kind, outcomeText: '达到输出上限' }
    case 'aborted': {
      const cause = typeof reason?.reason?.kind === 'string' ? reason.reason.kind : ''
      const labels = { user: '用户中止', parent: '父会话中止', disposed: '会话已销毁', hook: '钩子中止' }
      const text = labels[cause] ?? '已中止'
      return { kind, outcomeText: cause === 'hook' && typeof reason?.reason?.reason === 'string' ? text + '：' + reason.reason.reason : text }
    }
    case 'error': {
      const message = typeof reason?.error?.message === 'string' ? reason.error.message : ''
      const code = typeof reason?.error?.code === 'string' ? reason.error.code : ''
      if (message !== '') return { kind, outcomeText: code !== '' ? code + ' · ' + message : message }
      return { kind, outcomeText: code !== '' ? code : '运行出错' }
    }
    default:
      return { kind, outcomeText: kind }
  }
}

/**
 * 把 24 小时制的本地时间填成 HH:mm。
 *
 * @param {number} now
 * @returns {string}
 */
export function clockText(now) {
  const date = new Date(now)
  const hour = String(date.getHours()).padStart(2, '0')
  const minute = String(date.getMinutes()).padStart(2, '0')
  return hour + ':' + minute
}

/**
 * 记录每一条活会话的「可读身份」与当前轮次。
 *
 * 用 Map 而不是 WeakMap：session/disposed 时按 id 显式忘记，测试里也能直接看大小。
 */
export class SignalBook {
  /**
   * @param {{ idFactory?: () => string, trackToolCalls?: boolean, clock?: () => number }} [options]
   */
  constructor(options = {}) {
    /** sessionId → { title, turn, turnOpen, info } */
    this.sessions = new Map()
    this.idFactory = typeof options.idFactory === 'function' ? options.idFactory : () => String(Date.now())
    this.clock = typeof options.clock === 'function' ? options.clock : Date.now
    /**
     * 是否为 tool/call 造信号。
     *
     * 工具调用是会话事件里最频繁的一类（一轮几十上百条），没有规则吃它的时候连对象都
     * 不该造。这个开关由 index.js 在挂载时按规则表算一次。
     */
    this.trackToolCalls = options.trackToolCalls === true
  }

  /**
   * 读取（并缓存）一条会话的可读身份。
   *
   * session.header 是不变的（cwd / origin / parentSession / isSeeded），标题会随
   * session/title 事件更新，所以身份按对象缓存、标题另外记。
   *
   * @param {any} session
   * @returns {{ id: string, title: string, project: string, cwd: string, isChild: boolean }}
   */
  describe(session) {
    const id = typeof session?.id === 'string' ? session.id : ''
    let state = this.sessions.get(id)
    if (state === undefined) {
      const header = session?.header ?? {}
      const cwd = typeof header.cwd === 'string' ? header.cwd : ''
      state = {
        title: '',
        turn: 0,
        turnOpen: false,
        info: {
          id,
          cwd,
          project: basenameOf(cwd),
          isChild: header.origin === 'subagent' || typeof header.parentSession === 'string',
        },
      }
      this.sessions.set(id, state)
    }
    const title = state.title !== '' ? state.title : state.info.project !== '' ? state.info.project : state.info.id
    return { ...state.info, title }
  }

  /**
   * 观察一条 session/event。
   *
   * @param {any} session
   * @param {any} event
   * @returns {object | null} 信号；无关事件返回 null。
   */
  observe(session, event) {
    const type = typeof event?.type === 'string' ? event.type : ''
    if (!WATCHED.has(type)) return null
    const data = event.data ?? {}
    const info = this.describe(session)
    const state = this.sessions.get(info.id)

    if (type === 'session/title') {
      if (typeof data.title === 'string' && data.title.trim() !== '') {
        state.title = data.title.trim().slice(0, TITLE_LIMIT)
      }
      return null
    }
    if (type === 'turn/start') {
      if (Number.isInteger(data.turn)) state.turn = data.turn
      state.turnOpen = true
      return null
    }
    if (type === 'approval/asked') {
      const tool = typeof data.toolName === 'string' ? data.toolName : ''
      const reason = typeof data.reason === 'string' ? data.reason : ''
      const requestId = typeof data.id === 'string' ? data.id : ''
      const callId = typeof data.callId === 'string' ? data.callId : ''
      return this.signal('approval', info, {
        dedupeKey: 'approval:' + info.id + ':' + (requestId !== '' ? requestId : callId),
        throttleKey: 'approval:' + info.id,
        fields: {
          tool: tool !== '' ? tool : '工具',
          reason,
          reasonText: reason !== '' ? '：' + reason : '',
          requestId,
          callId,
        },
      })
    }
    if (type === 'tool/call') {
      if (!this.trackToolCalls) return null
      const tool = typeof data.name === 'string' ? data.name : ''
      const callId = typeof data.callId === 'string' ? data.callId : ''
      // 拼路径前先认识它：把当前轮次也带出去，便于模板里写「第几轮」。
      if (Number.isInteger(data.turn)) state.turn = data.turn
      return this.signal('tool-call', info, {
        dedupeKey: 'tool:' + info.id + ':' + (callId !== '' ? callId : tool),
        // 节流桶按会话而不是按工具名：同一会话里 computer_use 连开二十次，配合规则级
        // cooldownMs 只提醒一次；不同工具互相不挤占。
        throttleKey: 'tool:' + info.id,
        fields: { tool: tool !== '' ? tool : '工具', callId, turn: String(state.turn), reasonKind: '' },
      })
    }
    if (type === 'turn/end') {
      const reason = describeTurnReason(data.reason)
      const turn = Number.isInteger(data.turn) ? data.turn : state.turn
      state.turnOpen = false
      return this.signal('turn-end', info, {
        dedupeKey: 'turn:' + info.id + ':' + String(turn),
        throttleKey: 'turn:' + info.id,
        fields: { turn: String(turn), reasonKind: reason.kind, outcomeText: reason.outcomeText },
      })
    }
    return null
  }

  /**
   * 观察一条 session/disposed。
   *
   * 「会话终止」不区分关闭、删除还是进程退出——DSH 只给这一个边缘事件。是否值得打扰
   * 用户由插件按 scope 配置判定，这里只如实带出「销毁时这一轮是否还在跑」。
   *
   * @param {any} session
   * @returns {object | null}
   */
  observeDisposed(session) {
    const info = this.describe(session)
    const state = this.sessions.get(info.id)
    const wasRunning = state?.turnOpen === true
    const signal = this.signal('session-end', info, {
      dedupeKey: 'session:' + info.id,
      throttleKey: 'session:' + info.id,
      // reasonKind 复用规则的匹配字段：running / idle 各有一条内置规则，后者默认关闭。
      fields: {
        turn: String(state?.turn ?? 0),
        wasRunning: wasRunning ? 'true' : 'false',
        reasonKind: wasRunning ? 'running' : 'idle',
      },
    })
    this.sessions.delete(info.id)
    return signal
  }

  /**
   * 观察一条 agent/error 总线事件。
   *
   * @param {{ agent?: any, turn?: number, step?: number, error?: any }} payload
   * @returns {object | null}
   */
  observeAgentError(payload) {
    const session = payload?.agent?.session
    if (session === undefined) return null
    const info = this.describe(session)
    const error = payload?.error
    const name = typeof error?.name === 'string' ? error.name : 'Error'
    const message = typeof error?.message === 'string' ? error.message : String(error ?? '')
    const turn = Number.isInteger(payload?.turn) ? payload.turn : 0
    const step = Number.isInteger(payload?.step) ? payload.step : 0
    return this.signal('agent-error', info, {
      dedupeKey: 'error:' + info.id + ':' + String(turn) + ':' + String(step) + ':' + name,
      throttleKey: 'error:' + info.id,
      fields: {
        turn: String(turn),
        error: message !== '' ? name + ': ' + message : name,
        reasonKind: 'error',
        outcomeText: message !== '' ? message : name,
      },
    })
  }

  /**
   * 组装一份信号（统一形状，便于规则层与发送层只认一种结构）。
   *
   * @param {string} kind
   * @param {{ id: string, title: string, project: string, cwd: string }} info
   * @param {{ dedupeKey: string, throttleKey: string, fields: Record<string, string> }} parts
   * @returns {object}
   */
  signal(kind, info, parts) {
    const now = this.clock()
    return {
      kind,
      sessionId: info.id,
      isChild: info.isChild === true,
      dedupeKey: parts.dedupeKey,
      throttleKey: parts.throttleKey,
      time: now,
      fields: {
        session: info.title,
        project: info.project,
        sessionId: info.id,
        cwd: info.cwd,
        time: clockText(now),
        tool: '',
        reason: '',
        reasonText: '',
        turn: '',
        reasonKind: '',
        outcomeText: '',
        error: '',
        requestId: '',
        callId: '',
        wasRunning: 'false',
        ...parts.fields,
      },
    }
  }
}
