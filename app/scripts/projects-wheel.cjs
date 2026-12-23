// Run after npm run build with local Chrome and playwright-core. The mouse wheel scrolls the row of projects.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')

async function open(browser, width, { count = 24, reducedMotion = 'no-preference' } = {}) {
  const context = await browser.newContext({ locale: 'ru-RU', viewport: { width, height: 760 }, serviceWorkers: 'block', reducedMotion })
  const page = await context.newPage(), errors = []
  page.setDefaultTimeout(4000); page.on('pageerror', e => errors.push(e.message))
  const projects = Array.from({ length: count }, (_, i) => ({ id: 'p' + i, name: 'Project ' + i, path: 'p' + i }))
  await page.routeWebSocket('**/*', ws => ws.onMessage(() => ws.send(JSON.stringify({ type: 'hello', serverTime: new Date().toISOString() }))))
  await page.route('**/*', route => {
    const name = new URL(route.request().url()).pathname
    if (!name.startsWith('/api/')) return route.fulfill({ path: path.join(__dirname, '../dist', name === '/' ? 'index.html' : name.slice(1)) })
    return route.fulfill({ json: { '/api/projects': projects, '/api/chats': [], '/api/settings/tools': {} }[name] ?? { id: 'codex', name: 'Codex', product: 'Codex' } })
  })
  await page.addInitScript(() => localStorage.setItem('remotellm.token', 'test'))
  await page.goto('http://localhost:38941/#/')
  await page.locator('.project-dot').nth(count).waitFor()
  const strip = page.locator('.projects'), box = await strip.boundingBox()
  await page.mouse.move(box.x + Math.min(box.width, width) / 2, box.y + Math.min(box.height, 400) / 2)
  const at = () => strip.evaluate(e => ({ x: Math.round(e.scrollLeft), y: Math.round(e.scrollTop), room: e.scrollWidth - e.clientWidth }))
  // Waits until the row stands still.
  const settled = async () => { let a = await at(); for (;;) { await page.waitForTimeout(120); const b = await at(); if (b.x === a.x && b.y === a.y) return b; a = b } }
  return { page, strip, at, settled, done: async () => { assert.deepEqual(errors, []); await context.close() } }
}

const scenarios = {
  async 'the wheel scrolls the row both ways, fast turns add up, edges hold'(browser) {
    for (const width of [390, 1000]) {
      const t = await open(browser, width)
      await t.page.mouse.wheel(0, 100); assert.ok(Math.abs((await t.settled()).x - 100) <= 1, String(width))
      for (let i = 0; i < 4; i++) await t.page.mouse.wheel(0, 100)
      assert.ok(Math.abs((await t.settled()).x - 500) <= 1, 'four quick turns are four steps')
      await t.page.mouse.wheel(0, -200); assert.ok(Math.abs((await t.settled()).x - 300) <= 1)
      await t.page.mouse.wheel(0, 90000); const end = await t.settled(); assert.ok(end.room - end.x <= 1, 'the last project is reachable')
      const last = await t.page.locator('.project-dot').last().boundingBox(), view = await t.strip.boundingBox()
      assert.ok(last.x + last.width <= view.x + view.width + 1)
      await t.page.mouse.wheel(0, -90000); assert.equal((await t.settled()).x, 0)
      await t.done()
    }
  },
  async 'the movement is smooth, and instant with reduced motion'(browser) {
    for (const [reducedMotion, smooth] of [['no-preference', true], ['reduce', false]]) {
      const t = await open(browser, 390, { reducedMotion })
      const seen = await t.strip.evaluate(e => new Promise(done => {
        const positions = new Set(); const end = performance.now() + 450
        e.dispatchEvent(new WheelEvent('wheel', { deltaY: 200, cancelable: true, bubbles: true }))
        ;(function look() { positions.add(Math.round(e.scrollLeft)); performance.now() < end ? requestAnimationFrame(look) : done([...positions]) })()
      }))
      assert.equal(seen.at(-1), 200); assert.equal(seen.length > 5, smooth, reducedMotion + ' ' + seen.length)
      await t.done()
    }
  },
  async 'browser gestures stay with the browser'(browser) {
    const t = await open(browser, 390)
    const taken = init => t.strip.evaluate((e, init) => !e.dispatchEvent(new WheelEvent('wheel', { cancelable: true, bubbles: true, ...init })), init)
    assert.equal(await taken({ deltaY: 100, ctrlKey: true }), false, 'zoom')
    assert.equal(await taken({ deltaX: 80, deltaY: 10 }), false, 'horizontal touchpad swipe')
    assert.equal(await taken({ deltaY: 100, shiftKey: true }), false, 'Shift + wheel')
    assert.equal(await taken({ deltaY: -100 }), false, 'nothing to scroll at the left edge')
    assert.equal((await t.settled()).x, 0)
    assert.equal(await taken({ deltaY: 3, deltaMode: 1 }), true); assert.equal((await t.settled()).x, 72, 'lines are converted to pixels')
    await t.page.mouse.wheel(0, 300); await t.page.waitForTimeout(60); await t.page.locator('.project-dot').nth(3).dispatchEvent('pointerdown')
    const held = (await t.at()).x; await t.page.waitForTimeout(200); assert.equal((await t.at()).x, held, 'a press stops the movement')
    await t.done()
    const few = await open(browser, 1000, { count: 2 }); await few.page.mouse.wheel(0, 100); assert.equal((await few.settled()).x, 0); await few.done()
  },
  async 'the vertical list on a wide screen scrolls as before'(browser) {
    const t = await open(browser, 1280)
    await t.page.mouse.wheel(0, 200); const p = await t.settled()
    assert.equal(p.x, 0); assert.ok(p.y > 100, 'vertical scroll ' + p.y)
    await t.done()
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
