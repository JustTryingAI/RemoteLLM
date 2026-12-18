// Run from app/ after npm run build with playwright-core and local Chrome.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')

async function test(browser, engine, width, locale) {
  const page = await browser.newPage({ locale, viewport: { width, height: 844 },
    colorScheme: width < 768 ? 'light' : 'dark', hasTouch: true, serviceWorkers: 'block' })
  page.setDefaultTimeout(5000)
  const sent = [], errors = []
  page.on('pageerror', e => errors.push(e.message))
  const agent = { id: engine, name: engine, product: engine }
  const projects = [{ id: 'one', name: 'Atlas', path: 'Atlas' }]
  const chat = { id: '0', projectId: 'one', agent, title: 'Test', status: 'idle',
    permissionMode: 'default', pendingPermissions: [], updatedAt: new Date().toISOString() }
  let mode = 'error'
  const skills = [{ name: 'resume', description: 'Continue the previous task. '.repeat(12) },
    { name: 'short', description: 'Brief' }]
  await page.routeWebSocket('**/*', ws => ws.onMessage(() => ws.send(JSON.stringify({ type: 'hello', serverTime: new Date().toISOString() }))))
  await page.route('**/*', route => {
    const req = route.request(), name = new URL(req.url()).pathname
    if (!name.startsWith('/api/')) return route.fulfill({ path: path.join(__dirname, '../dist', name === '/' ? 'index.html' : name.slice(1)) })
    if (name === '/api/chats/0/skills') {
      if (mode === 'error') return route.fulfill({ status: 500, json: { error: 'failed' } })
      return route.fulfill({ json: mode === 'empty' ? [] : skills })
    }
    if (name.endsWith('/messages')) {
      sent.push(req.postDataJSON())
      return route.fulfill({ status: mode === 'failSend' ? 500 : 202, json: { ok: true } })
    }
    const data = { '/api/projects': projects, '/api/chats': [chat], '/api/chats/0': chat,
      '/api/chats/0/entries': [], '/api/settings/tools': {} }
    return route.fulfill({ json: data[name] ?? agent })
  })
  await page.addInitScript(() => localStorage.setItem('remotellm.token', 'test'))
  await page.goto('http://localhost:38941/#/chat/0')
  const field = page.locator('.composer__input')
  const open = () => page.locator('.composer__skills').tap()
  const run = page.locator('.skill-run').first()
  await field.waitFor()
  const [clip, brain] = await page.evaluate(() => ['.composer__attach svg', '.composer__skills svg'].map(s => {
    const el = document.querySelector(s), css = getComputedStyle(el)
    return { x: el.getBoundingClientRect().x, style: [css.width, css.height, css.stroke, css.strokeWidth] }
  }))
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.deepEqual(clip.style, brain.style)
  assert.equal(brain.x - clip.x, 30)
  await open()
  await page.locator('.sheet [role=alert]').waitFor()
  mode = 'empty'
  await page.locator('.sheet__body .btn').tap()
  await page.getByText(/нет доступных|No skills/).waitFor()
  await page.keyboard.press('Escape')
  await page.locator('.sheet').waitFor({ state: 'hidden' })
  mode = 'ok'
  await open()
  const toggle = page.locator('.skill-toggle')
  await toggle.waitFor()
  assert.equal(await toggle.count(), 1)
  await toggle.tap()
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
  assert.ok(await page.locator('.skill-copy').first().evaluate(e => e.clientHeight === e.scrollHeight))
  await toggle.tap()
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
  assert.deepEqual(sent, [])
  const prefix = engine === 'codex' ? '$' : '/'
  const post = page.waitForResponse('**/api/chats/0/messages')
  await run.tap()
  await post
  await page.locator('.sheet').waitFor({ state: 'hidden' })
  assert.deepEqual(sent, [{ text: prefix + 'resume' }])
  assert.equal(await field.inputValue(), '')
  assert.ok(await field.evaluate(e => e === document.activeElement))
  await field.fill('draft')
  mode = 'failSend'
  await open()
  await page.locator('.skill-run').last().tap()
  await page.locator('.composer__error').waitFor()
  assert.equal(await field.inputValue(), 'draft')
  assert.deepEqual(sent[1], { text: prefix + 'short' })
  assert.deepEqual(errors, [])
  console.log('Passed', engine, width, locale, sent)
  await page.close()
}

;(async () => {
  const browser = await chromium.launch({ channel: 'chrome' })
  try {
    for (const args of [['codex', 390, 'ru-RU'], ['claude', 1440, 'en-US'], ['claude', 320, 'ru-RU'], ['codex', 768, 'en-US']]) {
      await test(browser, ...args)
    }
  } finally { await browser.close() }
})()
