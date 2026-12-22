// Изображения, которые смотрит Claude, видны в ленте без раскрытия действий.
// Build app and server, then run with playwright-core and local Chrome.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { once } = require('node:events')
const { createServer } = require('node:http')

async function run() {
  const load = name => import(`../../server/dist/src/${name}.js`)
  const [{ loadConfig }, { Store }, { Media }, { Runtime }, { createApi }, { ENGINES }] =
    await Promise.all(['config', 'store', 'media', 'runtime', 'http', 'engines/index'].map(load))
  const agent = (id, agentName) => () => ({ id, agentName, displayName: agentName, permissionModes: ['default'], models: async () => [], start() { throw Error('not used') } })
  ENGINES.claude = agent('claude', 'Claude') // настоящих агентов проверка не запускает
  ENGINES.codex = agent('codex', 'Codex')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-images-'))
  const project = path.join(root, 'Example')
  fs.mkdirSync(project)
  const cfg = loadConfig(path.join(root, 'config.json'))
  Object.assign(cfg, { engine: 'claude', defaultPermissionMode: 'default', autoProjectRoots: [], dataDir: path.join(root, 'data') })
  cfg.projects = cfg.configuredProjects = [{ id: 'demo', name: 'Example', path: project }]
  const store = new Store(cfg.dataDir, { onChat() {}, onEntry() {} })
  const media = new Media(path.join(cfg.dataDir, 'media'))
  const runtime = new Runtime(cfg, store, media, () => {})
  const server = createServer(createApi(cfg, store, runtime, media))
  const { WebSocketServer } = require('../../server/node_modules/ws')
  const sockets = new WebSocketServer({ server })
  sockets.on('connection', socket => socket.once('message', raw => {
    if (JSON.parse(raw).token === cfg.token) socket.send(JSON.stringify({ type: 'hello' }))
  }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port
  const image = media.save(fs.readFileSync(path.join(__dirname, '../public/icon-192.png')), 'image/png')

  function fill(engine) {
    const chat = store.create({ projectId: 'demo', engine, title: 'Снимки ' + engine, permissionMode: 'default' })
    const act = (id, name, summary, images) => {
      store.append(chat.id, { kind: 'tool_use', toolUseId: id, name, summary })
      store.append(chat.id, { kind: 'tool_result', toolUseId: id, isError: false, preview: images ? '' : 'ok', ...(images ? { images } : {}) })
    }
    store.append(chat.id, { kind: 'user', text: 'Проверь экран' })
    act('1', 'Bash', 'npm run shot')
    act('2', 'Read', 'D:/demo/before.webp', [image])
    act('3', 'Bash', 'npm test')
    act('4', 'mcp__browser__screenshot', '{}', [image, image])
    store.append(chat.id, { kind: 'assistant', text: 'Готово' })
    return chat.id
  }
  const chats = { claude: fill('claude'), codex: fill('codex') }

  const browser = await chromium.launch({ channel: 'chrome' })
  try {
    for (const width of [320, 390, 1280]) for (const [engine, name] of [['claude', 'Claude'], ['codex', 'Codex']]) {
      const page = await browser.newPage({ locale: 'ru-RU', viewport: { width, height: 844 }, serviceWorkers: 'block' })
      page.setDefaultTimeout(5000)
      const errors = []
      page.on('pageerror', e => errors.push(e.message))
      await page.addInitScript(token => localStorage.setItem('remotellm.token', token), cfg.token)
      const shown = page.locator('.feed .tool-image')
      const kinds = () => page.locator('.feed .actions__head, .feed .tool-image').evaluateAll(all => all.map(e => e.classList.contains('tool-image') ? 'image' : 'actions'))
      const open = async () => { await page.goto(`${url}/?${Math.random()}#/chat/${chats[engine]}`); await page.locator('.feed .bubble p').getByText('Готово', { exact: true }).waitFor() }

      store.setToolPreviews(true)
      await open()
      assert.deepEqual(await kinds(), ['actions', 'image', 'actions', 'image', 'image'], 'images stand in the feed in their order')
      assert.equal(await shown.first().locator('.tool-image__label').innerText(), name + ' · просмотр изображения')
      await page.waitForFunction(() => [...document.querySelectorAll('.tool-image img')].every(i => i.complete && i.naturalWidth === 192))
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      await shown.first().locator('button').first().click()
      await page.getByText('before.webp').first().waitFor()

      // Выключено: Claude оставляет картинку в карточке действия, Codex скрывает совсем.
      store.setToolPreviews(false)
      await open()
      assert.equal(await shown.count(), 0)
      await page.locator('.actions__head').first().click()
      await page.locator('.action__row').nth(3).waitFor()
      assert.equal(await page.locator('.feed .thumb').count(), engine === 'claude' ? 3 : 0)
      assert.deepEqual(errors, [])
      await page.close()
      console.log(width, name, 'OK')
    }
  } finally {
    await browser.close()
    runtime.shutdown()
    server.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  }
}
run().catch(e => { console.error(e); process.exitCode = 1 })
