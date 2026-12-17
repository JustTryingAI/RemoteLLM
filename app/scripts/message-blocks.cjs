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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'blocks-ui-'))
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
  const first = 'В пятницу в 15:00 покажем, как начать задачу с телефона и продолжить на компьютере.'
  const second = 'Встреча займёт двадцать минут. Оставим время на вопросы и разберём примеры из чата. Если хотите показать свой проект, пришлите ссылку до четверга. Запись и примеры отправим в общий чат. Если не сможете прийти, оставьте вопросы заранее. Мы ответим на них во второй части встречи.'
  const quote = first + '\n\n' + second
  const code = [
    'def agenda(items):',
    '    for item in items:',
    '        print(item)',
    '',
    'steps = [',
    '    "Открыть проект",',
    '    "Проверить чат",',
    '    "Сравнить ответы",',
    '    "Собрать вопросы",',
    '    "Обсудить идеи",',
    ']',
    '',
    'print("План демо")',
    'agenda(steps)',
  ].join('\n')
  const add = text => store.append(chat.id, {kind:'assistant',text})
  add('Короткий блок\n\n~~~text\nСтрока 1\nСтрока 2\nСтрока 3\nСтрока 4\n~~~')
  add('Текст приглашения\n\n> ' + first + '\n>\n> ' + second + '\n\nПрограмма встречи\n\n~~~python\n' + code + '\n~~~')
  const browser = await chromium.launch({channel:'chrome'})
  try {
    for (const width of [390,320,1280]) {
      const page = await browser.newPage({ locale: 'ru-RU', viewport:{width,height:844},hasTouch:true})
      const errors = []
      page.on('pageerror', e => errors.push(e.message))
      page.setDefaultTimeout(4000)
      await page.addInitScript(token => {
        localStorage.setItem('remotellm.token',token)
        localStorage.setItem('remotellm.headerDials','context')
        Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{
          if (window.deny) throw Error('permission')
          window.copied=text
        }}})
      },cfg.token)
      await page.goto(url+'/#/chat/'+chat.id)
      const blocks=page.locator('.message-block')
      await blocks.nth(2).waitFor()
      await page.waitForTimeout(380)
      assert.equal(await blocks.count(),width===390?3:5)
      await blocks.nth(2).locator('.hljs-keyword').first().waitFor()
      assert.equal(await blocks.first().getAttribute('data-language'),null)
      assert.equal(await blocks.first().locator('button').count(),1)
      for (const [index,expected] of [[2,code],[1,quote]]) {
        const block=blocks.nth(index)
        const copies=block.locator('.block-copy')
        const toggle=block.locator('.block-toggle')
        const frame=block.locator('.block-frame')
        const height=()=>frame.evaluate(e=>e.offsetHeight)
        const copy=async button=>{
          await page.evaluate(()=>window.copied=null)
          await button.tap()
          await page.waitForFunction(()=>window.copied!==null)
          assert.equal(await page.evaluate(()=>window.copied),expected)
        }
        assert.equal(await copies.count(),1)
        await copy(copies.first())
        if (!await toggle.count()) {
          assert.ok(index===1 && width===1280)
          continue
        }
        const small=await height()
        await toggle.tap()
        await page.waitForTimeout(320)
        assert.ok(await height()>small)
        assert.equal(await copies.count(),2)
        assert.equal(await toggle.getAttribute('aria-expanded'),'true')
        await copy(copies.last())
        await toggle.tap()
        await page.waitForTimeout(400)
        assert.equal(await height(),small)
        assert.equal(await copies.count(),1)
        assert.equal(await toggle.evaluate(el=>getComputedStyle(el).backgroundColor),'rgba(0, 0, 0, 0)')
      }
      if (width===390) {
        const send = event => {
          for (const ws of sockets.clients) ws.send(JSON.stringify({chatId:chat.id,...event}))
        }
        let text=''
        const push = part => { text+=part; send({type:'delta',text:part}) }
        push('> '+quote.replaceAll('\n','\n> ')+'\n\n~~~python\n'+code+'\n')
        const live=page.locator('.bubble:has(.stream__cursor)')
        const toggles=live.locator('.block-toggle')
        await toggles.nth(1).waitFor()
        const control=await toggles.first().elementHandle()
        const preview=live.locator('pre .block-frame')
        const before=await preview.evaluate(e=>e.offsetHeight)
        const stream=async (start,end)=>{
          for(let i=start;i<=end;i++){
            push('print('+i+')\n')
            await page.waitForTimeout(25)
          }
        }
        await Promise.all([stream(1,16),toggles.first().tap()])
        assert.equal(await preview.evaluate(e=>e.offsetHeight),before)
        assert.ok(await control.evaluate(el=>el.isConnected),'stream replaced the toggle')
        assert.equal(await toggles.first().getAttribute('aria-expanded'),'true')
        await Promise.all([stream(17,36),toggles.nth(1).tap()])
        assert.ok(await preview.evaluate(e=>e.offsetHeight)>before)
        assert.equal(await toggles.nth(1).getAttribute('aria-expanded'),'true')
        await Promise.all([stream(37,56),toggles.nth(1).tap()])
        assert.equal(await preview.evaluate(e=>e.offsetHeight),before)
        push('~~~\n\nГотово')
        await page.waitForTimeout(350)
        assert.equal(await toggles.nth(1).getAttribute('aria-expanded'),'false')
        send({type:'entry',entry:add(text)})
        await live.waitFor({state:'detached'})
        assert.ok(await control.evaluate(el=>el.isConnected && el.getAttribute('aria-expanded')==='true'),'lost expanded quote on final entry')
        assert.equal(await blocks.last().locator('.block-toggle').getAttribute('aria-expanded'),'false')
        await blocks.last().locator('.block-copy').tap()
        assert.ok((await page.evaluate(()=>window.copied)).endsWith('print(56)'))
        console.log('stream: toggle identity, state, final entry and copy OK')
      }
      await page.evaluate(()=>window.deny=true)
      await blocks.first().locator('.block-copy').tap()
      await page.getByText('Не удалось скопировать',{exact:true}).waitFor()
      assert.deepEqual(errors,[])
      console.log(engine,width,'copy, expand, collapse, denial OK')
      await page.close()
    }
  } finally {
    await browser.close()
    runtime.shutdown()
    server.close()
    fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:300})
  }
}
run('claude').then(()=>run('codex')).catch(e=>{console.error(e);process.exitCode=1})
