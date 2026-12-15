import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply, resolveConfig, name, inject } from '../lib/index.js'
import { ImaBridge, checkFiles, isCdpAlive, DEFAULT_PORT, DEFAULT_HOME } from '../lib/bridge.mjs'

/** 记录注册了哪些工具的假 ctx。 */
function fakeCtx() {
  const tools = []
  return {
    tools: { register: (t) => { tools.push(t); return () => {} } },
    registered: tools,
  }
}

test('插件元信息', () => {
  assert.equal(name, 'dsh-ima-chat')
  assert.deepEqual(inject, ['tools'])
})

test('resolveConfig 给出可用默认值', () => {
  const c = resolveConfig({})
  assert.equal(c.enabled, true)
  assert.equal(c.cdpPort, DEFAULT_PORT)
  assert.equal(c.cdpPort, 9339)
  assert.ok(c.chromeExe.toLowerCase().endsWith('chrome.exe'))
  assert.equal(c.homeUrl, DEFAULT_HOME)
  assert.equal(c.homeUrl, 'https://ima.qq.com/')
  assert.equal(c.timeoutMs, 180000)
  assert.equal(c.autoLaunch, true)
  assert.equal(c.appMode, true)
  assert.equal(c.model, 'Hy4')
  assert.equal(c.thinking, 'deep')
})

test('resolveConfig 接受覆盖，并拒绝无效数值', () => {
  const c = resolveConfig({
    cdpPort: 9447,
    timeoutMs: 90000,
    autoLaunch: false,
    appMode: false,
    profileDir: '  D:\\tmp\\ima  ',
  })
  assert.equal(c.cdpPort, 9447)
  assert.equal(c.timeoutMs, 90000)
  assert.equal(c.autoLaunch, false)
  assert.equal(c.appMode, false)
  assert.equal(c.profileDir, 'D:\\tmp\\ima')

  const bad = resolveConfig({ cdpPort: -5, timeoutMs: 'x' })
  assert.equal(bad.cdpPort, DEFAULT_PORT)
  assert.equal(bad.timeoutMs, 180000)
})

test('enabled:false 时一个工具都不注册', () => {
  const ctx = fakeCtx()
  apply(ctx, { enabled: false })
  assert.equal(ctx.registered.length, 0)
})

test('注册 ima_chat 与 ima_status', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  assert.deepEqual(ctx.registered.map((t) => t.name).sort(), ['ima_chat', 'ima_status'])
})

test('ima_chat 的 schema 声明 prompt / files / session / timeout_ms', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'ima_chat')
  const props = chat.parameters.properties
  assert.ok(props.prompt, '缺 prompt')
  assert.ok(props.files, '缺 files')
  assert.ok(props.session, '缺 session')
  assert.ok(props.timeout_ms, '缺 timeout_ms')
  // ima 是同步问答，没有异步取结果的 wait / read
  assert.equal(props.wait, undefined)
  assert.equal(props.read, undefined)
  assert.ok(props.model, '缺 model')
  assert.ok(props.thinking, '缺 thinking')
  assert.deepEqual(props.thinking.enum, ['deep', 'fast'])
})

test('参数描述写清 1 万字符上限与附件走全文', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'ima_chat')
  const props = chat.parameters.properties
  assert.match(props.prompt.description, /9000|1 万/)
  assert.match(props.files.description, /全文/)
  assert.match(props.files.description, /附件上传/)
})

test('工具描述说明为什么走网页版而不是客户端', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'ima_chat')
  assert.match(chat.description, /ima 网页版/)
  assert.match(chat.description, /1 万字符|9000/)
})

test('resolveConfig 只接受 deep / fast，其余回落到默认', () => {
  assert.equal(resolveConfig({ thinking: 'fast' }).thinking, 'fast')
  assert.equal(resolveConfig({ thinking: 'deep' }).thinking, 'deep')
  assert.equal(resolveConfig({ thinking: 'slow' }).thinking, 'deep')
  assert.equal(resolveConfig({ model: '  GLM-5.3-Flash  ' }).model, 'GLM-5.3-Flash')
  // model 空串是「不动」，保留页面上当前选中的模型
  assert.equal(resolveConfig({ model: '' }).model, '')
  assert.equal(resolveConfig({}).model, 'Hy4')
})

test('参数描述写清默认模型与思考模式', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'ima_chat')
  const props = chat.parameters.properties
  assert.match(props.model.description, /Hy4/)
  assert.match(props.thinking.description, /深度|deep/)
})

test('checkFiles 校验绝对路径、存在性与目录', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ima-test-'))
  const ok = path.join(dir, 'a.txt')
  fs.writeFileSync(ok, 'hello')

  assert.deepEqual(checkFiles([]), [])
  assert.deepEqual(checkFiles([ok]), [ok])
  assert.throws(() => checkFiles(['relative.txt']), /绝对路径/)
  assert.throws(() => checkFiles([path.join(dir, 'missing.txt')]), /文件不存在/)
  assert.throws(() => checkFiles([dir]), /不接受目录/)
  assert.throws(() => checkFiles(['']), /空值/)
})

test('ask 在本地挡住超过上限的 prompt（不碰页面）', async () => {
  const b = new ImaBridge({ port: 65531 })
  await assert.rejects(
    () => b.ask({ prompt: 'A'.repeat(12000) }),
    /文本太长/,
  )
})

test('ask 拒绝空 prompt', async () => {
  const b = new ImaBridge({ port: 65530 })
  await assert.rejects(() => b.ask({ prompt: '   ' }), /prompt 不能为空/)
})

test('isCdpAlive 对没开的端口返回 false', async () => {
  assert.equal(await isCdpAlive(65529), false)
})

test('currentSessionId 从 /chat/<hex> 里取 id', async () => {
  const b = new ImaBridge({ port: 65528 })
  b.session = { evaluate: async () => 'https://ima.qq.com/chat/6b1ff19a0bcb9017c260a80a2f733c45db69' }
  assert.equal(await b.currentSessionId(), '6b1ff19a0bcb9017c260a80a2f733c45db69')

  b.session = { evaluate: async () => 'https://ima.qq.com/' }
  assert.equal(await b.currentSessionId(), null)
})

test('defaultProfileDir 按机器推导，不写死用户名', () => {
  const p = ImaBridge.defaultProfileDir()
  assert.match(p, /chrome-profile-ima$/)
  // 结果由 LOCALAPPDATA 推出来，所以换台机器自然跟着变；
  // 断言「等于当前机器推出来的值」，而不是「里面不含用户名」——
  // 这台机器用户名就叫 Administrator，含它是正常的。
  const expected = path.join(
    process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '.', 'AppData', 'Local'),
    'dsh',
    'chrome-profile-ima',
  )
  assert.equal(p, expected)
})
