# dsh-ima-chat

把腾讯 **ima 网页版**（`ima.qq.com`）接进 DeepSeek Harness：agent 一句话 `ima_chat`，问题转给 ima，拿回它的文字回答；能用 `files` 传文件让它读完再答。

基于 CDP 驱动一个专用 Chrome 配置目录，复用网页里的登录态，不需要 API Key。

## 为什么是网页版，不是桌面客户端

本机装了 ima 桌面客户端（`E:\software\ima.copilot\`），它确实是完整的 Chrome 内核（目录里有 `chrome.dll`、`chrome_elf.dll`、`chrome_100_percent.pak`、`chrome_pwa_launcher.exe`，版本目录 `150.0.7871.5621`），看着应该能像豆包那样用 `--remote-debugging-port` 驱动。

实测不行。带调试端口启动后，stderr 里是这句话：

```
DevTools remote debugging is disallowed by the system admin.
```

端口不起，只监听自己的应用端口 `127.0.0.1:5286`（`Server: sctun`，内部隧道服务）。查过注册表，`HKLM\SOFTWARE\Policies\Google` 和 `HKCU\...\Policies\ima` 都不存在——所以**不是组策略挡的**，是 ima 编译时就把远程调试关掉了，改配置改不了。`--remote-debugging-pipe` 那条通道也试过，0 回包。

网页版反而干净：`ima.qq.com` 就是同一套 chat 前端（加载的是 `fe-static.ima.myqcloud.com/ima/assets/chat/`），输入框、发送、附件一应俱全。

## 关键设计：files 走附件上传

不把文件内容拼进消息，而是走 ima 自己的附件上传。原因是字符上限差了两个数量级：

| 路径 | 上限 | 超了会怎样 |
|---|---|---|
| 拼进 prompt（注入） | **约 1 万字符** | 编辑器整段丢弃，不报错 |
| `files` 附件上传 | 不受这个限制 | — |

注入上限的实测：插入 1 万字符正常，1.5 万、2 万、3 万、6 万全部失败——不是截断到某个值，是编辑器里**一个字符都留不下**。所以插件在 9000 字符处本地拦截，报错里直接让你改用 `files`。

## 模型与思考模式

输入框底部那颗「Hy4 深度」按钮会展开一个面板，里面有三样东西：联网搜索开关、思考模式（快速 / 深度）、模型列表（Hy4 flash / Hy4 / DeepSeek-V4.1-Flash / GLM-5.3-Flash）。

插件每次发送前都会把模型和思考模式摆到配置要求的值：

| 配置 | 默认 | 说明 |
|---|---|---|
| `model` | `Hy4` | 空串 = 不动，保留页面上当前选择 |
| `thinking` | `deep` | `deep` = 深度思考，`fast` = 快速 |

调用时也可以用 `model` / `thinking` 参数临时覆盖。模型名写错会直接报错并列出可选值，不会静默用别的模型。

**深度模式的代价**：单次问答从几秒变成三十多秒。要等思考过程跑完、正文写完，还要等它把发送按钮从「停止」换回「发送」——只看文本稳定会误判成完成，把思考过程当答案返回。插件用发送按钮的状态判断是否还在生成。

## 实测（2026-12-14）

| 项 | 结果 |
|---|---|
| 上传 17KB `.md` | **读全文**，中途和末尾两个标记模型都答对了 |
| 耗时 | 17KB 文档约 20 秒（含附件解析）；深度模式下简单问答约 35 秒 |
| 模型 | `Hy4`（默认）/ `Hy4 flash` / `DeepSeek-V4.1-Flash` / `GLM-5.3-Flash` |
| 思考模式 | `deep`（默认，先想再答，答案前有一段思考过程）/ `fast` |
| 单条 prompt 上限 | 约 1 万字符（实测 1 万通过、1.5 万起整段丢弃） |
| 附件格式 | PDF/Word/Excel/PPT/MD/TXT/CSV/图片/音视频/XMind/EPUB |

回答质量：问 17KB 文档里的两个埋点标记，答 `MID-4K7Q, END-9WX2`，两个都对。

## 需要登录一次

网页版没有游客模式，未登录时页面上只有「登录」入口。用插件拉起那个 Chrome 窗口登录一次即可，登录态存进专用配置目录（`%LOCALAPPDATA%\dsh\chrome-profile-ima`），之后长期复用。

没登录时插件会明确报错并给出启动命令，不会静默失败。

## 安装

```bash
# 1. link 到源码目录
dsh plugin --profile desktop add "link:D:\docker_and_big_models\开源仓库-分析区\dsh-ima-chat"

# 2. 在 ~/.dsh/profiles/desktop/package.json 的 dsh.profile.bundles 里加一行
#    "dsh-ima-chat"
```

也可以用 `cordis.patch.yml` 走 bundle patch。改完重启 DSH 生效。

## 工具

| 工具 | 作用 |
|---|---|
| `ima_chat` | 提问并拿回回答；`files` 传文件让它读完再答 |
| `ima_status` | 端口是否在监听、页面是否就绪、是否停在登录页 |

### ima_chat

```js
ima_chat({
  prompt: '这份文件里 SPI 驱动的 probe 流程分几步？',
  files: ['D:/proj/linux/drivers/spi/spi-rockchip.c'],
  timeout_ms: 300000,
})
```

- `prompt`：上限 9000 字符。长材料用 `files`，不要贴进来。
- `files`：绝对路径。走附件上传，模型读全文。
- `session`：接着某个已有会话问。不传就新开一个。
- `model`：用哪个模型。默认 `Hy4`。
- `thinking`：`deep`（默认）/ `fast`。
- `timeout_ms`：默认 180000。深度模式建议给 300000。

返回 `text`（正文）、`session_id`、`seconds`、`attached`（实际挂上的附件数）、`prompt_chars`。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 关掉就不注册任何工具 |
| `cdpPort` | `9339` | 专用 CDP 端口 |
| `chromeExe` | Chrome 默认路径 | 找不到会明确报错 |
| `profileDir` | 空串 = 自动推导 | 登录态存这里 |
| `homeUrl` | `https://ima.qq.com/` | 每次提问前导航到这里 = 新对话 |
| `timeoutMs` | `180000` | 单次等待上限 |
| `autoLaunch` | `true` | CDP 不通时自动拉起 Chrome |
| `appMode` | `true` | `--app` 独立窗口（无地址栏） |

## 端口分配

六个 chat 插件各占一个，互不干扰：

| 端口 | 插件 |
|---|---|
| 9225 | 豆包（桌面客户端） |
| 9333 | 千问网页版 |
| 9335 | MiniMax |
| 9336 | Qwen4-Max 平台 |
| 9337 | DeepSeek |
| 9338 | StepFun |
| **9339** | **ima（本插件）** |

## 踩过的坑

**1. 客户端 CDP 被编译时禁用**——见上面。别再试 `--remote-debugging-port`。

**2. `execCommand('delete')` 之后光标会丢**。清空输入框后若不把选区重新 collapse 到末尾，`Input.insertText` 无处可插，表现为「输入框清空了，但一个新字符都没进去」。`type()` 里必须先清空、再把光标放回末尾。

**3. TDesign 的菜单项用坐标点击无效**。附件菜单是 `li.t-menu__item`，坐标算得准准的落在元素上，`Input.dispatchMouseEvent` 点下去菜单会关但文件选择器不弹，白等 6 秒也等不到 `input[type=file]`。必须用元素级 `el.click()`。

**4. 不拦原生文件对话框，input 就不出现**。得先 `Page.setInterceptFileChooserDialog({ enabled: true })`；不设的话点击会去弹系统对话框，没人点它，页面卡在等待里，`input[type=file]` 一直不建出来。

**5. 页面没加载完会误判成未登录**。SPA 导航过程中旧 DOM 的「登录」入口还在、编辑器还没建出来，单次判断会把已登录状态误报成未登录。`isSignedOut()` 要求 `document.readyState === 'complete'`，`newChat()` 还要连续命中 8 次才采信。

**6. 附件要等解析完再发送**。刚挂上时卡片显示「解析中」，这时发送模型会读到空附件。`waitAttachments()` 等到文件名都出现且「解析中」消失才返回。

**7. 深度模式下思考过程会被当成答案**。思考内容在 `_blockThinking_` 里，正文还没出现时如果退回读整个回答容器，拿到的就是思考文本；另外正文写完到结束还有几秒，只按「文本稳定 2.5 秒」判断会提前返回。现在 `readAnswer()` 只读非思考块的 `_markdown_`，`waitAnswer()` 还要等发送按钮从停止图标换回 `icon-send`。

## 选择器

| 目标 | 选择器 | 稳定性 |
|---|---|---|
| 输入框 | `div.tiptap.ProseMirror` | 高（tiptap 库自带类名） |
| 发送按钮 | `span[class*="icon-send"]` | 中（图标字体类名） |
| AI 回答容器 | `div[class*="_aiContainer_"]` | 中（哈希类名，取最后一个） |
| 正文 | 其中的 `[class*="_markdown_"]` | 中 |
| 附件按钮 | `div[class*="_fileUploadWrap_"]` | 低（哈希） |
| 附件菜单项 | `li.t-menu__item` 里文字是「本地文件」 | 中（TDesign 通用类名） |
| 新对话 | `div[class*="_newChatWrap_"]` | 低（哈希） |
| 模型/思考面板入口 | `div[class*="_currentChoiceWrap_"]` | 中（哈希） |
| 模型选项 | `div[class*="_modelOption_"]`，选中项带 `_selected_` | 中（哈希） |
| 思考模式 | `div[class*="_thinkModeBtn_"]`，选中项带 `_active_` | 中（哈希） |
| 会话 id | URL 里的 `/chat/<32 位 hex>` | 高 |

## 测试

```bash
node --test tests/plugin.test.mjs
```

16 项离线测试：元信息、配置默认值与覆盖、工具注册、schema 参数、参数描述里的上限、`checkFiles` 校验、超长 prompt 拦截、`currentSessionId` 解析、profile 目录推导。
