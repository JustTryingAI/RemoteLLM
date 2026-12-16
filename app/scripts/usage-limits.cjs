// Run after npm run build with playwright-core and Chrome. No external server or account.
// Кольцо лимитов в шапке чата, карточка, выбор индикаторов и поведение при плохих ответах сервера.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')

const sec = s => Math.floor(Date.now() / 1000) + s

async function test(browser, width, engine) {
  const page = await browser.newPage({ viewport: { width, height: 800 }, hasTouch: true, serviceWorkers: 'block' })
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const agent = { id: engine, name: engine === 'codex' ? 'Codex' : 'Claude', product: engine,
    modes: [{ id: 'default', title: 'Default' }] }
  const projects = [{ id: 'demo', name: 'Атлас', path: 'example' }]
  const chats = ['Главная страница', 'Документация'].map((title, i) => ({
    id: String(i), projectId: 'demo', agent, title, status: 'idle', updatedAt: new Date().toISOString(),
    pendingPermissions: [], permissionMode: 'default',
    context: { percentage: 43, maxTokens: 1000000, totalTokens: 430000, modelWindow: 1000000, compactAt: 900000, model: 'model-x', effort: 'high', at: new Date().toISOString() },
  }))
  const entries = [{ kind: 'assistant', text: 'Готов обсудить макет. Пришлите пример.', at: new Date().toISOString(), seq: 1 }]
  const fixtures = { '/api/chats': chats, '/api/projects': projects, '/api/agent': agent }
  for (const chat of chats) {
    fixtures['/api/chats/' + chat.id] = chat
    fixtures['/api/chats/' + chat.id + '/entries'] = entries
  }
  const full = () => engine === 'codex'
    ? { week: { usedPercent: 69, resetsAt: sec(3 * 86400) }, at: Date.now() }
    : { fiveHour: { usedPercent: 28, resetsAt: sec(7200) }, week: { usedPercent: 76, resetsAt: sec(3 * 86400) }, at: Date.now() }
  let count = 0, reply = () => ({ json: { limits: full() } })
  const home = 'http://localhost:38941/'
  await page.routeWebSocket('**/*', ws => ws.onMessage(() => ws.send(JSON.stringify({ type: 'hello' }))))
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    assert.equal(url.origin, home.slice(0, -1))
    const name = url.pathname
    if (name.endsWith('/limits')) {
      count++
      return route.fulfill(reply())
    }
    if (name.startsWith('/api/')) return route.fulfill({ json: fixtures[name] ?? {} })
    return route.fulfill({ path: path.join(__dirname, '../dist', name === '/' ? 'index.html' : name.slice(1)) })
  })
  await page.addInitScript(theme => {
    localStorage.setItem('remotellm.token', 'test')
    localStorage.setItem('remotellm.theme', theme)
  }, width === 320 ? 'dark' : 'light')
  const dials = page.locator('.context-dial:visible')
  const limitsDial = page.locator('.context-dial[aria-label^="Лимиты аккаунта"]')
  const card = page.locator('.context-card')
  let visit = 0
  async function chat(id = 0) {
    await page.goto(home + '?visit=' + (++visit) + '#/chat/' + id)
    await page.locator('.feed .bubble').first().waitFor()
  }
  async function settings() {
    await page.goto(home + '?visit=' + (++visit) + '#/')
    await page.locator('[aria-label="Ещё"]:visible,[title="Ещё"]:visible').first().tap()
    await page.locator('.menu__item').filter({ hasText: 'Настройки' }).first().tap()
    await page.locator('.dial-settings').waitFor()
  }
  async function closeCard() {
    await page.keyboard.press('Escape')
    await card.waitFor({ state: 'detached' })
  }

  // По умолчанию: контекст и лимиты.
  await chat()
  await limitsDial.waitFor()
  assert.equal(await dials.count(), 2)
  assert.equal((await dials.first().innerText()).trim(), '43%')
  assert.equal((await limitsDial.innerText()).trim(), engine === 'codex' ? '69%' : '28%')
  assert.equal(await limitsDial.locator('circle').count(), engine === 'codex' ? 2 : 4)
  const label = await limitsDial.getAttribute('aria-label')
  assert.ok(label.includes(engine === 'codex' ? 'неделя — 69%' : '5 часов — 28%, неделя — 76%'), label)

  await limitsDial.tap()
  await card.getByText('Недельный лимит').waitFor()
  assert.equal(await card.getByText('Лимит на 5 часов').count(), engine === 'codex' ? 0 : 1)
  await card.getByText(engine === 'codex' ? '31%' : '24%', { exact: true }).waitFor()
  await page.waitForTimeout(350)
  const box = await card.boundingBox()
  assert.ok(box.x >= 0 && box.x + box.width <= width, 'card inside the window: ' + JSON.stringify(box))
  assert.ok(await card.evaluate(el => el.clientWidth >= el.scrollWidth))
  await closeCard()
  await dials.first().tap()
  await card.getByText('Контекст чата').waitFor()
  await closeCard()

  // Выбор индикаторов.
  for (const [mode, visible] of [['none', 0], ['context', 1], ['limits', 1], ['both', 2]]) {
    await settings()
    const input = page.locator('.dial-settings input[value=' + mode + ']')
    await input.tap()
    assert.equal(await input.isChecked(), true)
    const before = count
    await chat()
    if (mode === 'limits' || mode === 'both') await limitsDial.waitFor()
    else await page.waitForTimeout(300)
    assert.equal(await dials.count(), visible, mode)
    if (mode === 'none' || mode === 'context') assert.equal(count, before, 'no requests in mode ' + mode)
    if (mode === 'limits') assert.equal(await dials.first().getAttribute('aria-label'), label)
  }

  // Сервер не знает лимитов, отвечает ошибкой, мусором или это старый сервер — колец лимитов нет, ошибок нет.
  for (const bad of [
    () => ({ json: { limits: null } }),
    () => ({ status: 500, json: { error: 'boom' } }),
    () => ({ status: 404, json: { error: 'not found' } }),
    () => ({ json: { limits: { fiveHour: 'x', week: { usedPercent: 'many', resetsAt: 1 }, at: 'now' } } }),
    () => ({ json: { limits: { week: { usedPercent: 50, resetsAt: sec(-60) }, at: Date.now() } } }),
    () => ({ body: 'not json', contentType: 'text/plain' }),
  ]) {
    reply = bad
    const before = count
    await chat(1)
    while (count === before) await page.waitForTimeout(50)
    await page.waitForTimeout(150)
    assert.equal(await limitsDial.count(), 0, JSON.stringify(bad()))
    assert.equal(await dials.count(), 1)
  }

  // Окно, у которого прошёл сброс, пропадает без нового запроса.
  reply = () => ({ json: { limits: { week: { usedPercent: 40, resetsAt: sec(2) }, at: Date.now() } } })
  await chat()
  await limitsDial.waitFor()
  await limitsDial.waitFor({ state: 'detached', timeout: 5000 })

  assert.deepEqual(errors, [])
  console.log(engine, width, 'OK', count)
  await page.close()
}

;(async () => {
  const b = await chromium.launch({ channel: 'chrome' })
  try {
    for (const width of [390, 320, 1280])
      for (const engine of ['claude', 'codex']) await test(b, width, engine)
  } finally { await b.close() }
})().catch(err => { console.error(err); process.exitCode = 1 })
