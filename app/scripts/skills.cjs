// Run from app/ after npm run build with playwright-core and local Chrome.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')

async function test(browser, engine, width, locale) {
  const page = await browser.newPage({ locale, viewport: { width, height: 844 },
    colorScheme: width < 768 ? 'light' : 'dark', hasTouch: width < 768, serviceWorkers: 'block' })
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
  const press = button => width < 768 ? button.tap() : button.click()
  const open = () => press(page.locator('.composer__skills'))
  const run = page.locator('.skill-run').first()
  await field.waitFor()
  const [clip, brain] = await page.evaluate(() => ['.composer__attach svg', '.composer__skills svg'].map(s => {
    const el = document.querySelector(s), css = getComputedStyle(el)
    return { x: el.getBoundingClientRect().x, style: [css.width, css.height, css.stroke, css.strokeWidth] }
  }))
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.deepEqual(clip.style, brain.style)
  assert.equal(brain.x - clip.x, 30)
  if (width >= 768) {
    for (const selector of ['.composer__skills', '.composer__attach']) {
      const button = page.locator(selector)
      await button.hover()
      const circle = await button.evaluate(el => {
        const svg = el.querySelector('svg')
        const rect = svg.getBoundingClientRect()
        const center = new DOMPoint(12, 12).matrixTransform(svg.getScreenCTM())
        const css = getComputedStyle(svg)
        return [rect.width, rect.height, css.borderRadius, css.backgroundColor !== 'rgba(0, 0, 0, 0)',
          center.x - rect.x, center.y - rect.y, el.offsetWidth, el.offsetHeight]
      })
      assert.deepEqual(circle, [30, 30, '50%', true, 15, 15, 40, 46])
    }
  }
  await open()
  await page.locator('.sheet [role=alert]').waitFor()
  mode = 'empty'
  await page.locator('.sheet__body .btn').click()
  await page.getByText(/нет доступных|No skills/).waitFor()
  await page.keyboard.press('Escape')
  await page.locator('.sheet').waitFor({ state: 'hidden' })
  mode = 'ok'
  await open()
  const toggle = page.locator('.skill-toggle')
  await toggle.waitFor()
  assert.equal(await toggle.count(), 1)
  const copy = page.locator('.skill-copy').first()
  async function toggleHeight(expand) {
    await toggle.click()
    assert.equal(await toggle.getAttribute('aria-expanded'), String(expand))
    const heights = await copy.evaluate(async el => {
      const transition = el.getAnimations().find(a => a.transitionProperty === 'max-height')
      if (!transition) return []
      transition.pause()
      const samples = [0, .5, 1].map(f => {
        transition.currentTime = transition.effect.getTiming().duration * f
        return el.clientHeight
      })
      transition.finish()
      return samples
    })
    if (!expand) heights.reverse()
    assert.equal(heights[0], 42)
    assert.ok(heights[1] > heights[0] && heights[1] < heights[2])
    assert.equal(heights[2], await copy.evaluate(el => el.scrollHeight))
  }
  await toggleHeight(true)
  await toggleHeight(false)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await toggle.click()
  assert.ok(await copy.evaluate(el => el.getAnimations().length === 0 && el.clientHeight === el.scrollHeight))
  await toggle.click()
  assert.deepEqual(sent, [])
  const prefix = engine === 'codex' ? '$' : '/'
  // A pick only puts the command into the field, the caret after it.
  await press(run)
  await page.locator('.sheet').waitFor({ state: 'hidden' })
  assert.equal(await field.inputValue(), prefix + 'resume ')
  assert.ok(await field.evaluate(e => e === document.activeElement))
  assert.deepEqual(await field.evaluate(e => [e.selectionStart, e.selectionEnd]), [8, 8])
  assert.deepEqual(sent, [])
  // The draft stays after the command; a second pick replaces the first command.
  await field.fill('draft')
  await open()
  await press(page.locator('.skill-run').last())
  await page.locator('.sheet').waitFor({ state: 'hidden' })
  assert.equal(await field.inputValue(), prefix + 'short draft')
  await open()
  await press(run)
  await page.locator('.sheet').waitFor({ state: 'hidden' })
  assert.equal(await field.inputValue(), prefix + 'resume draft')
  assert.deepEqual(sent, [])
  const post = page.waitForResponse('**/api/chats/0/messages')
  await press(page.locator('.composer__send'))
  await post
  assert.deepEqual(sent.map(m => m.text), [prefix + 'resume draft'])
  await page.waitForFunction(() => document.querySelector('.composer__input').value === '')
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
