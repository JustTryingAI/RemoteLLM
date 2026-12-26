// Длинное название в списке чатов ползёт и видно целиком. Run from app/ after npm run build with playwright-core and local Chrome.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')

const at = new Date().toISOString(), agent = { id: 'claude', name: 'Claude', product: 'Claude Code' }
const names = ['Старая сумма на странице оплаты после отмены заказа', 'Релиз магазина']
const chats = names.map((title, i) => ({ id: 'c' + i, projectId: 'demo', title, sessionId: 's', started: true, permissionMode: 'default', archived: false, status: 'idle', unread: !i,
  createdAt: at, updatedAt: at, lastSeq: 1, live: false, pendingPermissions: [], agent, lastPreview: 'Готово.' }))

async function check(browser, width, reducedMotion) {
  const context = await browser.newContext({ locale: 'ru-RU', viewport: { width, height: 700 }, serviceWorkers: 'block', reducedMotion }), page = await context.newPage(), errors = []
  page.setDefaultTimeout(5000)
  page.on('pageerror', e => errors.push(e.message))
  let socket
  await page.routeWebSocket('**/*', ws => { socket = ws; ws.onMessage(() => ws.send(JSON.stringify({ type: 'hello', serverTime: at }))) })
  await page.route('**/*', route => {
    const name = new URL(route.request().url()).pathname
    if (!name.startsWith('/api/')) return route.fulfill({ path: path.join(process.env.DIST || path.join(__dirname, '../dist'), name === '/' ? 'index.html' : name.slice(1)) })
    return route.fulfill({ json: { '/api/projects': [{ id: 'demo', name: 'Магазин', path: 'demo' }], '/api/chats': chats, '/api/agents': [agent], '/api/models': [], '/api/settings/tools': { codexImagePreviews: true } }[name] ?? agent })
  })
  await page.addInitScript(() => localStorage.setItem('remotellm.token', 'test'))
  await page.goto('http://localhost:38941/#/')
  const row = text => page.locator('.chat-row__title', { hasText: text })
  await row(names[0]).waitFor()
  // Где начало и конец строки в начале и в конце движения.
  const ends = text => row(text).evaluate(el => {
    const box = el.getBoundingClientRect(), line = el.querySelector('.chat-title__line'), [motion] = line.getAnimations()
    if (!motion) return { moving: false, cut: line.scrollWidth > line.clientWidth, overflow: getComputedStyle(line).textOverflow }
    const { delay, duration } = motion.effect.getTiming(), at = t => { motion.currentTime = delay + t; const r = line.getBoundingClientRect(); return [Math.round(r.left - box.left) || 0, Math.round(r.right - box.right) || 0] }
    motion.pause()
    return { moving: true, first: at(0)[0], last: at(duration - 1)[1] }
  })
  if (reducedMotion) assert.deepEqual(await ends(names[0]), { moving: false, cut: true, overflow: 'ellipsis' }, 'без движения остаётся многоточие')
  else {
    assert.deepEqual(await ends(names[0]), { moving: true, first: 0, last: 0 }, `${width}: видны и начало, и конец`)
    assert.equal((await ends(names[1])).moving, false, 'короткое название стоит на месте')
    // Агент придумал название: строка меняется на открытой странице.
    socket.send(JSON.stringify({ type: 'chat', chat: { ...chats[0], title: 'Сумма заказа' } }))
    await row('Сумма заказа').waitFor()
    await page.waitForFunction(() => ![...document.querySelectorAll('.chat-row__title .chat-title')].some(e => e.hasAttribute('data-moving')))
  }
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.deepEqual(errors, [])
  await context.close()
}

;(async () => {
  const browser = await chromium.launch({ channel: 'chrome' })
  try {
    await Promise.all([[320], [390], [1440], [390, 'reduce']].map(([w, motion]) => check(browser, w, motion)))
    console.log('chat titles: OK')
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
