// Run after npm run build with playwright-core and Chrome. No external server or account.
// Стрелка у группы действий есть, только если она что-то меняет.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')

async function test(browser, width) {
  const page = await browser.newPage({ locale: 'ru-RU', viewport: { width, height: 800 }, hasTouch: true, serviceWorkers: 'block' })
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const at = new Date().toISOString()
  const chat = {
    id: 'a', projectId: 'demo', agent: { id: 'claude', name: 'Claude', product: 'Claude Code' }, title: 'Чат', status: 'working',
    started: true, updatedAt: at, pendingPermissions: [], permissionMode: 'default',
  }
  let entries, socket
  const use = (seq, summary) => ({ kind: 'tool_use', seq, at, toolUseId: 't' + seq, name: 'Bash', summary })
  const result = (seq, of, preview) => ({ kind: 'tool_result', seq, at, toolUseId: 't' + of, isError: false, preview })
  const add = entry => { entries.push(entry); socket.send(JSON.stringify({ type: 'entry', chatId: 'a', entry })) }
  await page.routeWebSocket('**/*', ws => { socket = ws; ws.onMessage(() => ws.send(JSON.stringify({ type: 'hello' }))) })
  await page.route('**/*', route => {
    const name = new URL(route.request().url()).pathname
    const api = { '/api/chats': [chat], '/api/chats/a': chat, '/api/projects': [{ id: 'demo', name: 'Атлас', path: 'x' }],
      '/api/agent': chat.agent, '/api/chats/a/entries': entries }
    if (name.startsWith('/api/')) return route.fulfill({ json: api[name] ?? (name.endsWith('/models') ? [] : {}) })
    return route.fulfill({ path: path.join(__dirname, '../dist', name === '/' ? 'index.html' : name.slice(1)) })
  })
  await page.addInitScript(theme => {
    localStorage.setItem('remotellm.token', 'test')
    localStorage.setItem('remotellm.theme', theme)
  }, width === 320 ? 'dark' : 'light')
  const head = page.locator('.actions__head')
  const rows = page.locator('.action__row')
  let visit = 0
  async function open() {
    entries = [{ kind: 'assistant', text: 'Проверяю.', at, seq: 1 }, use(2, 'npm run build')]
    await page.goto('http://localhost:38942/?visit=' + (++visit) + '#/chat/a')
    await rows.first().waitFor()
  }
  const arrow = async expanded => {
    await page.locator(`button.actions__head[aria-expanded=${expanded}]`).waitFor()
    assert.equal(await head.count(), 1)
  }
  const noArrow = async () => {
    await page.locator('div.actions__head').waitFor()
    assert.deepEqual([await head.count(), await head.locator('.icon').count(), await rows.count()], [1, 0, 1])
  }

  // Одно действие: стрелки нет и пока оно идёт, и в паузе после него. Пошёл текст — группа сворачивается.
  await open()
  await noArrow()
  assert.equal(await head.innerText(), 'Команда · выполняется')
  if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `live-${width}.png`) })
  add(result(3, 2, 'собрано'))
  await page.locator('.action__state--run').waitFor({ state: 'detached' })
  await noArrow()
  add({ kind: 'assistant', text: 'Готово.', at, seq: 4 })
  await arrow(false)
  assert.equal(await rows.count(), 0)
  await head.tap()
  await arrow(true)
  assert.equal(await rows.count(), 1)
  await head.tap()
  await arrow(false)
  assert.equal(await rows.count(), 0)

  // Два действия: стрелка появилась и показывает либо текущее, либо все.
  await open()
  add(result(3, 2, 'собрано'))
  add(use(4, 'npm test'))
  await arrow(false)
  assert.equal(await rows.count(), 1)
  await head.tap()
  await arrow(true)
  assert.equal(await rows.count(), 2)

  // Раскрытое действие остаётся на экране и со вторым действием, и когда пошёл текст.
  await open()
  await rows.first().tap()
  await noArrow()
  add(result(3, 2, 'собрано без ошибок'))
  const output = page.locator('.output').getByText('собрано без ошибок')
  await output.waitFor()
  add(use(4, 'npm test'))
  await arrow(true)
  assert.equal(await rows.count(), 2)
  assert.ok(await output.isVisible())
  add(result(5, 4, 'ок'))
  add({ kind: 'assistant', text: 'Готово.', at, seq: 6 })
  await page.locator('.feed .bubble').nth(1).waitFor()
  assert.ok(await output.isVisible())

  // Раскрыл и закрыл: группа сворачивается, как обычно.
  await open()
  await rows.first().tap()
  await rows.first().tap()
  add(result(3, 2, 'собрано'))
  add({ kind: 'assistant', text: 'Готово.', at, seq: 4 })
  await arrow(false)
  assert.equal(await rows.count(), 0)

  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'нет горизонтальной прокрутки')
  assert.deepEqual(errors, [])
  console.log(width, 'OK')
  await page.close()
}

;(async () => {
  const browser = await chromium.launch({ channel: 'chrome' })
  try {
    await Promise.all([320, 390, 1280].map(width => test(browser, width)))
  } finally {
    await browser.close()
  }
})().catch(e => { console.error(e); process.exitCode = 1 })
