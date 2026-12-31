// Run after npm run build with playwright-core and Chrome. No external server or account.
// Предел автосжатия в окне «Контекст»: выбор, подсказки, ошибка, агент без выбора.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')

async function test(browser, width) {
  const page = await browser.newPage({ locale: 'ru-RU', viewport: { width, height: 800 }, hasTouch: true, serviceWorkers: 'block' })
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const claude = { id: 'claude', name: 'Claude', product: 'Claude Code', compactWindows: [200000, 300000, 400000, 500000, 1000000] }
  const chat = {
    id: 'a', projectId: 'demo', agent: claude, title: 'Чат', status: 'idle', started: true, updatedAt: new Date().toISOString(),
    pendingPermissions: [], permissionMode: 'default',
    context: { percentage: 45, maxTokens: 400000, totalTokens: 180000, modelWindow: 400000, compactAt: 367000, at: new Date().toISOString() },
  }
  let usage = () => ({ live: false, summary: chat.context })
  let fail = false
  const patches = []
  const home = 'http://localhost:38942/'
  await page.routeWebSocket('**/*', ws => ws.onMessage(() => ws.send(JSON.stringify({ type: 'hello' }))))
  await page.route('**/*', route => {
    const name = new URL(route.request().url()).pathname
    if (name === '/api/chats/a' && route.request().method() === 'PATCH') {
      const body = route.request().postDataJSON()
      if (!('compactWindow' in body)) return route.fulfill({ json: chat })
      patches.push(body)
      if (fail) return route.fulfill({ status: 400, json: { error: 'нет такого предела' } })
      chat.compactWindow = body.compactWindow ?? undefined
      return route.fulfill({ json: chat })
    }
    const api = { '/api/chats': [chat], '/api/chats/a': chat, '/api/projects': [{ id: 'demo', name: 'Атлас', path: 'x' }], '/api/agent': chat.agent,
      '/api/chats/a/entries': [{ kind: 'assistant', text: 'Готово.', at: new Date().toISOString(), seq: 1 }], '/api/chats/a/context': usage() }
    if (name.startsWith('/api/')) return route.fulfill({ json: api[name] ?? (name.endsWith('/models') ? [] : {}) })
    return route.fulfill({ path: path.join(__dirname, '../dist', name === '/' ? 'index.html' : name.slice(1)) })
  })
  await page.addInitScript(theme => {
    localStorage.setItem('remotellm.token', 'test')
    localStorage.setItem('remotellm.theme', theme)
  }, width === 320 ? 'dark' : 'light')
  const sheet = page.locator('.sheet')
  const limits = sheet.locator('.ctx__windows [role=radio]')
  const note = sheet.locator('[aria-live=polite]')
  let visit = 0
  async function open() {
    await page.goto(home + '?visit=' + (++visit) + '#/chat/a')
    await page.locator('.feed .bubble').first().waitFor()
    await page.locator('[aria-label="Меню чата"]:visible').first().tap()
    await page.locator('.menu__item').filter({ hasText: 'Контекст' }).first().tap()
    await sheet.locator('.ctx__pct').waitFor()
  }
  const chosen = () => sheet.locator('.ctx__windows [aria-checked=true]').innerText()

  // Прежний сервер прислал окно автосжатия вместо окна модели: варианты больше него всё равно видны.
  await open()
  assert.deepEqual(await limits.allInnerTexts(), ['200 тыс.', '300 тыс.', '400 тыс.', '500 тыс.', '1 млн'])
  assert.equal(await chosen(), '400 тыс.', 'не выбирали: показан предел с компьютера')
  assert.equal(await note.innerText(), '')
  await limits.nth(3).tap()
  await note.getByText('Новый предел подействует со следующего сообщения.').waitFor()
  assert.equal(await chosen(), '500 тыс.')
  if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `compact-${width}.png`) })
  // Занято 180 тыс., а при пределе 200 тыс. сжатие начинается со 167 тыс.
  await limits.nth(0).tap()
  await note.getByText('Уже занято 180 тыс.').waitFor()
  await limits.nth(0).tap()
  await limits.nth(2).tap()
  await sheet.locator('.ctx__windows [aria-checked=true]').getByText('400 тыс.').waitFor()
  assert.deepEqual(patches.map(p => p.compactWindow), [500000, 200000, 200000, 400000], 'повторное нажатие тоже выбор: он переходит в новые чаты')

  fail = true
  await limits.nth(1).tap()
  await sheet.locator('.form-error').getByText('Не удалось сменить предел').waitFor()
  assert.equal(await chosen(), '400 тыс.')
  fail = false
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'нет горизонтальной прокрутки')
  for (const box of await limits.evaluateAll(els => els.map(e => { const r = e.getBoundingClientRect(); return [r.left, r.right] })))
    assert.ok(box[0] >= 0 && box[1] <= width, 'вариант помещается на экран')

  // Агент работает: сессию он сменит только после работы. Окно модели известно — больше него не предлагаем.
  chat.status = 'working'
  chat.context = { ...chat.context, maxTokens: 300000, compactAt: 267000, modelWindow: 500000 }
  chat.compactWindow = undefined
  await open()
  assert.deepEqual(await limits.allInnerTexts(), ['200 тыс.', '300 тыс.', '400 тыс.', '500 тыс.'])
  await limits.nth(3).tap()
  await note.getByText('когда Claude закончит работу').waitFor()

  // Подсказка держится и после закрытия окна, пока сессия работает с прежним пределом.
  chat.compactWindow = 500000
  const session = compactWindow => ({ ...chat.context, totalTokens: 50000, percentage: 5, maxTokens: 1000000, compactAt: 967000, modelWindow: 1000000, compactWindow })
  chat.context = session(null)
  await open()
  await note.getByText('когда Claude закончит работу и фоновые задачи. Пока показан прежний (1 млн).').waitFor()
  if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `compact-wait-${width}.png`) })
  chat.status = 'idle'
  await open()
  await note.getByText('со следующего сообщения. Пока показан прежний (1 млн).').waitFor()
  // Прежний сервер о пределе сессии не сообщал: судим по самому окну.
  chat.context = session(undefined)
  await open()
  await note.getByText('Пока показан прежний (1 млн).').waitFor()
  // Вернули прежний размер или предел уже подействовал — ждать нечего.
  chat.context = session(null)
  await open()
  await limits.nth(4).tap()
  await note.locator('p').first().waitFor({ state: 'detached' })
  chat.compactWindow = 500000
  chat.context = { ...session(500000), maxTokens: 500000, compactAt: 467000 }
  await open()
  assert.equal(await chosen(), '500 тыс.')
  assert.equal(await note.innerText(), '')
  // На компьютере свой размер, которого сервер не предлагает: видно и его, но выбирать там нечего.
  chat.compactWindow = undefined
  chat.context = { ...session(null), maxTokens: 250000, compactAt: 217000 }
  await open()
  assert.deepEqual((await limits.allInnerTexts()).slice(0, 3), ['200 тыс.', '250 тыс.', '300 тыс.'])
  assert.equal(await chosen(), '250 тыс.')
  const sent = patches.length
  await limits.nth(1).tap()
  assert.equal(patches.length, sent)
  if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `compact-pc-${width}.png`) })

  // Автосжатие выключено на компьютере — предел ничего бы не менял.
  const live = on => () => ({ live: true, summary: chat.context, model: 'm', categories: [], memoryFiles: [], isAutoCompactEnabled: on })
  usage = live(false)
  await open()
  await limits.first().waitFor({ state: 'detached' })
  usage = live(true)
  await open()
  await limits.first().waitFor()
  assert.equal(await sheet.getByText('Автосжатие включено').count(), 0)
  // Прежний сервер пределов не объявляет: остаётся прежняя строка.
  chat.agent = { ...claude, compactWindows: undefined }
  await open()
  await sheet.getByText('Автосжатие включено').waitFor()
  assert.equal(await limits.count(), 0)

  assert.deepEqual(errors, [])
  console.log(width, 'OK')
  await page.close()
}

;(async () => {
  const b = await chromium.launch({ channel: 'chrome' })
  try { await Promise.all([390, 320, 1280].map(width => test(b, width))) } finally { await b.close() }
})().catch(err => { console.error(err); process.exitCode = 1 })
