/**
 * ima 网页版（ima.qq.com）的 CDP 驱动。
 *
 * 为什么用网页版而不是桌面客户端：客户端虽然也是 Chrome 内核，但远程调试被
 * 编译时禁掉了——带 `--remote-debugging-port` 启动，stderr 直接写
 * 「DevTools remote debugging is disallowed by the system admin.」，端口不起。
 * 组策略注册表里没有任何 Google/ima 项，所以不是策略挡的，改不掉。
 * 网页版反而可以直接用 Chrome 驱动。
 *
 * 需要登录：网页版没有游客模式，未登录时页面只有「登录」入口。登录态存在专用
 * Chrome 配置目录里，登一次之后长期复用。
 *
 * files 走上传附件而不是把内容拼进消息：实测这个编辑器一次只能吃下约 1 万字符
 * （插 1.5 万就一个字符都进不去），拼文件内容根本不够用；而附件上传实测能读到
 * 全文（17KB 文档里中间和末尾的标记模型都答对了）。
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

export const DEFAULT_PORT = 9339
export const DEFAULT_HOME = 'https://ima.qq.com/'
export const DEFAULT_CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

/**
 * 页面选择器集中在这里，改版时只动这一块。
 *
 * ima 的类名几乎都是哈希（`_aiContainer_3d1kb_1`、`_fileUploadWrap_11dut_1`），
 * 只有下面几处既能定位、又不至于因为改版立刻失效。
 */
const SEL = {
  // 编辑器是 tiptap，`div.tiptap.ProseMirror` 是库自带的稳定类名
  composer: 'div.tiptap.ProseMirror',
  // 一轮 AI 回答一个容器，正文在里面的 `[class*="_markdown_"]`
  answer: 'div[class*="_aiContainer_"]',
  // 发送图标（输入框右下角）
  sendIcon: 'span[class*="icon-send"]',
  // 输入框左下角的附件按钮
  attachIcon: 'div[class*="_fileUploadWrap_"]',
  // 左侧「新对话」
  newChat: 'div[class*="_newChatWrap_"]',
  // 输入框底部显示当前模型的那颗按钮（「Hy4 深度」），点它展开设置面板
  modelBtn: 'div[class*="_currentChoiceWrap_"]',
  // 展开后的模型选项，选中项另外带 `_selected_` 类
  modelOption: 'div[class*="_modelOption_"]',
  // 思考模式的两个分段按钮「快速」「深度」，选中的带 `_active_` 类
  thinkBtn: 'div[class*="_thinkModeBtn_"]',
}

/**
 * 单条消息的字符上限。
 *
 * 实测（2026-12-14）：插入 1 万字符正常，1.5 万起编辑器里一个字符都留不下
 * （不是截断，是整段丢弃），2 万、3 万、6 万同样。取 9000 留余量。
 * 只约束 prompt 文本；files 走附件上传，不受这个限制。
 */
const MAX_PROMPT_CHARS = 9000

/**
 * 默认模型与思考模式。
 *
 * 面板里的模型（2026-12-14 实测）：`Hy4 flash`、`Hy4`、`DeepSeek-V4.1-Flash`、
 * `GLM-5.3-Flash`。用户指定的默认是 `Hy4` + 深度思考。
 */
export const DEFAULT_MODEL = 'Hy4'
export const DEFAULT_THINKING = 'deep'

/**
 * 附件菜单里的入口文案。
 *
 * 菜单是 TDesign 的 `li.t-menu__item`。这一项必须用元素级 `click()`，不能按坐标
 * 派发鼠标事件——实测坐标正好落在 LI 上，点下去菜单会关掉但文件选择器不弹，
 * 白等 6 秒也等不到 `input[type=file]`。
 */
const LOCAL_FILE_LABEL = '本地文件'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 一条 CDP 连接。 */
export class CdpSession {
  constructor(ws, target) {
    this.ws = ws
    this.target = target
    this._id = 0
    this._pending = new Map()
    this._closed = false
    ws.addEventListener('message', (ev) => {
      let msg
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '') } catch { return }
      if (msg.id === undefined) return
      const p = this._pending.get(msg.id)
      if (!p) return
      this._pending.delete(msg.id)
      msg.error
        ? p.reject(new Error(`CDP ${p.method}: ${msg.error.message || JSON.stringify(msg.error)}`))
        : p.resolve(msg.result)
    })
    ws.addEventListener('close', () => {
      this._closed = true
      for (const [, p] of this._pending) p.reject(new Error('CDP socket closed'))
      this._pending.clear()
    })
    ws.addEventListener('error', () => { /* close 事件兜底 */ })
  }

  /** 发一条 CDP 命令。 */
  send(method, params = {}, timeoutMs = 20000) {
    if (this._closed) return Promise.reject(new Error('CDP socket closed'))
    const id = ++this._id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id)
        reject(new Error(`CDP ${method} 超时（${timeoutMs}ms）`))
      }, timeoutMs)
      this._pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
        method,
      })
      try { this.ws.send(JSON.stringify({ id, method, params })) }
      catch (e) { clearTimeout(timer); this._pending.delete(id); reject(e) }
    })
  }

  /** 在页面里求值。 */
  async evaluate(expression, timeoutMs = 30000) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    }, timeoutMs)
    if (r.exceptionDetails) {
      const d = r.exceptionDetails
      throw new Error('页面脚本异常: ' + (d.exception?.description || d.text || JSON.stringify(d)).slice(0, 400))
    }
    return r.result?.value
  }

  close() {
    try { this.ws.close() } catch { /* 已关闭 */ }
  }
}

/** CDP 端口是否在监听。 */
export async function isCdpAlive(port, timeoutMs = 1500) {
  try {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), timeoutMs)
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: ctrl.signal })
    clearTimeout(t)
    return r.ok
  } catch {
    return false
  }
}

/** 列出 CDP 页面。 */
export async function listTargets(port) {
  const r = await fetch(`http://127.0.0.1:${port}/json`)
  if (!r.ok) throw new Error(`读取 CDP 页面列表失败（HTTP ${r.status}）`)
  return await r.json()
}

/** 打开一条 WebSocket。 */
function openWebSocket(url, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    const t = setTimeout(() => { try { ws.close() } catch { /* ignore */ } reject(new Error('连接 CDP 超时')) }, timeoutMs)
    ws.addEventListener('open', () => { clearTimeout(t); resolve(ws) }, { once: true })
    ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('连接 CDP 失败')) }, { once: true })
  })
}

/**
 * 校验 files 参数。
 * @param {string[]} files 绝对路径
 * @returns {string[]} 校验后的路径
 */
export function checkFiles(files) {
  if (!Array.isArray(files) || !files.length) return []
  const out = []
  for (const p of files) {
    if (typeof p !== 'string' || !p.trim()) throw new Error('files 里有空值')
    if (!path.isAbsolute(p)) throw new Error(`files 必须是绝对路径：${p}`)
    if (!fs.existsSync(p)) throw new Error(`文件不存在：${p}`)
    const st = fs.statSync(p)
    if (st.isDirectory()) throw new Error(`files 只接受文件，不接受目录：${p}`)
    out.push(p)
  }
  return out
}

/** ima 网页版的驱动。 */
export class ImaBridge {
  constructor(options = {}) {
    this.port = options.port ?? DEFAULT_PORT
    this.chromeExe = options.chromeExe ?? DEFAULT_CHROME
    this.profileDir = options.profileDir || ImaBridge.defaultProfileDir()
    this.homeUrl = options.homeUrl ?? DEFAULT_HOME
    this.timeoutMs = options.timeoutMs ?? 180000
    this.autoLaunch = options.autoLaunch !== false
    this.appMode = options.appMode !== false
    /** 每次发送前摆正的模型名；空串 = 不动 */
    this.model = options.model ?? DEFAULT_MODEL
    /** 每次发送前摆正的思考模式：'fast' | 'deep'；空串 = 不动 */
    this.thinking = options.thinking ?? DEFAULT_THINKING
    this.session = null
  }

  /** 默认配置目录：%LOCALAPPDATA%\dsh\chrome-profile-ima。 */
  static defaultProfileDir() {
    const local = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '.', 'AppData', 'Local')
    return path.join(local, 'dsh', 'chrome-profile-ima')
  }

  /** 确保有带调试端口的页面并连上。 */
  async connect({ launchTimeoutMs = 60000 } = {}) {
    if (!(await isCdpAlive(this.port))) {
      if (!this.autoLaunch) {
        throw new Error(`ima 网页版没有以调试模式运行（127.0.0.1:${this.port} 无响应）。\n` +
          `请手动启动：\n  "${this.chromeExe}" --user-data-dir="${this.profileDir}" --remote-debugging-port=${this.port} --app=${this.homeUrl}`)
      }
      if (!this.chromeExe || !fs.existsSync(this.chromeExe)) {
        throw new Error(`找不到 Chrome 主程序：${this.chromeExe || '(未配置 chromeExe)'}`)
      }
      fs.mkdirSync(this.profileDir, { recursive: true })
      const child = spawn(this.chromeExe, [
        `--remote-debugging-port=${this.port}`,
        `--user-data-dir=${this.profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        // 窗口被遮挡时 Chrome 会判定页面 hidden，SPA 的消息列表可能不渲染
        '--disable-features=CalculateNativeWinOcclusion',
        this.appMode ? `--app=${this.homeUrl}` : this.homeUrl,
      ], { detached: true, stdio: 'ignore' })
      child.unref()
      const deadline = Date.now() + launchTimeoutMs
      while (Date.now() < deadline) {
        if (await isCdpAlive(this.port)) break
        await sleep(600)
      }
      if (!(await isCdpAlive(this.port))) {
        throw new Error(`启动 Chrome 后 ${launchTimeoutMs / 1000}s 内 CDP 仍不可用（端口 ${this.port}）`)
      }
    }

    const targets = await listTargets(this.port)
    const page = targets.find((t) => t.type === 'page' && /ima\.qq\.com/.test(t.url || ''))
      || targets.find((t) => t.type === 'page')
    if (!page) throw new Error('连上了 CDP，但没有任何页面可以操作')
    const ws = await openWebSocket(page.webSocketDebuggerUrl)
    this.session = new CdpSession(ws, page)
    await this.session.send('Runtime.enable').catch(() => {})
    await this.session.send('Page.enable').catch(() => {})
    await this.session.send('DOM.enable').catch(() => {})
    await this.session.send('Page.bringToFront').catch(() => {})
    await this.session.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {})
    return this.session
  }

  close() {
    this.session?.close()
    this.session = null
  }

  /** 现在的页面地址。 */
  async currentUrl() {
    return await this.session.evaluate('location.href').catch(() => '')
  }

  /** 输入框是否已渲染。 */
  async hasComposer() {
    return await this.session.evaluate(`(() => {
      const el = document.querySelector('${SEL.composer}')
      if (!el) return false
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0
    })()`).catch(() => false)
  }

  /**
   * 是否停在未登录状态。
   *
   * 这个判断不能只看「有没有登录按钮」：页面刚导航过去、还没渲染完时，旧 DOM 里
   * 的侧边栏会短暂保留「登录」入口，而编辑器还没建出来，两者一叠加就会把已登录
   * 的状态误判成未登录。所以要求页面确实加载完（readyState 是 complete）。
   */
  async isSignedOut() {
    return await this.session.evaluate(`(() => {
      if (document.readyState !== 'complete') return false
      if (document.querySelector('${SEL.composer}')) return false
      return [...document.querySelectorAll('div,span,a,button')].some((e) => {
        const t = (e.textContent || '').trim()
        const r = e.getBoundingClientRect()
        return t === '登录' && r.width > 0 && r.height > 0
      })
    })()`).catch(() => false)
  }

  /**
   * 开一个新对话。
   *
   * 根路径就是新对话页；导航过去后等编辑器出现。登录态要连续确认若干次才采信，
   * 因为 SPA 导航过程中页面还没渲染完，单次判断会误报。
   */
  async newChat({ timeoutMs = 45000 } = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.session.send('Page.navigate', { url: this.homeUrl }).catch(() => {})
      const deadline = Date.now() + Math.floor(timeoutMs / 2)
      let signedOutHits = 0
      while (Date.now() < deadline) {
        await sleep(500)
        const url = await this.currentUrl()
        if (/^chrome-error:/.test(url)) break
        if (await this.hasComposer()) {
          await sleep(900)
          return true
        }
        if (await this.isSignedOut()) {
          signedOutHits++
          if (signedOutHits >= 8) {
            throw new Error('ima 网页版需要登录。请在这个窗口里登录一次：\n'
              + `  "${this.chromeExe}" --user-data-dir="${this.profileDir}" --remote-debugging-port=${this.port} --app=${this.homeUrl}\n`
              + '登录态会存进专用配置目录，之后不需要再登。')
          }
        } else {
          signedOutHits = 0
        }
      }
    }
    return false
  }

  /** 输入框当前文本长度。 */
  async composerLength() {
    return await this.session.evaluate(`(() => {
      const el = document.querySelector('${SEL.composer}')
      return el ? (el.textContent || '').length : -1
    })()`).catch(() => -1)
  }

  /**
   * 往输入框里打字。
   *
   * 两步都必须做对：
   * 1. 清空旧内容后**把光标重新放到末尾**——只做全选删除的话，选区会落在文档外，
   *    随后的 insertText 无处可插，表现为「输入框清空了，但一个新字符都没进去」。
   * 2. 用 `Input.insertText` 而不是改 innerText：tiptap 的受控状态只认真实输入事件。
   */
  async type(text) {
    const ok = await this.session.evaluate(`(() => {
      const el = document.querySelector('${SEL.composer}')
      if (!el) return false
      el.focus()
      try {
        const s = window.getSelection()
        const r = document.createRange()
        r.selectNodeContents(el)
        s.removeAllRanges()
        s.addRange(r)
        document.execCommand('delete', false, null)
      } catch {}
      const s = window.getSelection()
      const r = document.createRange()
      r.selectNodeContents(el)
      r.collapse(false)
      s.removeAllRanges()
      s.addRange(r)
      return true
    })()`).catch(() => false)
    if (!ok) throw new Error('找不到 ima 输入框（页面结构可能变了，或没停在对话页）')
    await sleep(400)
    await this.session.send('Input.insertText', { text }, 60000)
    await sleep(600)
    return await this.composerLength()
  }

  /** 按坐标真实点一下（React 的 onClick 对合成的 el.click() 有时不买账）。 */
  async clickAt(x, y) {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await this.session.send('Input.dispatchMouseEvent', {
        type, x, y, button: 'left', clickCount: 1,
      })
    }
  }

  /** 找一个元素中心点：给一段返回元素的 JS 表达式。 */
  async centerOf(findExpr) {
    const raw = await this.session.evaluate(`JSON.stringify((() => {
      const el = ${findExpr}
      if (!el) return { found: false }
      const b = el.getBoundingClientRect()
      if (!(b.width > 0 && b.height > 0)) return { found: false }
      return { found: true, x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) }
    })())`).catch(() => null)
    if (!raw) return { found: false }
    try { return JSON.parse(raw) } catch { return { found: false } }
  }

  /** 找一段文字所在的元素中心点。 */
  async centerOfText(text) {
    return await this.centerOf(`[...document.querySelectorAll('div,span,li,button')].find((e) => {
      const t = (e.textContent || '').trim()
      const b = e.getBoundingClientRect()
      return t === ${JSON.stringify(text)} && b.width > 0 && b.height > 0 && e.children.length <= 2
    })`)
  }

  /**
   * 展开模型/思考模式面板。
   *
   * 输入框底部那颗「Hy4 深度」按钮就是入口；面板里同时有联网搜索开关、思考模式和
   * 模型列表。点模型后面板会自动收起，所以每次要改设置前都先确保它开着。
   */
  async openModelPanel() {
    const open = await this.session.evaluate(`document.querySelectorAll('${SEL.modelOption}').length > 0`).catch(() => false)
    if (open) return true
    const btn = await this.centerOf(`document.querySelector('${SEL.modelBtn}')`)
    if (!btn.found) return false
    await this.clickAt(btn.x, btn.y)
    for (let i = 0; i < 12; i++) {
      await sleep(300)
      const now = await this.session.evaluate(`document.querySelectorAll('${SEL.modelOption}').length > 0`).catch(() => false)
      if (now) return true
    }
    return false
  }

  /** 面板里当前选中的模型名；面板没开时返回 null。 */
  async readModel() {
    const v = await this.session.evaluate(`(() => {
      const sel = [...document.querySelectorAll('${SEL.modelOption}')]
        .find((e) => /_selected_/.test((e.className || '').toString()))
      return sel ? (sel.textContent || '').replace(/New$/, '').trim() : null
    })()`).catch(() => null)
    return v || null
  }

  /** 当前思考模式：'fast'（快速）/ 'deep'（深度）/ null；面板没开时返回 null。 */
  async readThinking() {
    const v = await this.session.evaluate(`(() => {
      const btn = [...document.querySelectorAll('${SEL.thinkBtn}')]
        .find((e) => /_active_/.test((e.className || '').toString()))
      const t = btn ? (btn.textContent || '').trim() : ''
      if (t === '快速') return 'fast'
      if (t === '深度') return 'deep'
      return null
    })()`).catch(() => null)
    return v || null
  }

  /** 面板里可选的模型名。 */
  async listModels() {
    const raw = await this.session.evaluate(
      `JSON.stringify([...document.querySelectorAll('${SEL.modelOption}')].map((e) => (e.textContent || '').replace(/New$/, '').trim()))`,
    ).catch(() => null)
    try { return raw ? JSON.parse(raw) : [] } catch { return [] }
  }

  /**
   * 切模型。
   * @param {string} name 模型名，例如 'Hy4'
   * @returns {Promise<'already'|'clicked'|'no-panel'|'skipped'>}
   */
  async setModel(name) {
    const want = String(name || '').trim()
    if (!want) return 'skipped'
    if (!(await this.openModelPanel())) return 'no-panel'
    if ((await this.readModel()) === want) return 'already'
    const r = await this.session.evaluate(`(() => {
      const hit = [...document.querySelectorAll('${SEL.modelOption}')]
        .find((e) => (e.textContent || '').replace(/New$/, '').trim() === ${JSON.stringify(want)})
      if (!hit) return 'not-found'
      hit.click()
      return 'clicked'
    })()`).catch(() => 'error')
    await sleep(700)
    if (r === 'not-found') {
      const models = await this.listModels()
      throw new Error(`ima 里没有模型「${want}」。可选：${models.join('、') || '(没读到，面板可能没打开)'}`)
    }
    return r
  }

  /**
   * 切思考模式。
   * @param {'fast'|'deep'} mode
   * @returns {Promise<'already'|'clicked'|'no-panel'|'skipped'>}
   */
  async setThinkingMode(mode) {
    if (mode !== 'fast' && mode !== 'deep') return 'skipped'
    const label = mode === 'fast' ? '快速' : '深度'
    if (!(await this.openModelPanel())) return 'no-panel'
    if ((await this.readThinking()) === mode) return 'already'
    const r = await this.session.evaluate(`(() => {
      const hit = [...document.querySelectorAll('${SEL.thinkBtn}')]
        .find((e) => (e.textContent || '').trim() === ${JSON.stringify(label)})
      if (!hit) return 'not-found'
      hit.click()
      return 'clicked'
    })()`).catch(() => 'error')
    await sleep(500)
    return r
  }

  /**
   * 发送前摆正模型与思考模式。
   *
   * 默认 `Hy4` + 深度思考。先点思考模式再点模型：点模型后面板会自动收起，最后
   * 那一步顺手把面板也带走，不用再单独关。
   * @param {{ model?: string, thinking?: 'fast'|'deep' }} opts
   * @returns {Promise<{ model: string, thinking: string }>} 每一步的处理结果
   */
  async applyModelSettings({ model = '', thinking = '' } = {}) {
    const wantModel = String(model || '').trim()
    const wantThinking = thinking === 'fast' || thinking === 'deep' ? thinking : ''
    const out = { model: 'skipped', thinking: 'skipped' }
    if (!wantModel && !wantThinking) return out
    if (!(await this.openModelPanel())) {
      throw new Error('打不开 ima 的模型设置面板：输入框底部那颗模型按钮没找到，或者点了没反应（页面结构可能变了）')
    }
    if (wantThinking) out.thinking = await this.setThinkingMode(wantThinking)
    if (wantModel) out.model = await this.setModel(wantModel)
    await this.session.evaluate(`(() => {
      const el = document.querySelector('${SEL.composer}')
      if (el) el.focus()
      return true
    })()`).catch(() => {})
    await sleep(300)
    return out
  }

  /**
   * 挂附件。
   *
   * 流程：点输入框左侧的附件图标 → 弹出菜单 → 点「本地文件」→ 这时才动态建出
   * `input[type=file]`（一开始页面上一个都没有）→ 用 DOM.setFileInputFiles 塞文件。
   *
   * accept 里只列了 pdf/doc/docx/图片/md/txt/xmind/html/epub/音视频，没有代码文件；
   * 但 accept 只过滤「用户在对话框里能选到什么」，setFileInputFiles 是直接设
   * files，不受它限制。
   * @param {string[]} files 绝对路径
   * @returns {Promise<{attached: number, names: string[]}>}
   */
  async attachFiles(files) {
    const list = checkFiles(files)
    if (!list.length) return { attached: 0, names: [] }

    // 0. 接管原生文件选择对话框。
    // 不设这一步时，点「本地文件」会去弹系统对话框，而那个框没人点，页面就卡在
    // 等待里，`input[type=file]` 也就一直不出现（实测等 6 秒都是 0 个）。
    await this.session.send('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => {})

    // 1. 打开附件菜单（图标用坐标点击有效）
    const icon = await this.centerOf(`document.querySelector('${SEL.attachIcon}')`)
    if (!icon.found) throw new Error('找不到 ima 的附件按钮（页面结构可能变了）')
    await this.clickAt(icon.x, icon.y)

    // 2. 等菜单出现，然后用元素级 click 点「本地文件」——坐标点击在这里不生效
    let clicked = 'no-menu'
    for (let i = 0; i < 12; i++) {
      await sleep(500)
      clicked = await this.session.evaluate(`(() => {
        const items = [...document.querySelectorAll('li.t-menu__item')]
        const hit = items.find((e) => (e.textContent || '').trim().includes(${JSON.stringify(LOCAL_FILE_LABEL)}))
        if (!hit) return 'no-menu'
        hit.click()
        return 'clicked'
      })()`).catch(() => 'error')
      if (clicked === 'clicked') break
    }
    if (clicked === 'no-menu') {
      throw new Error(`附件菜单没有弹出来，或者里面没有「${LOCAL_FILE_LABEL}」（页面结构可能变了）`)
    }

    // 3. 等动态建出的 file input，把文件塞进去
    let nodeId = 0
    for (let i = 0; i < 12; i++) {
      await sleep(500)
      const doc = await this.session.send('DOM.getDocument', { depth: -1 })
      const q = await this.session.send('DOM.querySelector', {
        nodeId: doc.root.nodeId,
        selector: 'input[type="file"]',
      })
      nodeId = q?.nodeId || 0
      if (nodeId) break
    }
    if (!nodeId) throw new Error('点了「本地文件」后没有出现文件输入框（页面结构可能变了）')
    await this.session.send('DOM.setFileInputFiles', { files: list, nodeId })

    // 4. 等附件卡片出现、解析完
    const names = list.map((p) => path.basename(p))
    const settled = await this.waitAttachments(names, 90000)
    return { attached: settled.count, names }
  }

  /**
   * 等附件挂上并解析完。
   *
   * 刚挂上时卡片会显示「解析中」，这时发送会让模型读到空附件，所以要等到它消失。
   */
  async waitAttachments(names, timeoutMs = 90000) {
    const started = Date.now()
    let count = 0
    let stableSince = 0
    while (Date.now() - started < timeoutMs) {
      await sleep(1200)
      const st = await this.attachmentState(names).catch(() => ({ count: 0, parsing: false }))
      count = st.count
      if (st.parsing) { stableSince = 0; continue }
      if (count >= names.length) {
        if (!stableSince) { stableSince = Date.now(); continue }
        if (Date.now() - stableSince >= 1500) return { count }
      }
    }
    return { count }
  }

  /** 页面上出现了几个指定附件、是否还在解析。 */
  async attachmentState(names) {
    const raw = await this.session.evaluate(`JSON.stringify((() => {
      const text = document.body.innerText || ''
      const hit = ${JSON.stringify(names)}.filter((n) => text.includes(n))
      return { count: hit.length, parsing: /解析中/.test(text) }
    })())`).catch(() => null)
    if (!raw) return { count: 0, parsing: false }
    try { return JSON.parse(raw) } catch { return { count: 0, parsing: false } }
  }

  /** 点发送。 */
  async submit() {
    const btn = await this.centerOf(`document.querySelector('${SEL.sendIcon}')`)
    if (!btn.found) throw new Error('找不到 ima 的发送按钮（页面结构可能变了）')
    await this.clickAt(btn.x, btn.y)
    await sleep(1000)
    const left = await this.composerLength()
    if (left > 0) {
      // 真实点击没生效时退回元素级 click()
      await this.session.evaluate(`(() => {
        const el = document.querySelector('${SEL.sendIcon}')
        if (el) el.click()
        return true
      })()`).catch(() => {})
      await sleep(900)
    }
    return true
  }

  /** 读最后一条回答的正文。 */
  async readAnswer() {
    const raw = await this.session.evaluate(`(() => {
      const blocks = [...document.querySelectorAll('${SEL.answer}')]
      if (!blocks.length) return JSON.stringify({ count: 0, text: '' })
      const last = blocks[blocks.length - 1]
      // 深度模式下回答前面有一段「思考过程」，它在 _blockThinking_ 里，展开时同样带
      // _markdown_，而且 DOM 顺序在正文之前；不排掉就会把思考过程当答案读回来。
      const mds = [...last.querySelectorAll('[class*="_markdown_"]')]
        .filter((el) => !el.closest('[class*="_blockThinking_"]'))
      // 正文还没出现时返回空串，绝不要退回到整个容器——那样读到的是思考过程。
      const text = mds[0] ? (mds[0].innerText || '').trim() : ''
      return JSON.stringify({ count: blocks.length, text })
    })()`).catch(() => null)
    if (!raw) return { count: 0, text: '' }
    try { return JSON.parse(raw) } catch { return { count: 0, text: '' } }
  }

  /**
   * 是否还在生成。
   *
   * 生成期间 ima 会把发送按钮换成停止图标，`icon-send` 就不在页面上了；回答写完
   * 才换回来。深度模式下这个信号比「文本稳定」可靠：思考阶段正文一直为空，
   * 正文写完到按钮恢复还有几秒收尾。
   */
  async isGenerating() {
    const hasSend = await this.session.evaluate(`!!document.querySelector('${SEL.sendIcon}')`).catch(() => true)
    return !hasSend
  }

  /** 等回答写完。 */
  async waitAnswer({ baselineCount = 0, timeoutMs = 180000, settleMs = 2500 } = {}) {
    const started = Date.now()
    let lastText = ''
    let stableSince = 0
    while (Date.now() - started < timeoutMs) {
      await sleep(700)
      const { count, text } = await this.readAnswer()
      if (count <= baselineCount || !text) {
        lastText = text
        stableSince = 0
        continue
      }
      if (text !== lastText) {
        lastText = text
        stableSince = Date.now()
        continue
      }
      const stableFor = stableSince ? Date.now() - stableSince : 0
      if (stableFor >= settleMs) {
        // 正文稳定后再确认一次是否还在生成；还在生成就继续等，但最多等到稳定 15 秒，
        // 免得按钮判据哪天失效时卡到总超时。
        if (stableFor < 15000 && (await this.isGenerating())) continue
        return { text, truncated: false, seconds: (Date.now() - started) / 1000 }
      }
    }
    if (!lastText) {
      throw new Error(`ima 没有给出回答（等了 ${Math.round((Date.now() - started) / 1000)}s）。`)
    }
    return { text: lastText, truncated: true, seconds: (Date.now() - started) / 1000 }
  }

  /**
   * 当前会话 id。
   *
   * 会话地址形如 `/chat/<32 位十六进制>`；停在新对话页时是根路径。
   * @returns {Promise<string|null>}
   */
  async currentSessionId() {
    const url = await this.currentUrl().catch(() => '')
    const m = String(url || '').match(/\/chat\/([0-9a-f]{16,})/i)
    return m ? m[1] : null
  }

  /**
   * 打开指定会话。
   * @param {string} id 会话 id
   */
  async openSession(id) {
    if (!id) return false
    await this.session.send('Page.navigate', { url: `https://ima.qq.com/chat/${id}` }).catch(() => {})
    const deadline = Date.now() + 40000
    while (Date.now() < deadline) {
      await sleep(500)
      if (await this.hasComposer()) { await sleep(800); return true }
    }
    return false
  }

  /** 提问并拿回答。 */
  async ask({ prompt, files = [], timeoutMs = this.timeoutMs, newChat = true, sessionId = '', model = this.model, thinking = this.thinking } = {}) {
    const t0 = Date.now()
    const text = String(prompt ?? '').trim()
    if (!text) throw new Error('prompt 不能为空')
    if (text.length > MAX_PROMPT_CHARS) {
      throw new Error(`文本太长：${text.length} 字符，超过 ima 输入框上限 ${MAX_PROMPT_CHARS}。\n`
        + '实测这个编辑器一次只能吃下约 1 万字符，1.5 万起就整段丢弃且不报错。\n'
        + '要给它看长内容，用 files 参数传文件路径——附件走上传，实测读全文。')
    }
    if (!this.session) await this.connect()

    if (sessionId) {
      const ok = await this.openSession(sessionId)
      if (!ok) throw new Error(`打不开会话 ${sessionId}（可能已删除或页面没加载完）`)
    } else if (newChat) {
      const ok = await this.newChat()
      if (!ok) throw new Error('没能打开 ima 对话页（页面可能卡住或加载失败）')
    } else if (!(await this.hasComposer())) {
      throw new Error('当前页面没有输入框，可能不在对话页')
    }

    const before = await this.readAnswer()
    // 模型和思考模式跟着账号走，新对话不一定回到默认值，所以每次发送前都摆一次
    const toggles = await this.applyModelSettings({ model, thinking })
    const attached = await this.attachFiles(files)
    await this.type(text)
    const filled = await this.composerLength()
    if (filled <= 0) throw new Error('文本没有进到输入框（编辑器可能没聚焦）')
    await this.submit()

    let sid = null
    for (let i = 0; i < 40; i++) {
      await sleep(300)
      sid = await this.currentSessionId()
      if (sid) break
    }

    const waited = await this.waitAnswer({ baselineCount: before.count, timeoutMs })
    return {
      answer: waited.text,
      truncated: waited.truncated,
      sessionId: sid || (await this.currentSessionId()),
      seconds: (Date.now() - t0) / 1000,
      attached: attached.attached,
      files: attached.names,
      promptChars: text.length,
      model: toggles.model,
      thinking: toggles.thinking,
    }
  }
}
