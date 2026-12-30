// «Выбрать всё» внутри сообщения. Run from app/ after npm run build with playwright-core and local Chrome. DIST=<folder> checks another build.
// getRangeAt() и подсветка скрывают края за user-select: none, а указатели Android стоят на настоящих краях. Их показывает getComposedRanges().
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')

const at = '2026-12-26T09:00:00.000Z', agent = { id: 'claude', name: 'Claude', product: 'Claude Code' }
const chat = { id: 'c1', projectId: 'demo', title: 'Проверка сборки', sessionId: 's', started: true, permissionMode: 'default', archived: false, status: 'idle',
  unread: false, createdAt: at, updatedAt: at, lastSeq: 4, live: false, pendingPermissions: [], agent }
const entries = [
  { kind: 'user', text: 'Какая версия стоит на стенде?' },
  { kind: 'assistant', text: 'На стенде версия **1.8.2**.\n\n- Клиент собран.\n- Тесты прошли.\n\n```js\nconst a = 1\n```\n\nМожно проверять.' },
  { kind: 'user', text: 'Спасибо!' },
  { kind: 'user', text: 'Сборка **готова**.\n\nМожно ставить.', peer: { chatId: 'c2', title: 'Сборка', agent: 'Codex' } },
].map((e, i) => ({ seq: i + 1, at, ...e }))

async function check(browser, width) {
  const context = await browser.newContext({ locale: 'ru-RU', viewport: { width, height: 800 }, hasTouch: true, isMobile: width < 768, serviceWorkers: 'block' })
  const page = await context.newPage(), errors = [], cdp = await context.newCDPSession(page)
  page.setDefaultTimeout(5000)
  page.on('pageerror', e => errors.push(e.message))
  await page.routeWebSocket('**/*', ws => ws.onMessage(() => ws.send(JSON.stringify({ type: 'hello', serverTime: at }))))
  await page.route('**/*', route => {
    const name = new URL(route.request().url()).pathname
    if (!name.startsWith('/api/')) return route.fulfill({ path: path.join(process.env.DIST || path.join(__dirname, '../dist'), name === '/' ? 'index.html' : name.slice(1)) })
    return route.fulfill({ json: { '/api/projects': [{ id: 'demo', name: 'Магазин', path: 'demo' }], '/api/chats': [chat], '/api/chats/c1': chat, '/api/chats/c1/entries': entries,
      '/api/chats/c1/limits': { limits: null }, '/api/agents': [agent], '/api/models': [], '/api/settings/tools': { codexImagePreviews: true } }[name] ?? agent })
  })
  await page.addInitScript(() => localStorage.setItem('remotellm.token', 'test'))
  await page.goto('http://localhost:38941/#/chat/c1')
  // Команда меню «Выбрать всё» и Ctrl+A.
  const selectAll = () => cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2, commands: ['selectAll'] })
  const edges = () => page.evaluate(() => {
    const s = getSelection(), [r] = s.getComposedRanges(), at = n => (n instanceof Element ? n : n.parentElement)
    const inside = q => [r.startContainer, r.endContainer].map(n => !!at(n).closest(q))
    return { mine: inside('.bubble--me'), claude: inside('.bubble--claude .prose'), peer: inside('.bubble--peer .prose'), text: s.toString().replace(/\s+/g, ' ').trim() }
  })
  const input = page.locator('.composer__input'), mine = page.locator('.bubble--me').first(), claude = page.locator('.bubble--claude .prose').first(), peer = page.locator('.bubble--peer .prose').first()
  await claude.waitFor()
  await page.locator('.peer__fold').click()
  await input.fill('черновик')
  for (const [name, message, text] of [['mine', mine, /^Какая версия стоит на стенде\?$/], ['claude', claude, /^На стенде версия 1\.8\.2\. Клиент собран\. Тесты прошли\. .*const a = 1 .*Можно проверять\.$/],
    ['peer', peer, /^Сборка готова\. Можно ставить\.$/]]) {
    const html = await message.innerHTML()
    await message.dblclick({ position: { x: 40, y: 12 } })
    await selectAll()
    const got = await edges()
    assert.deepEqual(got[name], [true, true], `${width}: оба края внутри сообщения (${name}), выделено: ${got.text.slice(0, 80)}`)
    assert.match(got.text, text)
    assert.deepEqual([await message.innerHTML(), await page.locator('[contenteditable]').count(), await page.evaluate(() => document.activeElement === document.body)], [html, 0, true], 'сообщение снова обычное')
  }
  // Поле ввода выбирает только свой текст.
  await input.click()
  await selectAll()
  assert.deepEqual(await input.evaluate(el => [el.selectionStart, el.selectionEnd, el.value]), [0, 8, 'черновик'])
  assert.deepEqual(errors, [])
  await context.close()
}

;(async () => {
  const browser = await chromium.launch({ channel: 'chrome' })
  try {
    for (const width of [390, 1440]) await check(browser, width)
    console.log('select all: OK')
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
