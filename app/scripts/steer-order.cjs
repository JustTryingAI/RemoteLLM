// Build app and server, then run with playwright-core and local Chrome.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { once } = require('node:events')
const { createServer } = require('node:http')

async function run() {
  const { loadConfig } = await import('../../server/dist/src/config.js')
  const { Store } = await import('../../server/dist/src/store.js')
  const { Media } = await import('../../server/dist/src/media.js')
  const { Runtime } = await import('../../server/dist/src/runtime.js')
  const { createApi } = await import('../../server/dist/src/http.js')
  const { ENGINES } = await import('../../server/dist/src/engines/index.js')
  delete ENGINES.claude // иначе клиент спросит о готовности второго агента и запустит настоящий Claude
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'order-ui-'))
  const project = path.join(root, 'Example')
  const dir = project
  fs.mkdirSync(dir, { recursive: true })
  const cfg = loadConfig(path.join(root, 'config.json'))
  cfg.engine = 'codex'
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
    const page=await browser.newPage({ locale: 'ru-RU', viewport:{width:390,height:844},hasTouch:true})
    page.setDefaultTimeout(3500)
    await page.addInitScript(token=>{localStorage.setItem('remotellm.token',token);localStorage.setItem('remotellm.headerDials','context')},cfg.token)
    const send = payload => {
      for (const ws of sockets.clients) ws.send(JSON.stringify({chatId:chat.id,...payload}))
    }
    const add = entry => send({type:'entry',entry:store.append(chat.id,entry)})
    const steer = text => add({kind:'user',text,delivery:'steer'})
    const bubbles=page.locator('.feed .bubble')
    async function check(expected) {
      await bubbles.nth(expected.length-1).waitFor()
      const texts=await bubbles.evaluateAll(items=>items.map(el=>el.textContent.trim()))
      assert.deepEqual(texts,expected)
    }
    steer('До начала')
    await page.goto(url+'/#/chat/'+chat.id)
    await check(['До начала'])
    const startedAfterSeq=chat.lastSeq
    send({type:'delta',text:'Пишу',startedAfterSeq})
    await check(['До начала','Пишу'])
    steer('Первое')
    steer('Второе')
    await check(['До начала','Пишу','Первое','Второе'])
    send({type:'delta',text:' ответ',startedAfterSeq})
    await page.getByText('Пишу ответ',{exact:true}).waitFor()
    const expected=['До начала','Пишу ответ','Первое','Второе']
    await check(expected)
    add({kind:'assistant',text:'Пишу ответ',startedAfterSeq})
    await page.locator('.stream__cursor').waitFor({state:'detached'})
    await check(expected)
    add({kind:'assistant',text:'Уточнения приняты'})
    expected.push('Уточнения приняты')
    await check(expected)
    await page.reload()
    await check(expected)
    console.log('Steer order OK before stream, during, after commit, next reply and reload')
  } finally {
    await browser.close()
    runtime.shutdown()
    server.close()
    fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:300})
  }
}
run().catch(e=>{console.error(e);process.exitCode=1})
