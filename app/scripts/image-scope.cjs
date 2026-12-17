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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scope-ui-'))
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
    for (const width of [320,390,1280]) {
      const page = await browser.newPage({ locale: 'ru-RU', viewport:{width,height:780},hasTouch:true})
      page.setDefaultTimeout(5000)
      const errors = []
      page.on('pageerror', e => errors.push(e.message))
      await page.addInitScript(tok => { localStorage.setItem('remotellm.token',tok); localStorage.setItem('remotellm.headerDials','context') }, cfg.token)
      const scope = page.getByRole('button', { name: /^Откуда сохранять изображения: / })
      const label = { current: 'Текущий проект', projects: 'Все проекты RemoteLLM', all: 'Все локальные изображения' }
      // Значение выбирается в панели (Picker.tsx), после выбора она сама возвращается в «Настройки».
      async function pick(value) {
        await scope.tap()
        await page.getByRole('radio', { name: new RegExp('^' + label[value]) }).tap()
        await scope.waitFor()
      }
      const current = async () => (await scope.getAttribute('aria-label')).match(/: (.+)\. Изменить$/)[1]
      const toggle = page.getByRole('switch', { name: 'Показывать изображения, которые смотрит агент' })
      async function open() {
        await page.goto(url + '/')
        await page.getByRole('button',{name:'Ещё',exact:true}).tap()
        await page.getByRole('dialog',{name:'Ещё'}).getByRole('button',{name:'Настройки',exact:true}).tap()
        await scope.waitFor()
      }
      async function change(action) {
        const [response] = await Promise.all([
          page.waitForResponse(r => r.url().endsWith('/api/settings/tools') && r.request().method()==='PATCH'),
          action()
        ])
        assert.equal(response.status(),200)
        await page.waitForFunction(()=>!document.querySelector('[role=switch][aria-label^="Показывать изображения"]').disabled)
      }
      await open()
      assert.equal(await current(),label.current)
      await change(()=>pick('projects'))
      assert.equal(store.toolSettings().codexImageScope,'projects')
      await change(()=>pick('all'))
      await page.getByText(/даже из личных папок/).waitFor()
      assert.equal(store.toolSettings().codexImageScope,'all')
      assert.ok(await page.locator('.sheet__body').evaluate(el=>el.scrollWidth<=el.clientWidth+1))
      await change(()=>toggle.tap())
      assert.ok(await scope.isDisabled())
      await page.reload()
      await open()
      assert.ok(await scope.isDisabled())
      assert.equal(await current(),label.all)
      await change(()=>toggle.tap())
      await change(()=>pick('current'))
      assert.equal(store.toolSettings().codexImageScope,'current')
      assert.deepEqual(errors,[])
      await page.close()
      console.log(width,'three scopes, warning, disabled state, reload and reset OK')
    }
  } finally {
    await browser.close()
    runtime.shutdown()
    server.close()
    fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:300})
  }
}
run().catch(e=>{console.error(e);process.exitCode=1})
