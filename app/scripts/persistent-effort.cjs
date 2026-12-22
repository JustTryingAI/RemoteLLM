// Run after npm run build with local Chrome and playwright-core.
// The "∞" key next to the effort scale: selection, way back, model change, geometry and reduced motion.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')

const scale = ['low', 'medium', 'high', 'xhigh', 'max']
async function open(browser, { width = 390, theme = 'light', effort = 'high', reducedMotion = 'no-preference' } = {}) {
  const context = await browser.newContext({ locale: 'ru-RU', viewport: { width, height: 844 }, hasTouch: true, serviceWorkers: 'block', reducedMotion })
  const page = await context.newPage(), errors = [], patches = []
  page.setDefaultTimeout(4000)
  page.on('pageerror', e => errors.push(e.message))
  const agent = { id: 'codex', name: 'Codex', product: 'Codex CLI', modes: [{ id: 'default', title: 'С запросами', hint: '' }] }
  const chat = { id: '0', projectId: 'demo', title: 'Проверка', status: 'idle', agent, updatedAt: new Date().toISOString(),
    permissionMode: 'default', pendingPermissions: [], modelChoice: 'astra', effort }
  const models = [
    { value: 'astra', displayName: 'GPT-6.3-Astra', description: '', supportsFast: true, effortLevels: [...scale, 'persistent'] },
    { value: 'sol', displayName: 'GPT-6.2-Sol', description: '', effortLevels: scale }]
  await page.routeWebSocket('**/*', ws => ws.onMessage(() => ws.send(JSON.stringify({ type: 'hello', serverTime: new Date().toISOString() }))))
  await page.route('**/*', route => {
    const req = route.request(), name = new URL(req.url()).pathname
    if (!name.startsWith('/api/')) return route.fulfill({ path: path.join(__dirname, '../dist', name === '/' ? 'index.html' : name.slice(1)) })
    if (req.method() === 'PATCH') { const p = req.postDataJSON(); patches.push(p); Object.assign(chat, { effort: p.effort || undefined, modelChoice: p.model }) }
    const data = { '/api/projects': [{ id: 'demo', name: 'Атлас', path: 'demo' }], '/api/chats': [chat], '/api/chats/0': chat, '/api/chats/0/entries': [], '/api/models': models, '/api/settings/tools': {} }
    return route.fulfill({ json: data[name] ?? agent })
  })
  await page.addInitScript(t => { localStorage.setItem('remotellm.token', 'test'); localStorage.setItem('remotellm.theme', t) }, theme)
  await page.goto('http://localhost:38941/#/chat/0')
  const sheet = async () => {
    await page.getByRole('button', { name: 'Меню чата' }).click()
    await page.locator('.sheet').getByRole('button', { name: /^Модель/ }).click()
    await page.locator('.effort').waitFor()
    await page.waitForTimeout(430)
  }
  await sheet()
  const slider = page.getByRole('slider', { name: 'Уровень рассуждений' }), key = page.getByRole('button', { name: 'Непрерывное' })
  return {
    page, sheet, slider, key, patches,
    title: () => page.locator('.effort__value').innerText(), line: () => page.locator('.effort__model').innerText(),
    done: async () => { assert.deepEqual(errors, []); await context.close() },
  }
}

const scenarios = {
  async 'the key selects the level, warns about limits and saves it'(browser) {
    const t = await open(browser)
    assert.equal(await t.key.getAttribute('aria-pressed'), 'false')
    await t.key.tap()
    assert.equal(await t.key.getAttribute('aria-pressed'), 'true')
    assert.equal(await t.title(), 'Непрерывное')
    assert.equal(await t.line(), 'Быстрее расходует лимиты')
    assert.equal(await t.slider.getAttribute('aria-valuetext'), 'Непрерывное')
    await t.page.locator('.effort__model', { hasText: 'GPT-6.3-Astra' }).waitFor()
    await t.page.locator('.sheet__actions .btn--primary').click()
    await t.page.locator('.sheet').waitFor({ state: 'hidden' })
    assert.equal(t.patches.at(-1).effort, 'persistent')
    await t.sheet()
    assert.equal(await t.key.getAttribute('aria-pressed'), 'true')
    assert.equal(await t.line(), 'GPT-6.3-Astra', 'the warning belongs to the choice, not to every opening')
    await t.done()
  },
  async 'every way back to the scale works'(browser) {
    const t = await open(browser)
    await t.key.tap(); await t.key.tap()
    assert.equal(await t.title(), 'Высокое', 'the key returns the previous level')
    await t.key.tap()
    const box = await t.slider.boundingBox(), at = i => 24 + (box.width - 48) * i / scale.length
    await t.page.waitForTimeout(400)
    await t.page.mouse.click(box.x + at(3), box.y + box.height / 2)
    assert.equal(await t.title(), 'Высокое', 'the same level can be chosen on the scale')
    await t.key.tap(); await t.page.mouse.click(box.x + at(1), box.y + box.height / 2)
    assert.equal(await t.title(), 'Низкое')
    await t.key.tap(); await t.slider.press('ArrowRight')
    assert.equal(await t.title(), 'Среднее')
    await t.slider.press('Tab'); await t.page.keyboard.press('Enter')
    assert.equal(await t.title(), 'Непрерывное', 'the key works from the keyboard')
    await t.done()
  },
  async 'a model without the level has no key and drops the choice'(browser) {
    const t = await open(browser, { effort: 'persistent' })
    assert.equal(await t.title(), 'Непрерывное')
    await t.page.getByRole('radio', { name: /GPT-6\.2-Sol/ }).click()
    assert.equal(await t.key.count(), 0)
    assert.equal(await t.page.locator('.effort__sky, .effort__drops').count(), 0)
    assert.equal(await t.title(), 'По умолчанию')
    await t.page.getByRole('radio', { name: /GPT-6\.3-Astra/ }).click()
    assert.equal(await t.key.getAttribute('aria-pressed'), 'false')
    await t.done()
  },
  async 'geometry at 320, 390 and 1280 px in both themes'(browser) {
    for (const [width, theme] of [[320, 'dark'], [390, 'light'], [1280, 'dark']]) {
      const t = await open(browser, { width, theme })
      const look = () => t.page.evaluate(() => {
        const box = s => document.querySelector(s).getBoundingClientRect(), [thumb, key] = document.querySelectorAll('.effort__drops i')
        const track = box('.effort__track'), a = thumb.getBoundingClientRect(), b = key.getBoundingClientRect(), hit = box('.effort__persist')
        const body = document.querySelector('.sheet__body')
        return { wide: body.scrollWidth > body.clientWidth, gap: b.left - track.right, apart: b.left - a.left, key: [hit.width, hit.height, hit.left - b.left, hit.top - b.top], end: Math.round(b.right - box('.effort__slider').right) }
      })
      const off = await look()
      assert.equal(off.wide, false); assert.equal(Math.round(off.gap), 8); assert.deepEqual(off.key, [48, 48, 0, 0]); assert.equal(off.end, 0)
      await t.key.tap(); await t.page.waitForTimeout(450)
      const on = await look()
      assert.equal(on.wide, false); assert.ok(Math.abs(on.apart) < .5, 'the thumb is inside the key'); assert.ok(on.gap < 0, 'the scale reaches the key')
      await t.done()
    }
  },
  async 'stars move, and stand still with reduced motion'(browser) {
    for (const [reducedMotion, moves] of [['no-preference', true], ['reduce', false]]) {
      const t = await open(browser, { reducedMotion })
      await t.key.tap(); await t.page.waitForTimeout(500)
      const frame = () => t.page.evaluate(() => { const c = document.querySelector('.effort__sky canvas'); return c.getContext('2d').getImageData(0, 0, c.width, c.height).data.reduce((s, v, i) => (s * 31 + v * (i % 97)) % 1e9, 7) })
      const empty = await t.page.evaluate(() => { const c = document.querySelector('.effort__sky canvas'); return !c.getContext('2d').getImageData(0, 0, c.width, c.height).data.some(Boolean) })
      assert.equal(empty, false, 'stars are drawn')
      const a = await frame(); await t.page.waitForTimeout(300)
      assert.equal(a !== await frame(), moves, reducedMotion)
      await t.key.tap(); await t.page.waitForTimeout(500)
      const b = await frame(); await t.page.waitForTimeout(200)
      assert.equal(b, await frame(), 'the animation stops after switching off')
      await t.done()
    }
  },
}

;(async () => {
  const browser = await chromium.launch({ channel: 'chrome' })
  let failed = 0
  try {
    await Promise.all(Object.entries(scenarios).map(async ([name, run]) => {
      try { await run(browser); console.log('ok   ' + name) } catch (e) { failed++; console.log('FAIL ' + name + '\n' + e.stack) }
    }))
  } finally { await browser.close() }
  if (failed) process.exit(1)
  console.log('Passed: ' + Object.keys(scenarios).length + ' scenarios')
})()
