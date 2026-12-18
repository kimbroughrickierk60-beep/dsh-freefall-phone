// Freefall-style phone loop for DSH Go (arm64).
import fs from 'node:fs'
import net from 'node:net'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'local-freefall-arm64'
export const inject = ['tools', 'llm']

const BRIDGE = '/var/lib/dsh-app/phone/bridge.json'
const TIMEOUT = 120_000
const RUN_TIMEOUT = 300_000
const MAX_OBS = 6_000
const LOCKED = /屏幕已关闭|点亮并解锁|解锁/
const BUSY = /另一个对话使用|资源正被|稍后再试/

class Phone {
  constructor(sock) {
    this.sock = sock
    this.buf = ''
    this.id = 0
    this.pending = new Map()
    this.closed = false
    sock.setEncoding('utf8')
    sock.on('data', (d) => this.onData(d))
    sock.on('error', (e) => this.fail(e))
    sock.on('close', () => { this.closed = true; this.fail(new Error('手机操控连接已关闭')) })
  }

  static async open(signal) {
    let cfg
    try { cfg = JSON.parse(fs.readFileSync(BRIDGE, 'utf8')) } catch { throw new Error('手机操控不可用：请先在 DSH Go 里开启手机操控') }
    const sock = cfg.abstract ? net.connect({ path: '\0' + cfg.abstract }) : net.connect(cfg.tcpPort, '127.0.0.1')
    await new Promise((resolve, reject) => {
      let settled = false
      const finish = (fn, v) => {
        if (settled) return
        settled = true
        sock.off('error', onError)
        sock.off('connect', onConnect)
        signal?.removeEventListener('abort', onAbort)
        fn(v)
      }
      const onConnect = () => finish(resolve)
      const onError = (e) => finish(reject, new Error('连不上手机操控桥：' + (e?.message || e)))
      const onAbort = () => { sock.destroy(); finish(reject, signal?.reason ?? new Error('已取消')) }
      sock.once('error', onError)
      sock.once('connect', onConnect)
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })
    })
    const phone = new Phone(sock)
    sock.write(JSON.stringify({ dshPhone: 1, token: String(cfg.token || '') }) + '\n')
    await phone.req('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'dsh-freefall', version: '0.4.1' },
    }, 10_000, signal)
    phone.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
    return phone
  }

  send(o) {
    if (this.closed) throw new Error('手机操控连接已关闭')
    this.sock.write(JSON.stringify(o) + '\n')
  }

  req(method, params, timeout, signal) {
    if (this.closed) return Promise.reject(new Error('手机操控连接已关闭'))
    const id = ++this.id
    return new Promise((resolve, reject) => {
      const done = (fn, v) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        this.pending.delete(id)
        fn(v)
      }
      const onAbort = () => done(reject, signal?.reason ?? new Error('已取消'))
      const timer = setTimeout(() => done(reject, new Error('手机操控响应超时')), timeout)
      if (signal?.aborted) return onAbort()
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, { ok: (v) => done(resolve, v), err: (e) => done(reject, e) })
      try { this.send({ jsonrpc: '2.0', id, method, params }) } catch (e) { done(reject, e) }
    })
  }

  onData(chunk) {
    this.buf += chunk
    let at
    while ((at = this.buf.indexOf('\n')) !== -1) {
      const line = this.buf.slice(0, at).trim()
      this.buf = this.buf.slice(at + 1)
      if (!line) continue
      let m
      try { m = JSON.parse(line) } catch { continue }
      if (m.id !== undefined && m.method !== undefined) {
        try { this.send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'not supported' } }) } catch {}
        continue
      }
      const p = m.id !== undefined ? this.pending.get(m.id) : undefined
      if (!p) continue
      if (m.error) p.err(new Error(m.error.message || '手机操控请求失败'))
      else p.ok(m.result)
    }
  }

  fail(e) {
    for (const p of this.pending.values()) p.err(e)
    this.pending.clear()
  }

  tool(name, args, meta, timeout, signal) {
    const params = { name, arguments: args }
    if (meta) params._meta = meta
    return this.req('tools/call', params, timeout, signal)
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.fail(new Error('手机操控连接已关闭'))
    try { this.sock.destroy() } catch {}
  }
}

const textOf = (r) => (r?.content ?? []).filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
const screenId = (t) => /屏幕\s+([sb]\d+)/.exec(t || '')?.[1]
const lastScreenId = (t) => {
  let id
  for (const m of String(t).matchAll(/屏幕\s+([sb]\d+)/g)) id = m[1]
  return id
}
const obsFromResult = (t) => {
  if (!t) return undefined
  try {
    const j = JSON.parse(t)
    if (j && typeof j.screen === 'string') return j.screen
  } catch {}
  const i = String(t).indexOf('屏幕 ')
  return i >= 0 ? String(t).slice(i) : undefined
}
const unquote = (s) => {
  const v = String(s).trim()
  return v.length > 1 && ((v[0] === '"' && v.at(-1) === '"') || (v[0] === "'" && v.at(-1) === "'"))
    ? v.slice(1, -1).replace(/\\(["'\\])/g, '$1') : v
}

function metaOf(exec, seq) {
  const c = exec.phoneCaller
  if (!c) return undefined
  return {
    'dsh-go/phone-caller': {
      v: 1,
      sessionId: c.sessionId,
      runId: c.runId,
      callId: `${exec.callId ?? 'ff'}:${seq}`,
      ...(c.dispatchSeq !== undefined ? { dispatchSeq: c.dispatchSeq } : {}),
      runLifecycle: 1,
    },
  }
}
const requireMeta = (exec, seq) => {
  const m = metaOf(exec, seq)
  if (!m) throw new Error('需要在 DSH 对话里调用（缺少手机操控的会话上下文）')
  return m
}

function parseCommand(raw) {
  let line = String(raw).trim().replace(/^[-*•]\s+/, '').replace(/^\d+[.)]\s+/, '').trim()
  if (!line || line.startsWith('```')) return null
  let m
  if ((m = /^done(?:\s+(.*))?$/i.exec(line))) return { type: 'done', summary: m[1] ? unquote(m[1]) : '任务完成' }
  if ((m = /^handoff(?:\s+(.*))?$/i.exec(line))) return { type: 'handoff', reason: m[1] ? unquote(m[1]) : '需要用户操作' }
  if ((m = /^run\s+(.+)$/i.exec(line))) {
    const rest = m[1].trim()
    if (rest.startsWith('[') || rest.startsWith('{')) {
      try {
        let v = JSON.parse(rest)
        if (v && !Array.isArray(v) && Array.isArray(v.steps)) v = v.steps
        if (Array.isArray(v) && v.length > 0 && v.length <= 30 && v.every((x) => x && typeof x === 'object' && typeof x.do === 'string')) {
          return { type: 'run', steps: v }
        }
      } catch {}
      return null
    }
    const parts = rest.split(/\s*;\s*/).map((part) => part.trim()).filter(Boolean)
    const commands = []
    for (const part of parts) {
      const c = parseCommand(part)
      if (!c || c.type === 'run' || c.type === 'done' || c.type === 'handoff' || c.type === 'wait') return null
      commands.push(c)
    }
    return commands.length > 0 && commands.length <= 12 ? { type: 'batch', commands } : null
  }
  if ((m = /^(tap|longpress)\s+#?(\d+)(?:\s+#.*)?$/i.exec(line))) {
    return { type: 'tap', id: Number(m[2]), ...(m[1].toLowerCase() === 'longpress' ? { long: true } : {}) }
  }
  if ((m = /^(tap|longpress)\s+(.+)$/i.exec(line))) {
    const a = unquote(m[2])
    const long = m[1].toLowerCase() === 'longpress' ? { long: true } : {}
    return /^\d+$/.test(a) ? { type: 'tap', id: Number(a), ...long } : { type: 'tap', text: a, ...long }
  }
  if ((m = /^type\s+#?(\d+)\s+(.+)$/i.exec(line))) return { type: 'type', id: Number(m[1]), text: unquote(m[2]) }
  if ((m = /^type\s+(.+)$/i.exec(line))) return { type: 'type', text: unquote(m[1]) }
  if ((m = /^press\s+(back|home|recents|notifications)\s*$/i.exec(line))) return { type: 'key', key: m[1].toLowerCase() }
  if ((m = /^scroll\s+(up|down)(?:\s+#?(\d+))?\s*$/i.exec(line))) {
    return { type: 'scroll', direction: m[1].toLowerCase(), ...(m[2] ? { id: Number(m[2]) } : {}) }
  }
  if ((m = /^open\s+(.+)$/i.exec(line))) {
    const a = unquote(m[1])
    return /^https?:\/\//i.test(a) ? { type: 'open', url: a } : { type: 'open', app: a }
  }
  if ((m = /^wait\s+(\d+)\s*$/i.exec(line))) return { type: 'wait', ms: Math.min(Number(m[1]), 10_000) }
  return null
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason ?? new Error('已取消'))
  const onAbort = () => { clearTimeout(timer); reject(signal?.reason ?? new Error('已取消')) }
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
  signal?.addEventListener('abort', onAbort, { once: true })
})

function normalizeStep(step, screen) {
  if (!step || typeof step !== 'object' || typeof step.do !== 'string') return step
  const out = { ...step }
  if (step.do === 'tap' && out.on === undefined) {
    if (typeof step.target === 'string') out.on = { text: step.target }
    else if (typeof step.target === 'number') out.on = { screen, id: step.target }
  }
  if (step.do === 'tap' && typeof out.on === 'string') out.on = { text: out.on }
  if (typeof out.expect === 'string') out.expect = { exists: { text: out.expect } }
  if (step.do === 'collect' && out.max_pages === undefined && typeof out.limit === 'number') {
    out.max_pages = out.limit
    delete out.limit
  }
  delete out.target
  return out
}

async function execute(phone, cmd, state, exec, seq, signal) {
  const meta = requireMeta(exec, seq)
  if (cmd.type === 'wait') {
    await sleep(cmd.ms, signal)
    return { text: `waited ${cmd.ms}ms`, screen: state.screen }
  }
  let name
  let args
  let timeout = TIMEOUT
  if (cmd.type === 'tap') {
    name = 'tap'
    args = { ...(cmd.id !== undefined ? { id: cmd.id } : { text: cmd.text }), ...(cmd.long ? { long: true } : {}), ...(state.screen ? { screen: state.screen } : {}) }
  } else if (cmd.type === 'type') {
    name = 'type'
    args = { text: cmd.text, ...(cmd.id !== undefined ? { id: cmd.id } : {}), ...(state.screen ? { screen: state.screen } : {}) }
  } else if (cmd.type === 'key') {
    name = 'key'
    args = { key: cmd.key }
  } else if (cmd.type === 'scroll') {
    name = 'scroll'
    args = { direction: cmd.direction, ...(cmd.id !== undefined ? { id: cmd.id } : {}), ...(state.screen ? { screen: state.screen } : {}) }
  } else if (cmd.type === 'open') {
    name = 'open'
    args = cmd.url ? { url: cmd.url } : { app: cmd.app }
  } else if (cmd.type === 'run') {
    name = 'run'
    args = { screen: 'main', steps: cmd.steps.map((c) => normalizeStep(c, state.screen)) }
    timeout = RUN_TIMEOUT
  } else if (cmd.type === 'batch') {
    const steps = cmd.commands.map((c) => {
      if (c.type === 'tap') {
        return { do: 'tap', on: c.id !== undefined ? { screen: state.screen, id: c.id } : { text: c.text }, ...(c.long ? { long: true } : {}) }
      }
      if (c.type === 'type') {
        return { do: 'type', text: c.text, ...(c.id !== undefined ? { on: { screen: state.screen, id: c.id } } : {}) }
      }
      if (c.type === 'key') return { do: 'key', key: c.key }
      if (c.type === 'scroll') return { do: 'scroll', dir: c.direction }
      if (c.type === 'open') return c.url ? { do: 'open', url: c.url } : { do: 'open', app: c.app }
      throw new Error('run 不支持的命令：' + c.type)
    })
    name = 'run'
    args = { screen: 'main', steps }
    timeout = RUN_TIMEOUT
  } else {
    throw new Error('不支持的命令：' + cmd.type)
  }
  const r = await phone.tool(name, args, meta, timeout, signal)
  const text = textOf(r)
  const obs = obsFromResult(text)
  return {
    text: text || (r?.isError ? '手机操控返回了错误' : 'ok'),
    screen: lastScreenId(text) ?? state.screen,
    ...(obs ? { obs } : {}),
  }
}

function promptFor(goal, obs, log, round, maxRounds) {
  const history = log.slice(-4).map((e) => `${e.command} -> ${e.result}`).join('\n') || '(无)'
  return [
    '你是 Android 手机屏幕操作代理。只输出命令，一行一条，不要 Markdown 或解释。',
    '命令：tap N|"文字"；longpress N；type "文字"|N "文字"；press back|home|recents|notifications；scroll up|down [N]；open "应用/URL"；wait 毫秒；run <简单命令; 简单命令; ...>；done "总结"；handoff "原因"。',
    '可预见的多步操作用 run 打包，例如 run open "设置" ; tap "WLAN" ; tap "蓝牙"。最多 12 步，用分号分隔；只能放 open/tap/type/press/scroll，不要放 read、wait、done，也不要写 JSON。run 出错时下一轮根据错误调整，不要直接 done。',
    '如果整个任务能用一个 run 完成，优先只输出那一条 run；只有需要看结果或 run 失败时才下一轮。',
    '一轮内可以输出多条命令；连续的可预见动作会被合并成一次 run 执行。动作结果会在下一轮作为当前屏幕给你；如果当前屏幕已经满足目标就直接 done，不要重复已经成功的动作。',
    '总结和回复里不要出现账号名、手机号、地址等个人信息，用「账号信息」等泛称代替。',
    '密码/验证码/付款/登录用 handoff。每轮最多12条命令。',
    `目标：${goal}`,
    `第 ${round}/${maxRounds} 轮。最近结果：`,
    history,
    '当前屏幕（元素编号只在本屏有效）：',
    String(obs || '').slice(0, MAX_OBS) || '(没有读到屏幕)',
  ].join('\n')
}

const FAST_ROUTES = [{ provider: 'deepseek-account', model: 'deepseek-flash' }]

function pickRoute(ctx, exec, args) {
  const p = typeof args.planner_provider === 'string' ? args.planner_provider.trim() : ''
  const m = typeof args.planner_model === 'string' ? args.planner_model.trim() : ''
  if ((p && !m) || (!p && m)) throw new Error('planner_provider 和 planner_model 需要同时提供')
  if (p) return { provider: p, model: m }
  try {
    const ids = new Set((ctx.llm.listProviders?.() ?? []).map((x) => x.id))
    for (const r of FAST_ROUTES) if (ids.has(r.provider)) return r
  } catch {}
  const cur = exec.agent?.model?.current?.()
  if (!cur?.provider || !cur?.model) throw new Error('无法确定当前模型')
  return { provider: cur.provider, model: cur.model }
}

function planStream(ctx, exec, route, prompt, effort, maxTokens, signal) {
  return ctx.llm.stream({
    provider: route.provider,
    model: route.model,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    maxTokens,
    ...(effort ? { reasoningEffort: effort } : {}),
    ...(exec.agent?.session?.id ? { sessionId: exec.agent.session.id } : {}),
    signal,
  })
}

const commandKey = (c) => {
  if (c.type === 'batch') return 'batch:' + c.commands.map(commandKey).join('|')
  if (c.type === 'run') return 'run:' + JSON.stringify(c.steps)
  const { type, ...rest } = c
  return type + ':' + JSON.stringify(rest)
}
const obsKey = (text) => String(text || '').replace(/屏幕\s+[sb]\d+/g, '屏幕 s?').slice(0, 2000)
const logText = (text) => {
  const raw = String(text || '')
  const at = raw.indexOf('屏幕 ')
  return (at >= 0 ? raw.slice(0, at) : raw).replace(/\s+/g, ' ').trim().slice(0, 100) || 'ok'
}

async function run(ctx, exec, args, signal) {
  const goal = String(args.goal ?? '').trim()
  if (!goal) throw new Error('goal 不能为空')
  const maxRounds = Math.max(1, Math.min(20, Number.isInteger(args.max_rounds) ? args.max_rounds : 8))
  const route = pickRoute(ctx, exec, args)
  const detail = args.detail === true
  const maxTokens = Number.isInteger(args.max_tokens) ? Math.max(64, Math.min(8192, args.max_tokens)) : 1024
  const started = Date.now()
  const timing = { screen_ms: 0, plan_ms: 0, action_ms: 0 }
  const phone = await Phone.open(signal)
  let seq = 0
  const state = { screen: undefined, obs: '' }
  try {
    let t = Date.now()
    const first = await phone.tool('screen', { detail }, requireMeta(exec, ++seq), TIMEOUT, signal)
    timing.screen_ms += Date.now() - t
    const firstText = textOf(first)
    if (first?.isError && (LOCKED.test(firstText) || BUSY.test(firstText))) {
      return {
        ok: false,
        summary: firstText || '读取屏幕失败',
        needs_user: LOCKED.test(firstText) ? '请点亮并解锁手机后重试' : '手机正被另一个对话占用，请稍后再试',
        rounds: 0, commands: 0, log: [],
        timings: { total_ms: Date.now() - started, ...timing },
      }
    }
    state.obs = firstText
    state.screen = first?.isError ? undefined : screenId(firstText)

    let effort
    try {
      const info = await ctx.llm.resolveModelInfo(route.provider, route.model, signal)
      const ids = info?.reasoning?.efforts?.map((e) => e.id) ?? []
      if (ids.includes('off')) effort = 'off'
      else if (ids.length) effort = ids[0]
    } catch {}

    const log = []
    let summary
    let handoff
    let modelOutput
    let rounds = 0
    let lastActionKey
    let lastActionChanged = true
    for (let round = 1; round <= maxRounds; round++) {
      rounds = round
      const prompt = promptFor(goal, state.obs, log, round, maxRounds)
      const planStart = Date.now()
      let actionInPlan = 0
      const stream = planStream(ctx, exec, route, prompt, effort, maxTokens, signal)
      let line = ''
      let allText = ''
      let executed = 0
      let stop = false
      let lastObs
      let pending = []
      let pendingRaw = []

      const isBatchable = (c) =>
        c.type === 'open' || c.type === 'key' ||
        (c.type === 'scroll' && c.id === undefined) ||
        (c.type === 'tap' && c.id === undefined) ||
        (c.type === 'type' && c.id === undefined)

      const executeAction = async (cmd, raw, key) => {
        if (cmd.type !== 'wait' && key && key === lastActionKey && lastActionChanged === false) {
          executed++
          log.push({ command: raw.trim(), result: '重复动作没有改变屏幕，已跳过' })
          state.obs = '(上一条相同动作没有改变屏幕，已跳过。请换策略或 done。)\n' + state.obs
          lastObs = state.obs
          return
        }
        const beforeScreen = state.screen
        const beforeObs = state.obs
        const a = Date.now()
        const res = await execute(phone, cmd, state, exec, ++seq, signal)
        const ms = Date.now() - a
        timing.action_ms += ms
        actionInPlan += ms
        state.screen = res.screen
        if (res.obs) state.obs = res.obs
        lastObs = res.obs
        executed++
        log.push({ command: raw.trim(), result: logText(res.text) })
        if (cmd.type === 'wait') {
          lastActionKey = undefined
          lastActionChanged = true
        } else {
          lastActionKey = key
          lastActionChanged = (res.obs !== undefined ? obsKey(res.obs) !== obsKey(beforeObs) : res.screen !== beforeScreen)
        }
      }

      const runOne = async (cmd, raw) => {
        await executeAction(cmd, raw, commandKey(cmd))
      }

      const flush = async () => {
        if (pending.length === 0) return
        const cmds = pending
        const raws = pendingRaw
        pending = []
        pendingRaw = []
        if (cmds.length === 1) {
          await runOne(cmds[0], raws[0])
          return
        }
        const batch = { type: 'batch', commands: cmds }
        await executeAction(batch, 'run ' + raws.join(' ; '), commandKey(batch))
      }

      const handle = async (cmd, raw) => {
        if (!cmd) return
        if (cmd.type === 'done' || cmd.type === 'handoff') {
          await flush()
          if (cmd.type === 'done') summary = cmd.summary || '任务完成'
          else handoff = cmd.reason || '需要用户操作'
          stop = true
          return
        }
        if (cmd.type === 'batch') {
          await flush()
          await runOne(cmd, raw)
          return
        }
        if (cmd.type === 'wait') {
          await flush()
          await runOne(cmd, raw)
          return
        }
        if (isBatchable(cmd)) {
          pending.push(cmd)
          pendingRaw.push(raw.trim())
          if (pending.length >= 8) await flush()
          return
        }
        await flush()
        await runOne(cmd, raw)
      }

      try {
        outer: for await (const chunk of stream) {
          if (chunk.type === 'text-delta') {
            allText += chunk.text
            line += chunk.text
            let nl
            while ((nl = line.indexOf('\n')) !== -1 && !stop) {
              const raw = line.slice(0, nl)
              line = line.slice(nl + 1)
              await handle(parseCommand(raw), raw)
              if (stop) break
            }
            if (stop) break outer
          } else if (chunk.type === 'finish' && chunk.reason?.kind === 'error') {
            const f = chunk.reason.failure
            throw new Error(`规划模型调用失败：${f?.code ?? 'UNKNOWN'} ${f?.message ?? ''}`.trim())
          } else if (chunk.type === 'finish' && chunk.reason?.kind === 'aborted' && !signal.aborted) {
            throw new Error('规划模型调用被取消')
          }
        }
      } finally {
        timing.plan_ms += Math.max(0, Date.now() - planStart - actionInPlan)
      }
      if (!stop && line.trim()) await handle(parseCommand(line), line)
      await flush()
      if (summary || handoff) break
      if (executed === 0) { summary = '规划模型没有给出可执行命令'; if (allText.trim()) modelOutput = allText.trim().slice(0, 800); break }
      if (!lastObs) {
        t = Date.now()
        const next = await phone.tool('screen', { detail }, requireMeta(exec, ++seq), TIMEOUT, signal)
        timing.screen_ms += Date.now() - t
        const nextText = textOf(next)
        if (next?.isError && (LOCKED.test(nextText) || BUSY.test(nextText))) {
          summary = nextText || '读取屏幕失败'
          handoff = LOCKED.test(nextText) ? '请点亮并解锁手机后重试' : '手机正被另一个对话占用，请稍后再试'
          break
        }
        state.obs = nextText || state.obs
        state.screen = next?.isError ? undefined : (screenId(nextText) ?? state.screen)
      }
    }
    return {
      ok: true,
      summary: summary ?? handoff ?? '达到最大轮数，未确认任务完成',
      ...(handoff ? { needs_user: handoff } : {}),
      rounds,
      commands: log.length,
      log: log.slice(-20),
      timings: { total_ms: Date.now() - started, ...timing },
      ...(modelOutput ? { model_output: modelOutput } : {}),
    }
  } finally {
    phone.close()
  }
}

const render = (value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]

export function apply(ctx) {
  ctx.tools.register(defineTool({
    name: 'freefall_run',
    host: 'independent',
    timeoutMs: 600_000,
    description: '用 Freefall 方式操作手机：在一个工具调用里循环“读屏 → 规划模型流式输出命令 → 执行 → 再观察”。可用 run 把可预见的连续步骤打包成一次手机原生 run（最多 30 步），减少模型往返；默认优先用 deepseek-account/deepseek-flash 快模型（找不到则用当前对话模型），并降到最低推理档；一轮内的连续动作会自动合并成一次 run。密码、验证码、付款和登录交还用户。',
    parameters: {
      goal: { type: 'string', required: true, description: '要完成的手机任务。' },
      max_rounds: { type: 'integer', description: '最多规划几轮，默认 8，范围 1–20。' },
      planner_provider: { type: 'string', description: '规划模型 provider（可选）；和 planner_model 一起提供。' },
      planner_model: { type: 'string', description: '规划模型 model（可选）；和 planner_provider 一起提供。' },
      detail: { type: 'boolean', description: '读屏是否带坐标，默认 false 更快。' },
      max_tokens: { type: 'integer', description: '规划模型单轮最大输出 token，默认 1024。' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => render(value) },
    isConcurrencySafe: () => false,
    execute: (args, exec) => run(ctx, exec, args, exec.signal),
  }))

  ctx.tools.register(defineTool({
    name: 'freefall_probe',
    host: 'independent',
    timeoutMs: 300_000,
    description: '检查 Freefall 手机操控桥：读取一次当前屏幕。仅排查时使用。',
    parameters: {},
    output: { schema: { type: 'json' }, render: (_args, value) => render(value) },
    isConcurrencySafe: () => false,
    async execute(_args, exec) {
      const phone = await Phone.open(exec.signal)
      try {
        const r = await phone.tool('screen', { detail: false }, requireMeta(exec, 1), TIMEOUT, exec.signal)
        const text = textOf(r)
        const id = screenId(text)
        return { ok: !r?.isError, text: text.slice(0, 1200), ...(id ? { screenId: id } : {}) }
      } finally {
        phone.close()
      }
    },
  }))

  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.on('ff-insert', () => ({ insert: '用 Freefall 手机模式完成这个任务：' }))
    ctx.dshGo.strip('ff-strip', (_scope, emit) => {
      emit({ text: 'Freefall 手机' })
      return () => {}
    })
    ctx.dshGo.panel('ff-panel', {
      view: () => ({
        type: 'stack',
        title: 'Freefall 手机',
        children: [
          { type: 'text', text: '让 DSH 用 Freefall 方式操作这台手机：观察屏幕 → 模型流式逐行输出命令 → 收到一行执行一行 → 再观察。' },
          { type: 'keyValue', items: [['入口', '让 AI 调用 freefall_run'], ['控制', 'DSH Go 手机操控'], ['安全', '沿用手机操控确认']] },
          { type: 'callout', text: '需要开启 DSH 手机操控并保持解锁；密码、验证码和付款会交还给你。', tone: 'info' },
        ],
      }),
      data: (_scope, emit) => {
        emit({})
        return () => {}
      },
    })
  })
}
