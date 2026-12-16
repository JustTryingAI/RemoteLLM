// Run after npm run build with playwright-core and Chrome. No external server or account.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')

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
    context: { percentage: 38, maxTokens: 1000, totalTokens: 380, at: new Date().toISOString() },
  }))
  const entries = [{ kind: 'assistant', text: 'Готов обсудить макет. Пришлите пример.', at: new Date().toISOString(), seq: 1 }]
  const fixtures = { '/api/chats': chats, '/api/projects': projects, '/api/agent': agent }
  for (const chat of chats) {
    fixtures['/api/chats/' + chat.id] = chat
    fixtures['/api/chats/' + chat.id + '/entries'] = entries
  }
  await page.routeWebSocket('**/*', ws => ws.onMessage(() => ws.send(JSON.stringify({ type: 'hello' }))))
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    assert.equal(url.origin, 'http://localhost:38941')
    const name = url.pathname
    if (name.startsWith('/api/')) return route.fulfill({ json: fixtures[name] ?? {} })
    return route.fulfill({ path: path.join(__dirname, '../dist', name === '/' ? 'index.html' : name.slice(1)) })
  })
  await page.addInitScript(() => localStorage.setItem('remotellm.token', 'test'))
  await page.goto('http://localhost:38941/#/chat/0')
  await page.locator('.feed .bubble').first().waitFor()
  const dial = page.locator('.context-dial')
  if (engine === 'claude') {
    assert.equal(await dial.count(), 0)
  } else {
    const card = page.locator('.context-card')
    for (const method of ['click', 'keyboard', 'touch', 'escape']) {
      if (method === 'click') await dial.click()
      else if (method === 'touch') await dial.tap()
      else await dial.press('Enter')
      await card.waitFor()
      await page.waitForTimeout(330)
      if (method === 'escape') await page.keyboard.press('Escape')
      else if (method === 'touch') await page.touchscreen.tap(60, 490)
      else await page.mouse.click(60, 490)
      await card.waitFor({ state: 'hidden' })
      assert.equal(await dial.evaluate(el => document.activeElement === el), method === 'escape', method)
      assert.equal(await dial.getAttribute('aria-expanded'), 'false')
    }
  }
  assert.deepEqual(errors, [])
  console.log(engine, width, 'OK')
  await page.close()
}
;(async () => {
  const browser = await chromium.launch({channel: 'chrome'})
  try {
    for (const width of [320, 390, 1280]) {
      await test(browser, width, 'codex')
      await test(browser, width, 'claude')
    }
  } finally { await browser.close() }
})().catch(err => { console.error(err); process.exitCode = 1 })
