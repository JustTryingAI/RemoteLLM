// Build app and server, then run with playwright-core and local Chrome.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { once } = require('node:events')
const { createServer } = require('node:http')

async function run(engine) {
  const { loadConfig } = await import('../../server/dist/src/config.js')
  const { Store } = await import('../../server/dist/src/store.js')
  const { Media } = await import('../../server/dist/src/media.js')
  const { Runtime } = await import('../../server/dist/src/runtime.js')
  const { createApi } = await import('../../server/dist/src/http.js')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'order-ui-'))
  const project = path.join(root, 'Example')
  const dir = project
  fs.mkdirSync(dir, { recursive: true })
  const cfg = loadConfig(path.join(root, 'config.json'))
  cfg.engine = engine
  cfg.projects = cfg.configuredProjects = [{ id: 'demo', name: 'Example', path: project }]
  cfg.autoProjectRoots = []
  cfg.dataDir = path.join(root, 'data')
  const store = new Store(cfg.dataDir, { onChat() {}, onEntry() {} })
  const media = new Media(cfg.dataDir)
  const runtime = new Runtime(cfg, store, media, () => {})
  const chat = runtime.createChat('demo', 'Встреча команды')
  const api = createApi(cfg, store, runtime, media)
  const server = createServer(api)
  const { WebSocketServer } = require('../../server/node_modules/ws')
  const sockets = new WebSocketServer({ server })
  sockets.on('connection', socket => socket.once('message', raw => {
    if (JSON.parse(raw).token === cfg.token) socket.send(JSON.stringify({ type: 'hello' }))
  }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port

  const browser = await chromium.launch({channel:'chrome'})
  try {
    const page=await browser.newPage({ locale: 'ru-RU', viewport:{width:engine === 'claude' ? 320 : 390,height:844},hasTouch:true})
    page.setDefaultTimeout(6500)
    await page.addInitScript(token=>{localStorage.setItem('remotellm.token',token);localStorage.setItem('remotellm.headerDials','context')},cfg.token)
    const send = payload => {
      for (const ws of sockets.clients) ws.send(JSON.stringify({chatId:chat.id,...payload}))
    }
    const add = entry => send({type:'entry',entry:store.append(chat.id,entry)})
    const feed = page.locator('.chat-body .scroll')
    const jump = page.locator('.jump')
    const top = () => feed.evaluate(e => e.scrollTop)
    const gap = () => feed.evaluate(e => e.scrollHeight - e.scrollTop - e.clientHeight)
    async function resume() {
      await jump.click()
      await page.waitForFunction(() => {
        const e = document.querySelector('.chat-body .scroll')
        return e.scrollHeight - e.scrollTop - e.clientHeight < 2
      })
      await jump.waitFor({state:'hidden'})
    }
    const chunk = text => send({type:'delta',text,startedAfterSeq:chat.lastSeq})
    add({kind:'user',text:'Покажи пример'})
    add({kind:'assistant',text:'Строка текста. '.repeat(350)})
    await page.goto(url+'/#/chat/'+chat.id)
    await page.locator('.feed .bubble').last().waitFor()
    await page.waitForTimeout(300)
    assert.ok(await top() > 0 && await gap() < 2)
    // The feed can grow before the scroll event from our own pin is handled.
    // Without a move up such an event must not pause following.
    await feed.evaluate(el => {
      const extra = document.createElement('div')
      extra.style.height = '120px'
      el.append(extra)
      el.dispatchEvent(new Event('scroll'))
      extra.remove()
    })
    await page.waitForTimeout(200)
    assert.equal(await jump.count(), 0, 'growth without a move up keeps following')
    assert.ok(await gap() < 2)
    chunk('Начало ответа. ')
    await page.locator('.stream__cursor').waitFor()
    await page.mouse.move(150,400)
    await page.mouse.wheel(0,-24)
    await jump.waitFor()
    // The wheel handler pauses before Chrome applies the native scroll.
    await page.waitForFunction(() => {
      const el = document.querySelector('.chat-body .scroll')
      return el.scrollHeight - el.scrollTop - el.clientHeight > 2
    })
    const distance = await gap()
    assert.ok(distance > 2 && distance < 80, 'wheel distance: ' + distance)
    const reading = await top()
    chunk('Следующий фрагмент. '.repeat(40))
    await page.waitForTimeout(300)
    assert.ok(Math.abs(await top()-reading) < 2)
    await resume()
    const cdp = await page.context().newCDPSession(page)
    for (const [type,y] of [['touchStart',320],['touchMove',343],['touchMove',359],['touchEnd',0]]) {
      await cdp.send('Input.dispatchTouchEvent', {type,touchPoints:y?[{x:155,y}]:[]})
      await page.waitForTimeout(70)
    }
    await jump.waitFor()
    assert.ok(await gap() > 2)
    await resume()
    chunk('\n\n~~~js\n'+'let example = 1;\n'.repeat(50)+'~~~\n')
    const toggle=page.locator('.block-toggle').last()
    await toggle.waitFor()
    await page.waitForTimeout(400)
    await toggle.click()
    await jump.waitFor()
    await page.waitForTimeout(450)
    assert.equal(await toggle.getAttribute('aria-expanded'),'true')
    assert.ok(await gap() > 80)
    const expanded = await top()
    chunk('Следующий абзац. '.repeat(20))
    await page.waitForTimeout(300)
    assert.ok(Math.abs(await top()-expanded) < 2)
    await resume()
    console.log(engine,'small wheel, touch, streaming, expand during reply and resume OK')
  } finally {
    await browser.close()
    runtime.shutdown()
    server.close()
    fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:300})
  }
}
run('claude').then(()=>run('codex')).catch(e=>{console.error(e);process.exitCode=1})
