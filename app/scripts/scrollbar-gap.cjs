// На телефоне полоса прокрутки рисуется поверх содержимого. Она не должна закрывать карточки, кнопки и текст.
// Build app and server, then run with playwright-core and local Chrome.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { once } = require('node:events')
const { createServer } = require('node:http')

const BAR = 8 // ширина полосы в Chrome на Android с запасом, CSS px

/** Прокручиваемые области, у которых содержимое подходит к правому краю ближе, чем на BAR. */
const covered = bar => [...document.querySelectorAll('body *')].flatMap(box => {
  if (!/auto|scroll/.test(getComputedStyle(box).overflowY) || !box.offsetParent && getComputedStyle(box).position !== 'fixed') return []
  const right = box.getBoundingClientRect().right
  const inner = [...box.querySelectorAll('*')].filter(e => {
    const s = getComputedStyle(e), r = e.getBoundingClientRect()
    if (!r.width || !r.height || s.visibility === 'hidden') return false
    const painted = s.backgroundColor !== 'rgba(0, 0, 0, 0)' || parseFloat(s.borderRightWidth) > 0 || s.outlineStyle !== 'none'
    return painted || e.matches('button,input,textarea,svg') || [...e.childNodes].some(n => n.nodeType === 3 && n.data.trim())
  }).filter(e => right - e.getBoundingClientRect().right < bar)
  const names = inner.map(e => `${e.getAttribute('class') || e.tagName} ${Math.round((right - e.getBoundingClientRect().right) * 10) / 10}px`)
  return names.length ? [`${box.getAttribute('class') || box.tagName}: ${[...new Set(names)].slice(0, 3).join(', ')}`] : []
})

async function run() {
  const load = name => import(`../../server/dist/src/${name}.js`)
  const [{ loadConfig }, { Store }, { Media }, { Runtime }, { createApi }, { ENGINES }] =
    await Promise.all(['config', 'store', 'media', 'runtime', 'http', 'engines/index'].map(load))
  const models = Array.from({ length: 12 }, (_, i) => ({ value: 'm' + i, displayName: 'Model ' + i, description: 'A model for everyday coding tasks', effortLevels: ['low', 'medium', 'high'] }))
  const skills = Array.from({ length: 12 }, (_, i) => ({ name: 'skill-' + i, description: 'Проверяет изменения в проекте и пишет краткий отчёт о найденных проблемах' }))
  const hooks = Array.from({ length: 12 }, (_, i) => ({ key: 'k' + i, hash: 'h' + i, title: 'Проверка ' + i, event: 'stop', command: 'check', enabled: true, trusted: true }))
  const engine = id => () => ({
    id, agentName: id === 'codex' ? 'Codex' : 'Claude', displayName: id, permissionModes: ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk'], canSteer: true,
    models: async () => models, skills: async () => skills, projectHooks: async () => hooks, start() { throw Error('not used') },
  })
  Object.assign(ENGINES, { claude: engine('claude'), codex: engine('codex') }) // настоящих агентов проверка не запускает
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scrollbar-'))
  const project = path.join(root, 'Example')
  fs.mkdirSync(project)
  const cfg = loadConfig(path.join(root, 'config.json'))
  Object.assign(cfg, { engine: 'codex', defaultPermissionMode: 'default', autoProjectRoots: [], dataDir: path.join(root, 'data') })
  cfg.projects = cfg.configuredProjects = [{ id: 'demo', name: 'Example', path: project }]
  const store = new Store(cfg.dataDir, { onChat() {}, onEntry() {} })
  const media = new Media(cfg.dataDir)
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
  const chat = store.create({ projectId: 'demo', engine: 'codex', title: 'Проверка полосы', permissionMode: 'default' })
  for (let i = 0; i < 12; i++) {
    store.append(chat.id, { kind: 'user', text: 'Сообщение ' + i })
    store.append(chat.id, { kind: 'assistant', text: 'Ответ на сообщение ' + i })
  }
  for (let i = 0; i < 15; i++) store.create({ projectId: 'demo', engine: 'codex', title: 'Чат ' + i, permissionMode: 'default' })

  // Вопрос с вариантами и запрос команды прокручиваются внутри своей карточки.
  const ask = (title, request) => {
    const { id } = store.create({ projectId: 'demo', engine: 'codex', title, permissionMode: 'default' })
    void runtime.ask(id, { title, detail: '', toolName: 'Shell', ...request })
    return id
  }
  const question = ask('Вопрос', { questions: [{ question: 'Какой вариант выбрать?', header: 'Вариант', multiSelect: false,
    options: Array.from({ length: 6 }, (_, i) => ({ label: 'Вариант ' + i, description: 'Подробное описание варианта, которое занимает несколько строк на экране телефона' })) }] })
  const command = ask('Команда', { detail: Array.from({ length: 30 }, (_, i) => 'npm run check-' + i + ' -- --all --verbose').join('\n') })

  const browser = await chromium.launch({ channel: 'chrome' })
  const found = []
  let checked = 0
  try {
    for (const width of [320, 600]) {
      const context = await browser.newContext({ locale: 'ru-RU', viewport: { width, height: 560 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' })
      const page = await context.newPage()
      page.setDefaultTimeout(5000)
      await page.addInitScript(token => localStorage.setItem('remotellm.token', token), cfg.token)
      const look = async (name, scrolls = true) => {
        await page.waitForTimeout(260) // лист открывается с анимацией
        if (scrolls) assert.ok(await page.evaluate(() => [...document.querySelectorAll('.sheet__body, .sheet__body *')].some(e => e.scrollHeight > e.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(e).overflowY))), name + ' does not scroll: the check sees nothing')
        const bad = await page.evaluate(covered, BAR)
        checked++
        if (bad.length) found.push(`${width}px ${name}: ${bad.join(' | ')}`)
        if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}-${width}.jpeg`, type: 'jpeg', quality: 95 })
      }
      const tap = name => page.locator('.sheet .menu__item').filter({ hasText: name }).first().tap()
      const settings = async () => { await page.goto(url + '/?' + Math.random()); await page.getByRole('button', { name: 'Ещё', exact: true }).tap(); await tap('Настройки'); await page.getByRole('dialog', { name: 'Настройки' }).waitFor() }
      const menu = async () => { await page.goto(`${url}/?${Math.random()}#/chat/${chat.id}`); await page.locator('.composer__input').waitFor(); await page.getByRole('button', { name: 'Меню чата' }).tap(); await page.locator('.sheet .menu').waitFor() }

      await page.goto(url + '/'); await page.getByText('Чат 1', { exact: true }).waitFor(); await look('list', false)
      await settings(); await look('settings')
      await tap(/Звуки|Звуковые/); await look('sounds', false)
      await settings()
      if (await page.locator('.sheet .menu__item').filter({ hasText: 'Индикаторы' }).count()) { await tap('Индикаторы'); await look('indicators', false) }
      await menu(); await look('chat-menu')
      for (const [name, item, ready] of [['mode', 'Режим разрешений', '.choice'], ['model', 'Модель', '.model-options'], ['delivery', 'Обработка последующих', '.choice'], ['commands', 'Подтверждение команд', '.sheet'], ['hooks', 'Хуки проекта', '.hook-list']]) {
        await menu(); await tap(item); await page.locator(ready).first().waitFor(); await look(name, name === 'hooks' || name === 'model')
      }
      await page.goto(`${url}/?${Math.random()}#/chat/${chat.id}`); await page.locator('.composer__skills').tap(); await page.locator('.skill-list').waitFor(); await look('skills')
      for (const id of [question, command]) {
        await page.goto(`${url}/?${Math.random()}#/chat/${id}`); await page.locator('.perm').waitFor(); await look(id === question ? 'question' : 'permission', false)
      }
      await context.close()
    }
    if (process.env.LIST) console.log(found.join('\n'))
    else assert.deepEqual(found, [], 'the scrollbar covers content')
    console.log(`${checked} screens checked, ${found.length} with covered content`)
  } finally {
    await browser.close()
    runtime.shutdown()
    server.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  }
}
run().catch(e => { console.error(e); process.exitCode = 1 })
