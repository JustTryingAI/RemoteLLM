// From app/: npm run build && npm install --no-save playwright-core && node scripts/adaptive-layout.cjs
// Local Chrome, no account, real compiled UI with in-memory API fixtures.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')
const projects = ['Atlas', 'Beta'].map(id => ({ id, name: id, path: id }))
const agent = { id: 'codex', name: 'Codex', product: 'Codex', modes: [{ id: 'default', title: 'Default' }] }
const chats = projects.map(({ id }, index) => ({
  id: String(index), projectId: id, agent, title: 'Demo ' + index, updatedAt: new Date().toISOString(),
  status: 'idle', unread: index === 1, permissionMode: 'default', pendingPermissions: [],
  context: { percentage: 38, maxTokens: 1000, totalTokens: 380, at: new Date().toISOString() },
}))
const longName = 'EXAMPLE-PROJECT-WITH-A-LONG-NAME'
projects.push({ id: 'Empty', name: longName, path: 'Empty' })
chats.push({ ...chats[0], id: '2', projectId: 'Beta', title: 'Needs approval', status: 'waiting' })
const entries = Array.from({ length: 80 }, (_, i) => ({
  seq: i + 1, at: new Date().toISOString(), kind: i % 2 ? 'assistant' : 'user',
  text: 'Entry ' + i + '. ' + 'A long line of text that wraps as the reading pane gets narrower. '.repeat(5),
}))

async function run(browser, engine) {
  Object.assign(agent, { id: engine, name: engine === 'claude' ? 'Claude' : 'Codex', product: engine })
  const page = await browser.newPage({ locale: 'ru-RU',  viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const sent = []
  const preview = Buffer.from(await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 480
    canvas.height = 120
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#52769d'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/webp', 0.9).split(',')[1]
  }), 'base64')
  let loads = 0
  entries.at(-1).text = '![Preview](https://example.org/preview.webp)'

  let socket
  await page.routeWebSocket('**/*', ws => {
    socket = ws
    ws.onMessage(() => ws.send(JSON.stringify({ type: 'hello', serverTime: new Date().toISOString() })))
  })
  await page.route('**/*', route => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.href === 'https://example.org/preview.webp') {
      assert.ok(!req.headers().authorization)
      return route.fulfill({ body: preview, contentType: 'image/webp' })
    }
    assert.equal(url.origin, 'http://localhost:38941')
    const name = url.pathname
    if (!name.startsWith('/api/')) {
      const file = name === '/' ? 'index.html' : name.slice(1)
      return route.fulfill({ path: path.join(__dirname, '../dist', file) })
    }
    if (name === '/api/chats/0/messages' && req.method() === 'POST') {
      sent.push(req.postDataJSON().text)
      return route.fulfill({ json: { ok: true } })
    }
    assert.equal(req.method(), 'GET', 'Navigation must not change the unread chat')
    if (name.endsWith('/entries')) loads++
    const fixtures = {
      '/api/projects': projects, '/api/chats': chats, '/api/chats/0': chats[0],
      '/api/chats/2': chats[2], '/api/chats/2/entries': [],
      '/api/chats/0/entries': entries, '/api/settings/tools': { codexImagePreviews: true },
    }
    return route.fulfill({ json: fixtures[name] ?? agent })
  })
  await page.addInitScript(() => {
    localStorage.setItem('remotellm.token', 'test')
    sessionStorage.setItem('remotellm.home.project', 'Atlas')
  })
  await page.goto('http://localhost:38941/#/chat/0')
  await page.locator('.feed .bubble').first().waitFor()
  const dial = page.locator('.context-dial')
  const card = page.locator('.context-card')
  for (const method of ['click', 'keyboard', 'escape']) {
    if (method === 'click') await dial.click()
    else await dial.press('Enter')
    await card.waitFor()
    if (method === 'escape') await page.keyboard.press('Escape')
    else await page.mouse.click(100, 300)
    await card.waitFor({ state: 'hidden' })
    assert.equal(await dial.evaluate(el => el.matches(':focus-visible')), method === 'escape')
  }

  for (const width of [320, 390, 456, 767]) {
    await page.setViewportSize({ width, height: 800 })
    const header = await page.locator('.chat-head').evaluate(el => {
      const box = selector => el.querySelector(selector).getBoundingClientRect()
      const back = box('.phone-back button')
      const menu = box('button[aria-label="Меню чата"]')
      const avatar = box('.avatar')
      const title = box('.chat-head__text')
      const dial = box('.context-dial')
      return {
        back: [back.width, back.height], menu: [menu.width, menu.height],
        avatarLeft: avatar.left, titleLeft: title.left, menuRight: menu.right,
        fits: el.scrollWidth <= el.clientWidth && back.right <= avatar.left &&
          title.right <= dial.left && dial.right === menu.left,
      }
    })
    assert.deepEqual(header.back, [38, 54])
    assert.deepEqual(header.menu, [36, 54])
    assert.ok(header.avatarLeft <= 38 && header.titleLeft <= 84 && header.fits)
    assert.equal(header.menuRight, width)
    if (width === 390) {
      // Точки по обе стороны границы должны попадать в разные кнопки.
      assert.equal(await page.evaluate(() => document.elementFromPoint(353, 30).closest('.context-dial') !== null), true)
      assert.equal(await page.evaluate(() => document.elementFromPoint(355, 30).closest('button')?.ariaLabel), 'Меню чата')
    }
  }
  for (const width of [768, 1024, 1200, 1440]) {
    await page.setViewportSize({ width, height: 800 })
    const spacing = await page.locator('.chat-head').evaluate(el => {
      const box = selector => el.querySelector(selector).getBoundingClientRect()
      const header = el.getBoundingClientRect()
      const nav = box('.list-toggle')
      const menu = box('button[aria-label="Меню чата"]')
      return [nav.left - header.left, box('.chat-head__titles').left - nav.right,
        menu.left - box('.context-dial').right, header.right - menu.right, nav.width, menu.width]
    })
    assert.deepEqual(spacing, [16, 12, 12, 16, 44, 44])
  }
  await page.setViewportSize({ width: 320, height: 800 })
  const image = page.locator('.prose img')
  await image.evaluate(el => el.decode())
  assert.ok(await image.evaluate(el => {
    const rect = el.getBoundingClientRect()
    const bubble = el.closest('.bubble').getBoundingClientRect()
    return rect.width > 0 && rect.left >= bubble.left && rect.right <= bubble.right &&
      Math.abs(rect.width * el.naturalHeight / el.naturalWidth - rect.height) < 1
  }))
  await image.click()
  await page.locator('.viewer img').waitFor()
  await page.keyboard.press('Escape')
  await page.locator('.viewer').waitFor({ state: 'hidden' })
  await page.setViewportSize({ width: 1440, height: 900 })
  const field = page.locator('.composer__input')
  await field.fill('Draft')
  const original = await field.elementHandle()
  // An incoming event may reorder the list, but must not switch projects or replace the draft.
  socket.send(JSON.stringify({type:'chat',chat:{...chats[1],status:'working'}}))
  await page.locator('.project-dot[title="Beta"] .project-signal--working').waitFor()
  assert.ok(page.url().endsWith('/chat/0'))
  assert.equal(await field.inputValue(), 'Draft')
  socket.send(JSON.stringify({type:'chat',chat:chats[1]}))
  await page.locator('.project-dot[title="Beta"] .project-signal--working').waitFor({state:'hidden'})
  await page.locator('.composer input[type=file]').setInputFiles({name:'demo.webp',mimeType:'image/webp',buffer:preview})
  await page.locator('.attachment__remove').waitFor()
  const initial = loads
  // Let the attachment resize the composer before measuring the reading position.
  await page.locator('.chat-body .scroll').evaluate(async el => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const moved = new Promise(resolve => el.addEventListener('scroll', resolve, { once: true }))
    el.scrollTop = el.scrollHeight / 2
    await moved
  })
  await page.locator('.jump').waitFor()
  const position = () => page.evaluate(() => {
    const top = document.querySelector('.chat-body .scroll').getBoundingClientRect().top
    const item = [...document.querySelectorAll('.bubble')].find(el => el.getBoundingClientRect().bottom > top)
    return item.textContent.split('.')[0]
  })
  await page.waitForTimeout(100)
  const before = await position()
  for (const width of [390, 320, 767, 768, 1024, 1199, 1200, 1440]) {
    await page.setViewportSize({ width, height: 900 })
    await page.waitForTimeout(100)
    const chat = await page.locator('.detail').boundingBox()
    assert.equal(chat.width, width - (width >= 1200 ? 560 : width >= 768 ? 320 : 0))
    assert.ok(await original.evaluate(el => el.isConnected))
    assert.equal(await field.inputValue(), 'Draft')
    assert.equal(await page.locator('.attachment__remove').count(), 1)
    assert.equal(await position(), before, 'Reading position at width ' + width)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  }
  assert.equal(loads, initial)
  const fold = async (control, pane, width) => {
    await page.click(control)
    await page.locator('.workspace').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)))
    assert.equal(await page.locator(pane).evaluate(el => el.clientWidth), width)
  }
  await fold('.rail-toggle', '.home__header', 78)
  const centers = await page.locator('.rail-tools svg,.project-dot__circle,.rail-toggle svg').evaluateAll(nodes =>
    nodes.map(el => { const r = el.getBoundingClientRect(); return r.x + r.width / 2 }))
  assert.ok(centers.length >= 6 && centers.every(x => x === 39))
  await fold('.rail-toggle', '.home__header', 220)
  // Measure the actual message canvas and composer, not just their outer column.
  async function checkCanvas() {
    const [viewport, feed, chat, dock, composer] = await page.evaluate(() =>
      ['.chat-body .scroll', '.feed', '.detail', '.dock', '.composer']
        .map(selector => document.querySelector(selector).clientWidth))
    assert.equal(feed, viewport, 'messages should fill the scrollable area')
    assert.equal(dock, chat, 'the dock should fill the chat pane')
    return composer
  }
  for (const [width, released] of [[1440, 340], [1920, 340], [1024, 320]]) {
    await page.setViewportSize({ width, height: 900 })
    const originalWidth = await checkCanvas()
    await fold('.list-toggle', '.detail', width - (width >= 1200 ? 220 : 0))
    assert.equal(await checkCanvas(), originalWidth + released)
    await fold('.list-toggle', '.detail', width - (width >= 1200 ? 560 : 320))
    assert.equal(await checkCanvas(), originalWidth)
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  for (const text of ['Draft', 'Line 1\nLine 2\nLine 3']) {
    await field.fill(text)
    await page.waitForFunction(() => {
      const outer = document.querySelector('.composer-box').getBoundingClientRect()
      const button = document.querySelector('.composer__send').getBoundingClientRect()
      return Math.abs(outer.top + outer.height / 2 - button.top - button.height / 2) < 1
    })
  }
  await field.fill('Draft')
  await page.fill('.list-search input', 'Atlas')
  await page.click('.project-dot[title="Beta"]')
  await page.waitForURL(/#\/chat\/2$/)
  assert.equal(await page.locator('.list-heading [data-moving]').count(), 0)
  assert.equal(await page.locator('.chat-row').count(), 2)
  assert.equal(await page.locator('.chat-row').first().getAttribute('aria-current'), 'page')
  assert.equal(await page.locator('.chat-head__project').textContent(), 'Beta')
  assert.equal(await page.locator('.attachment__remove').count(), 0)
  await field.fill('Beta draft')
  await page.click('.project-dot[title="Beta"]')
  assert.equal(await page.locator('.chat-row').count(), 3)
  assert.ok(page.url().endsWith('/chat/2'))
  assert.equal(await field.inputValue(), 'Beta draft')
  await page.click(`.project-dot[title="${longName}"]`)
  await page.locator('.welcome').waitFor()
  const plus = page.locator('.list-heading .icon-btn')
  const bounds = await plus.boundingBox()
  const column = await page.locator('.home__sheet').boundingBox()
  assert.ok(bounds.x + bounds.width <= column.x + column.width, JSON.stringify({ bounds, column }))
  await page.locator('.list-heading .chat-title[data-moving]').waitFor()
  await plus.click({ trial: true })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.locator('.list-heading .chat-title:not([data-moving])').waitFor()
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  assert.equal(await field.count(), 0)
  await page.click(`.project-dot[title="${longName}"]`)
  assert.equal(await page.locator('.chat-row').count(), 3)
  assert.ok(await page.locator('.welcome').isVisible())
  assert.equal(await field.count(), 0)
  await page.click('.project-dot[title="Atlas"]')
  await page.waitForURL(/#\/chat\/0$/)
  assert.equal(await field.inputValue(), 'Draft')
  assert.equal(await page.locator('.attachment__remove').count(), 1)
  await page.locator('.feed .bubble').first().waitFor()
  const delta = () => socket.send(JSON.stringify({ type: 'delta', chatId: '0', text: 'Stream '.repeat(400) }))
  const bottomGap = () => page.locator('.chat-body .scroll').evaluate(el =>
    el.scrollHeight - el.scrollTop - el.clientHeight)
  delta()
  await page.locator('.stream__cursor').waitFor()
  assert.ok(await bottomGap() < 2)
  await page.mouse.move(900, 420)
  await page.mouse.wheel(0, -12)
  await page.waitForFunction(() => {
    const el = document.querySelector('.chat-body .scroll')
    return el.scrollHeight - el.scrollTop - el.clientHeight > 2
  })
  await page.locator('.jump').waitFor()
  const top = () => page.locator('.chat-body .scroll').evaluate(el => el.scrollTop)
  await page.waitForTimeout(100)
  const reading = await top()
  delta()
  await page.waitForFunction(() => document.querySelector('.stream__cursor').parentElement.textContent.length > 3000)
  assert.ok(Math.abs((await top()) - reading) < 2)
  await page.click('.jump')
  await page.waitForFunction(() => {
    const el = document.querySelector('.chat-body .scroll')
    return el.scrollHeight - el.scrollTop - el.clientHeight < 2
  })
  await page.locator('.attachment__remove').click()
  await field.press('End')
  await field.press('Shift+Enter')
  assert.equal(await field.inputValue(), 'Draft\n')
  await field.press('Enter')
  await page.waitForFunction(() => document.querySelector('.composer__input').value === '')
  // Поле свободно сразу, запрос уходит следом.
  for (let i = 0; i < 50 && !sent.length; i++) await page.waitForTimeout(50)
  assert.deepEqual(sent, ['Draft'])
  await page.click('.rail-tools [title="Настройки"]')
  await page.getByRole('dialog',{name:'Настройки'}).waitFor()
  assert.equal(await page.locator('.sheet__back').count(),0)
  await page.getByRole('radio', { name: /^Enter — новая строка/ }).click()
  await page.reload()
  await field.fill('Remote')
  await field.press('Enter')
  assert.equal(await field.inputValue(), 'Remote\n')
  await field.press('Control+Enter')
  await page.waitForFunction(() => document.querySelector('.composer__input').value === '')
  for (let i = 0; i < 50 && sent.length < 2; i++) await page.waitForTimeout(50)
  assert.deepEqual(sent, ['Draft', 'Remote'])
  assert.deepEqual(errors, [])
  console.log(engine, 'Passed: focus, drafts, attachment, reading position, alignment and navigation')
}

;(async () => {
  const browser = await chromium.launch({ channel: 'chrome' })
  try {
    for (const engine of ['codex', 'claude']) await run(browser, engine)
  } finally { await browser.close() }
})()
