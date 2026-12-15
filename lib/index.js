/**
 * dsh-ima-chat —— 让 DSH 里的 agent 用上 ima 网页版（ima.qq.com）。
 *
 * 和 API 的区别：走网页版不消耗 API 额度，用的是账号在网页端的会话。适合把整份
 * 代码文件丢过去做分析——文件内容由插件子进程读出来注入消息，主模型的上下文
 * 一点不涨。
 *
 * 需要登录一次：这个站没有游客模式。登录态存在专用 Chrome 配置目录里。
 *
 * @module dsh-ima-chat
 */
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolveRuntime } from './resolve-node.mjs'

export const name = 'dsh-ima-chat'

/** 需要 DSH 的工具注册表。 */
export const inject = ['tools']

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CHAT_MJS = path.join(HERE, '..', 'tools', 'chat.mjs')

const DEFAULTS = {
  enabled: true,
  cdpPort: 9339,
  chromeExe: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  profileDir: '',
  homeUrl: 'https://ima.qq.com/',
  timeoutMs: 180000,
  autoLaunch: true,
  appMode: true,
  model: 'Hy4',
  thinking: 'deep',
}

/** 合并配置。 */
export function resolveConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d)
  const str = (v, d) => (typeof v === 'string' && v.trim() ? v.trim() : d)
  const bool = (v, d) => (v === undefined ? d : Boolean(v))
  return {
    enabled: bool(c.enabled, DEFAULTS.enabled),
    cdpPort: num(c.cdpPort, DEFAULTS.cdpPort),
    chromeExe: str(c.chromeExe, DEFAULTS.chromeExe),
    profileDir: typeof c.profileDir === 'string' ? c.profileDir.trim() : DEFAULTS.profileDir,
    homeUrl: str(c.homeUrl, DEFAULTS.homeUrl),
    timeoutMs: num(c.timeoutMs, DEFAULTS.timeoutMs),
    autoLaunch: bool(c.autoLaunch, DEFAULTS.autoLaunch),
    appMode: bool(c.appMode, DEFAULTS.appMode),
    model: typeof c.model === 'string' ? c.model.trim() : DEFAULTS.model,
    thinking: c.thinking === 'fast' || c.thinking === 'deep' ? c.thinking : DEFAULTS.thinking,
  }
}

/**
 * 跑一次 tools/chat.mjs，返回它打印的 JSON。
 * @param {{file: string, env: object}} runtime
 * @param {object} payload 传给脚本的 JSON（从 stdin 进）
 * @param {{signal?: AbortSignal, timeoutMs: number}} opts
 */
function runScript(runtime, payload, opts) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (v) => { if (!settled) { settled = true; resolve(v) } }
    let child
    try {
      child = spawn(runtime.file, [CHAT_MJS, '--stdin-json', '--json'], {
        env: runtime.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (e) {
      finish({ ok: false, error: '启动 node 子进程失败: ' + (e?.message || e) })
      return
    }

    const out = []
    const err = []
    child.stdout.on('data', (d) => out.push(d))
    child.stderr.on('data', (d) => err.push(d))

    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      finish({ ok: false, error: `子进程超时（>${Math.round((opts.timeoutMs + 30000) / 1000)}s）` })
    }, opts.timeoutMs + 30000)

    const onAbort = () => {
      try { child.kill() } catch { /* ignore */ }
      finish({ ok: false, error: '调用被取消' })
    }
    if (opts.signal) {
      if (opts.signal.aborted) onAbort()
      else opts.signal.addEventListener('abort', onAbort, { once: true })
    }

    child.on('error', (e) => { clearTimeout(timer); finish({ ok: false, error: 'node 子进程错误: ' + (e?.message || e) }) })
    child.on('close', () => {
      clearTimeout(timer)
      const stdout = Buffer.concat(out).toString('utf8').trim()
      const stderr = Buffer.concat(err).toString('utf8').trim()
      const jsonText = stdout.startsWith('{') ? stdout : (stdout.slice(stdout.indexOf('{')) || '')
      try {
        finish(JSON.parse(jsonText))
      } catch {
        finish({ ok: false, error: (stderr || stdout || '执行失败（无输出）').slice(0, 1200) })
      }
    })

    try {
      child.stdin.write(JSON.stringify(payload))
      child.stdin.end()
    } catch (e) {
      clearTimeout(timer)
      finish({ ok: false, error: '写入子进程失败: ' + (e?.message || e) })
    }
  })
}

/** 生成 ima_chat 的描述。 */
function buildChatDescription() {
  return [
    '把问题发给 ima 网页版（ima.qq.com），拿回它生成的纯文本回答。',
    '走的是网页版账号，不消耗 API 额度。适合让 ima 读整份代码文件做分析、当第二意见。',
    '',
    '传文件：用 `files` 传绝对路径，插件走 ima 的附件上传，模型读的是全文（不是摘要）。',
    '文件不经过你的上下文——`prompt` 里只写要它做什么，不要把文件内容读出来贴进去：',
    '这个编辑器的单条上限只有约 1 万字符，贴长内容会被整段丢掉，而附件不受这个限制。',
    '',
    '需要登录：首次使用前要在那个专用 Chrome 窗口里登录一次 ima 账号，',
    '之后长期复用。没登录时会明确报错，不会静默失败。',
  ].join('\n')
}

const CHAT_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      answer: { type: 'string' },
      files: { type: 'array', items: { type: 'string' } },
      attached: { type: 'number', description: '实际挂上的附件数' },
      prompt_chars: { type: 'number', description: 'prompt 的字符数' },
      model: { type: 'string', description: '模型的处理结果：already / clicked / skipped' },
      thinking: { type: 'string', description: '思考模式的处理结果：already / clicked / skipped' },
      truncated: { type: 'boolean' },
      seconds: { type: 'number' },
      session_id: { type: 'string', description: '会话 id，异步取结果时用它' },
      error: { type: 'string' },
    },
    required: ['ok'],
  },
  render: (_args, value) => {
    if (!value.ok) return [{ type: 'text', text: `ima 调用失败：${value.error || '未知错误'}` }]
    const bits = []
    if (value.seconds) bits.push(`${value.seconds.toFixed(1)}s`)
    if (value.attached) bits.push(`${value.attached} 个附件`)
    if (value.prompt_chars) bits.push(`prompt ${value.prompt_chars} 字符`)
    if (value.model && value.model !== 'skipped') bits.push(`模型 ${value.model}`)
    if (value.thinking && value.thinking !== 'skipped') bits.push(`思考 ${value.thinking}`)
    if (value.truncated) bits.push('被截断')
    return [{ type: 'text', text: `ima 网页版 · ${bits.join(' · ')}\n\n${value.answer || ''}` }]
  },
}

const STATUS_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      cdpAlive: { type: 'boolean' },
      port: { type: 'number' },
      pageFound: { type: 'boolean' },
      signedOut: { type: 'boolean' },
      url: { type: 'string' },
      chromeExeExists: { type: 'boolean' },
      profileDirExists: { type: 'boolean' },
      hint: { type: 'string' },
    },
    required: ['cdpAlive', 'port', 'pageFound'],
  },
  render: (_a, v) => [{
    type: 'text',
    text: v.cdpAlive
      ? `ima：端口 ${v.port} 在线${v.pageFound ? '，页面已就绪' : '，但没有找到聊天页'}${v.signedOut ? '，当前未登录' : ''}`
      : `ima：端口 ${v.port} 没有响应（下次调用会自动拉起 Chrome）`,
  }],
}

/**
 * 注册工具。
 * @param {object} ctx DSH 上下文
 * @param {object} rawConfig 插件配置
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  if (!config.enabled) return

  let runtimePromise = null
  const getRuntime = () => {
    if (!runtimePromise) runtimePromise = resolveRuntime()
    return runtimePromise
  }

  ctx.tools.register({
    name: 'ima_chat',
    description: buildChatDescription(config),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        prompt: {
          type: 'string',
          description: '要问 ima 的问题或指令。上限 9000 字符——实测这个编辑器一次只能吃下约 1 万字符，'
            + '1.5 万起整段丢弃且不报错。要让它读长内容就用 files 传路径，不要贴进这里。',
        },
        session: {
          type: 'string',
          description: '会话 id（上一次调用返回的 session_id）。给 read: true 时用它定位要读哪个会话。',
        },
        model: {
          type: 'string',
          description: '用哪个模型。可选：Hy4（默认）、Hy4 flash、DeepSeek-V4.1-Flash、GLM-5.3-Flash。'
            + '每次发送前摆正，不传就用配置里的默认值。',
        },
        thinking: {
          type: 'string',
          enum: ['deep', 'fast'],
          description: '思考模式：deep（深度思考，默认）/ fast（快速）。'
            + '深度模式会先想再答，读代码、做分析更准，但慢一些。',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: '随任务上传的本地文件绝对路径。走的是附件上传而不是把内容拼进消息，所以不受 '
            + 'prompt 的字符上限约束。ima 读的是全文而不是摘要（实测 17KB 文档里中间和末尾的标记'
            + '都能答对）。支持 PDF/Word/Excel/PPT/MD/TXT/CSV/图片/音视频等；'
            + '传文件时 prompt 里只写要它做什么。',
        },
        timeout_ms: {
          type: 'number',
          description: `等待上限（毫秒），默认 ${config.timeoutMs}。带附件时会先等它解析完再发送，`
            + '17KB 文档实测约 20 秒，大文件建议给 300000。',
        },
      },
      required: [],
    },
    output: CHAT_OUTPUT,
    async execute(args, exec) {
      const sessionArg = typeof args?.session === 'string' ? args.session : ''
      const timeoutMs = Number(args?.timeout_ms) > 0 ? Number(args.timeout_ms) : config.timeoutMs
      const runtime = await getRuntime()
      const prompt = typeof args?.prompt === 'string' ? args.prompt : ''
      if (!prompt.trim()) throw new Error('prompt 不能为空')
      const files = Array.isArray(args?.files) ? args.files.map((f) => String(f ?? '')).filter(Boolean) : []

      const r = await runScript(runtime, {
        prompt,
        files,
        timeoutMs,
        session: sessionArg,
        model: typeof args?.model === 'string' ? args.model : config.model,
        thinking: typeof args?.thinking === 'string' ? args.thinking : config.thinking,
        cdpPort: config.cdpPort,
        chromeExe: config.chromeExe,
        homeUrl: config.homeUrl,
      }, { signal: exec?.signal, timeoutMs })

      if (!r.ok) {
        return { ok: false, ...(r.error ? { error: String(r.error) } : {}) }
      }
      return {
        ok: true,
        answer: String(r.answer ?? ''),
        ...(Array.isArray(r.files) && r.files.length ? { files: r.files.map(String) } : {}),
        ...(Number.isFinite(Number(r.attached)) ? { attached: Number(r.attached) } : {}),
        ...(Number.isFinite(Number(r.promptChars)) ? { prompt_chars: Number(r.promptChars) } : {}),
        ...(r.model ? { model: String(r.model) } : {}),
        ...(r.thinking ? { thinking: String(r.thinking) } : {}),
        ...(r.truncated === undefined ? {} : { truncated: Boolean(r.truncated) }),
        ...(Number.isFinite(Number(r.seconds)) ? { seconds: Number(r.seconds) } : {}),
        ...(r.sessionId ? { session_id: String(r.sessionId) } : {}),
      }
    },
  })

  ctx.tools.register({
    name: 'ima_status',
    description: '检查 ima 网页版的 CDP 连接状态：端口是否在监听、页面是否就绪、是否停在登录页。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: STATUS_OUTPUT,
    async execute() {
      const { ImaBridge } = await import('./bridge.mjs')
      const bridge = new ImaBridge({
        port: config.cdpPort,
        chromeExe: config.chromeExe,
        profileDir: config.profileDir,
        homeUrl: config.homeUrl,
        autoLaunch: false,
      })
      const r = await bridge.status()
      const hint = !r.cdpAlive
        ? '端口没有响应；下次 ima_chat 会自动拉起 Chrome。'
        : (r.signedOut ? '当前停在登录页，需要在这个窗口里登录一次。' : '')
      return {
        cdpAlive: Boolean(r.cdpAlive),
        port: Number(r.port) || config.cdpPort,
        pageFound: Boolean(r.pageFound),
        ...(r.signedOut === undefined ? {} : { signedOut: Boolean(r.signedOut) }),
        ...(r.url ? { url: String(r.url) } : {}),
        ...(r.chromeExeExists === undefined ? {} : { chromeExeExists: Boolean(r.chromeExeExists) }),
        ...(r.profileDirExists === undefined ? {} : { profileDirExists: Boolean(r.profileDirExists) }),
        ...(hint ? { hint } : {}),
      }
    },
  })
}
