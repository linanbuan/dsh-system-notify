/**
 * Windows 原生助手的定位、构建与调用。
 *
 * 插件本身是 Node 代码，弹不出 Windows 通知——真正干活的是 native/ 下那个 Windows App SDK
 * 小助手（AppNotificationManager）。这一层负责三件事，且只负责这三件事：
 *
 * 1. **找到它**：sink.helperPath 优先；否则在 native/bin 下找名字像 notify 的 .exe，
 *    偏好 Release 构建；
 * 2. **没有就建**（sink.autoBuild，默认开）：跑一次 native/build.ps1，一次进程生命周期内
 *    只尝试一次，失败不重试、不刷屏；
 * 3. **调用它**：把一条通知写成 JSON 灌进 stdin，读回一行 JSON 结果，带超时。
 *
 * 任何一步失败都返回一个带 code 的结构化结果，绝不抛异常——发送失败不该让 agent 循环
 * 见到异常，也不该让下一条通知跟着挂掉。
 *
 * @module @local/dsh-system-notify/native
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** 构建脚本在仓库里的相对路径。 */
const BUILD_SCRIPT = join('native', 'build.ps1')

/** 一次构建的最长等待时间。 */
const BUILD_TIMEOUT_MS = 300_000

/** 搜索可执行文件时的最大目录深度（native/bin/**）。 */
const MAX_SCAN_DEPTH = 4

/**
 * 挑一个能跑构建脚本的 shell。
 *
 * 优先 PowerShell 7（pwsh）：Windows PowerShell 5.1 会按系统 ANSI 代码页解码**无 BOM** 的
 * UTF-8 脚本，中文注释被拆成乱码后连函数体的大括号都对不上，报出的却是一句莫名其妙的
 * "缺少结束符"。原生脚本里带中文注释是常态，所以探测一次 pwsh，探不到才退回 5.1。
 *
 * @param {{ warn?: Function }} logger
 * @returns {string}
 */
export function pickShell(logger) {
  if (process.platform !== 'win32') return 'pwsh'
  const probe = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], {
    timeout: 10_000,
    windowsHide: true,
    stdio: 'ignore',
  })
  if (probe.status === 0) return 'pwsh'
  logger?.warn?.('系统弹窗：没有找到 pwsh（PowerShell 7），改用 Windows PowerShell 5.1 构建；若报解析错误请给 native/build.ps1 加 UTF-8 BOM')
  return 'powershell.exe'
}

/**
 * 在 native/bin 下递归找可执行文件。
 *
 * @param {string} rootDir - 插件根目录。
 * @returns {string[]} 候选路径，Release 构建排在前面。
 */
export function findHelpers(rootDir) {
  const binDir = join(rootDir, 'native', 'bin')
  if (!existsSync(binDir)) return []
  const found = []
  const walk = (dir, depth) => {
    if (depth > MAX_SCAN_DEPTH) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full, depth + 1)
        continue
      }
      if (/notify.*\.exe$/i.test(entry.name) || /^dsh.*\.exe$/i.test(entry.name)) found.push(full)
    }
  }
  walk(binDir, 0)
  return found.sort((left, right) => {
    const score = (path) => (/(release)/i.test(path) ? 0 : 1) + (path.length / 10_000)
    return score(left) - score(right)
  })
}

/**
 * 把一条通知折成助手能吃的 JSON。
 *
 * 这是 Node 侧与原生侧唯一的契约：字段名改动必须同时改 native 助手。
 *
 * @param {object} notification - engine 产出的通知。
 * @param {object} sinkConfig - config.sink。
 * @returns {object}
 */
export function toPayload(notification, sinkConfig) {
  const payload = {
    id: String(notification.id ?? ''),
    appName: sinkConfig.appName,
    title: notification.title,
    body: notification.body,
    tag: notification.tag,
    group: 'dsh',
    scenario: notification.scenario,
    urgency: notification.urgency,
    actions: [],
  }
  if (typeof sinkConfig.appIconPath === 'string' && sinkConfig.appIconPath !== '') {
    payload.appIconPath = sinkConfig.appIconPath
  }
  return payload
}

/**
 * 用子进程跑一次原生助手：JSON 走 stdin，结果读 stdout 的最后一行。
 *
 * @param {string} exe - 助手路径。
 * @param {object} payload
 * @param {number} timeoutMs
 * @returns {Promise<{ ok: boolean, code: string, message: string, raw?: string }>}
 */
export function runHelper(exe, payload, timeoutMs) {
  return new Promise((resolvePromise) => {
    let child
    try {
      child = spawn(exe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    } catch (error) {
      resolvePromise({ ok: false, code: 'SPAWN_FAILED', message: String(error?.message ?? error) })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(result)
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // 进程可能已经退出：kill 失败不影响结论。
      }
      finish({ ok: false, code: 'TIMEOUT', message: '原生助手超过 ' + String(timeoutMs) + 'ms 未返回' })
    }, timeoutMs)
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr?.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      finish({ ok: false, code: 'SPAWN_FAILED', message: String(error?.message ?? error) })
    })
    child.on('close', (code) => {
      const parsed = parseLastJsonLine(stdout)
      if (parsed !== null && parsed.ok !== false) {
        finish({ ok: true, code: 'OK', message: 'sent', raw: stdout.trim() })
        return
      }
      const message = parsed?.message ?? (stderr.trim() !== '' ? stderr.trim().slice(-400) : '助手退出码 ' + String(code))
      finish({ ok: false, code: parsed?.code ?? 'HELPER_FAILED', message, raw: stdout.trim() })
    })
    try {
      child.stdin?.end(JSON.stringify(payload) + '\n')
    } catch (error) {
      finish({ ok: false, code: 'STDIN_FAILED', message: String(error?.message ?? error) })
    }
  })
}

/**
 * 从 stdout 里取最后一行非空 JSON。
 *
 * 允许助手在此之前打印别的日志：只要最后一行是结果对象就行。
 *
 * @param {string} text
 * @returns {any | null}
 */
export function parseLastJsonLine(text) {
  if (typeof text !== 'string') return null
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]
    if (!line.startsWith('{')) continue
    try {
      const parsed = JSON.parse(line)
      if (parsed !== null && typeof parsed === 'object') return parsed
    } catch {
      continue
    }
  }
  return null
}

/**
 * 原生助手的生命周期管理器。
 */
export class NativeHelper {
  /**
   * @param {object} options
   * @param {string} options.rootDir - 插件根目录（定位 native/）。
   * @param {object} options.sinkConfig - config.sink。
   * @param {{ info?: Function, warn?: Function, error?: Function, debug?: Function }} [options.logger]
   */
  constructor({ rootDir, sinkConfig, logger }) {
    this.rootDir = rootDir
    this.sinkConfig = sinkConfig
    this.logger = logger ?? {}
    this.resolved = null
    this.buildPromise = null
    this.buildState = 'idle'
    this.lastError = null
  }

  /**
   * 当前已知的助手路径（不做构建）。
   *
   * @returns {string | null}
   */
  locate() {
    if (this.resolved !== null && existsSync(this.resolved)) return this.resolved
    this.resolved = null
    const configured = this.sinkConfig.helperPath
    if (typeof configured === 'string' && configured !== '') {
      const candidate = resolve(this.rootDir, configured)
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        this.resolved = candidate
        return this.resolved
      }
      this.logger.warn?.('系统弹窗：sink.helperPath 指向的助手不存在（' + candidate + '），改回自动探测')
    }
    const found = findHelpers(this.rootDir)
    this.resolved = found.length > 0 ? found[0] : null
    return this.resolved
  }

  /**
   * 确保有一个可用的助手：没有就（按配置）构建一次。
   *
   * @returns {Promise<string | null>}
   */
  async ensure() {
    const existing = this.locate()
    if (existing !== null) return existing
    if (this.sinkConfig.autoBuild !== true) {
      this.lastError = '原生助手不存在，且 sink.autoBuild 为 false'
      return null
    }
    if (this.buildPromise !== null) return await this.buildPromise
    const plan = this.planBuild()
    if (plan === null) {
      this.lastError = '找不到 native/build.ps1，也没有可编译的 .csproj'
      this.logger.warn?.('系统弹窗：' + this.lastError + '（通知将降级）')
      return null
    }
    this.buildState = 'building'
    this.logger.info?.('系统弹窗：首次使用，正在构建 Windows App SDK 通知助手（' + plan.label + '）……')
    this.buildPromise = this.runBuild(plan)
    const result = await this.buildPromise
    this.buildState = result === null ? 'failed' : 'ready'
    this.buildPromise = null
    return result
  }

  /**
   * 选出可用的构建方式。
   *
   * 优先用仓库自带的 native/build.ps1（它会自己处理 .NET SDK 探测与架构选择）；
   * 没有脚本时退到 dotnet build 直接编 csproj——两条路都可能在，拿得着哪条用哪条。
   *
   * @returns {{ file: string, args: string[], label: string } | null}
   */
  planBuild() {
    const script = join(this.rootDir, BUILD_SCRIPT)
    if (existsSync(script)) {
      const shell = pickShell(this.logger)
      return {
        file: shell,
        args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script],
        label: 'native/build.ps1（' + shell + '）',
      }
    }
    const nativeDir = join(this.rootDir, 'native')
    if (!existsSync(nativeDir)) return null
    let project = null
    try {
      const entry = readdirSync(nativeDir).find((name) => /\.csproj$/i.test(name))
      if (entry !== undefined) project = join(nativeDir, entry)
    } catch {
      project = null
    }
    if (project === null) return null
    return { file: 'dotnet', args: ['build', project, '-c', 'Release', '-nologo'], label: 'dotnet build ' + project }
  }

  /**
   * 跑一次构建。
   *
   * @param {{ file: string, args: string[], label: string }} plan
   * @returns {Promise<string | null>}
   */
  runBuild(plan) {
    return new Promise((resolvePromise) => {
      let child
      try {
        child = spawn(plan.file, plan.args, {
          cwd: this.rootDir,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        })
      } catch (error) {
        this.lastError = '构建脚本启动失败：' + String(error?.message ?? error)
        this.logger.warn?.('系统弹窗：' + this.lastError)
        resolvePromise(null)
        return
      }
      let output = ''
      let settled = false
      const finish = (result) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolvePromise(result)
      }
      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // 忽略：超时后的结论已经定了。
        }
        this.lastError = '构建超时（' + String(BUILD_TIMEOUT_MS) + 'ms）'
        this.logger.warn?.('系统弹窗：' + this.lastError)
        finish(null)
      }, BUILD_TIMEOUT_MS)
      child.stdout?.setEncoding('utf8')
      child.stderr?.setEncoding('utf8')
      child.stdout?.on('data', (chunk) => {
        output += chunk
      })
      child.stderr?.on('data', (chunk) => {
        output += chunk
      })
      child.on('error', (error) => {
        this.lastError = '构建进程失败：' + String(error?.message ?? error)
        finish(null)
      })
      child.on('close', (code) => {
        if (code === 0) {
          const exe = this.locate()
          if (exe === null) {
            this.lastError = '构建成功但找不到产出的 exe'
            this.logger.warn?.('系统弹窗：' + this.lastError)
            finish(null)
            return
          }
          this.logger.info?.('系统弹窗：通知助手已就绪（' + exe + '）')
          finish(exe)
          return
        }
        this.lastError = '构建失败（退出码 ' + String(code) + '）：' + output.trim().split(/\r?\n/).slice(-6).join(' | ')
        this.logger.warn?.('系统弹窗：' + this.lastError + ' —— 通知将降级，修好后重启 DSH 即可')
        finish(null)
      })
    })
  }

  /**
   * 发一条通知。
   *
   * @param {object} notification
   * @returns {Promise<{ ok: boolean, code: string, message: string, helper?: string }>}
   */
  async send(notification) {
    const exe = await this.ensure()
    if (exe === null) {
      return { ok: false, code: 'HELPER_MISSING', message: this.lastError ?? '原生助手不可用' }
    }
    const result = await runHelper(exe, toPayload(notification, this.sinkConfig), this.sinkConfig.timeoutMs)
    if (!result.ok) {
      this.lastError = result.message
      this.logger.warn?.('系统弹窗：通知发送失败（' + result.code + '）：' + result.message)
    }
    return { ...result, helper: exe }
  }

  /**
   * 诊断快照。
   *
   * @returns {{ located: string | null, buildState: string, autoBuild: boolean, lastError: string | null }}
   */
  status() {
    return {
      located: this.locate(),
      buildState: this.buildState,
      autoBuild: this.sinkConfig.autoBuild === true,
      lastError: this.lastError,
    }
  }
}
