// Run after npm run build with playwright-core and Chrome. No external server or account.
// Кольцо лимитов в шапке чата, карточка, выбор индикаторов и поведение при плохих ответах сервера.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')

const sec = s => Math.floor(Date.now() / 1000) + s

async function test(browser, width, engine) {
  const page = await browser.newPage({ locale: 'ru-RU',  viewport: { width, height: 800 }, hasTouch: true, serviceWorkers: 'block' })
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const agent = { id: engine, name: engine === 'codex' ? 'Codex' : 'Claude', product: engine,
    modes: [{ id: 'default', title: 'Default' }] }
  const projects = [{ id: 'demo', name: 'Атлас', path: 'example' }]
  const chats = ['Главная страница', 'Документация'].map((title, i) => ({
    id: String(i), projectId: 'demo', agent, title, status: 'idle', updatedAt: new Date().toISOString(),
    pendingPermissions: [], permissionMode: 'default',
    context: { percentage: 43, maxTokens: 1000000, totalTokens: 430000, modelWindow: 1000000, compactAt: 900000, model: 'model-x', effort: 'high', at: new Date().toISOString() },
  }))
  const entries = [{ kind: 'assistant', text: 'Готов обсудить макет. Пришлите пример.', at: new Date().toISOString(), seq: 1 }]
  const fixtures = { '/api/chats': chats, '/api/projects': projects, '/api/agent': agent }
  for (const chat of chats) {
    fixtures['/api/chats/' + chat.id] = chat
    fixtures['/api/chats/' + chat.id + '/entries'] = entries
  }
  const full = () => engine === 'codex'
    ? { week: { usedPercent: 69, resetsAt: sec(3 * 86400) }, at: Date.now() }
    : { fiveHour: { usedPercent: 28, resetsAt: sec(7200) }, week: { usedPercent: 76, resetsAt: sec(3 * 86400) }, at: Date.now() }
  let gate
  let count = 0, reply = () => ({ json: { limits: full() } })
  const home = 'http://localhost:38941/'
  await page.routeWebSocket('**/*', ws => ws.onMessage(() => ws.send(JSON.stringify({ type: 'hello' }))))
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    assert.equal(url.origin, home.slice(0, -1))
    const name = url.pathname
    if (name.endsWith('/limits')) {
      count++
      if (gate) await gate
      return route.fulfill(reply())
    }
    if (name.startsWith('/api/')) return route.fulfill({ json: fixtures[name] ?? {} })
    return route.fulfill({ path: path.join(__dirname, '../dist', name === '/' ? 'index.html' : name.slice(1)) })
  })
  await page.addInitScript(theme => {
    localStorage.setItem('remotellm.token', 'test')
    localStorage.setItem('remotellm.theme', theme)
  }, width === 320 ? 'dark' : 'light')
  const dials = page.locator('.context-dial:visible')
  const limitsDial = page.locator('.context-dial[aria-label^="Лимиты аккаунта"]')
  const card = page.locator('.context-card')
  let visit = 0
  async function chat(id = 0) {
    await page.goto(home + '?visit=' + (++visit) + '#/chat/' + id)
    await page.locator('.feed .bubble').first().waitFor()
  }
  async function settings() {
    await page.goto(home + '?visit=' + (++visit) + '#/')
    await page.locator('[aria-label="Ещё"]:visible,[title="Ещё"]:visible').first().tap()
    await page.locator('.menu__item').filter({ hasText: 'Настройки' }).first().tap()
    await page.locator('.menu__item').filter({ hasText: 'Индикаторы' }).tap()
    await page.locator('.dial-settings input[value=both]').waitFor()
    assert.equal(await page.locator('.dial-settings input').first().getAttribute('value'), 'none')
  }
  async function closeCard() {
    await page.keyboard.press('Escape')
    await card.waitFor({ state: 'detached' })
  }

  // Без сохранённого выбора одно окно объединяем с контекстом, два показываем рядом.
  chats[1].context = { ...chats[0].context, percentage: 56, totalTokens: 562900 }
  await chat()
  await page.locator('.chat-head .context-ring--double').waitFor()
  const single = engine === 'codex'
  assert.equal(await dials.count(), single ? 1 : 2)
  const geometry = () => [...document.querySelectorAll('.chat-head .context-dial:not([hidden]) .context-ring')]
    .map(r => [r.offsetWidth, getComputedStyle(r).fontSize, ...[...r.querySelectorAll('circle[pathLength]')].map(c => c.getAttribute('r'))])

  if (width === 1280) {
    const initial = await page.evaluate(geometry)
    let release
    gate = new Promise(resolve => { release = resolve })
    const pending = page.waitForRequest(r => r.url().endsWith('/chats/1/limits'))
    await page.locator('.chat-row').filter({ hasText: chats[1].title }).click()
    await pending
    await dials.first().getByText('56%', { exact: true }).waitFor()
    for (let frame = 0; frame < 8; frame++) {
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)))
      assert.deepEqual(await page.evaluate(geometry), initial)
    }
    const response = page.waitForResponse(r => r.url().endsWith('/chats/1/limits'))
    release()
    await response
    gate = null
    assert.deepEqual(await page.evaluate(geometry), initial)
  }
  await dials.first().tap()
  await card.getByText('Контекст чата').waitFor()
  assert.equal(await card.getByText('Недельный лимит').count(), single ? 1 : 0)
  await closeCard()

  async function colors() {
    const results = await page.locator('.context-ring:visible circle[pathLength]').evaluateAll(arcs => arcs.map(arc => {
      const pct = parseFloat(arc.getAttribute('stroke-dasharray'))
      const stops = ['--accent', '--ring-gold', '--ring-orange', '--ring-coral', '--ring-red']
      const i = Math.max(0, Math.min(3, Math.floor((pct - 50) / 10)))
      const mix = Math.max(0, Math.min(100, (pct - 50 - i * 10) * 10))
      const ref = document.createElementNS('http://www.w3.org/2000/svg', 'circle')
      ref.style.stroke = 'color-mix(in oklch shorter hue, var(' + stops[i] + '), var(' + stops[i + 1] + ') ' + mix + '%)'
      arc.parentNode.append(ref)
      const expected = getComputedStyle(ref).stroke
      ref.remove()
      return [pct, expected, getComputedStyle(arc).stroke]
    }))
    assert.ok(results.length)
    for (const [pct, expected, actual] of results) assert.equal(actual, expected, 'ring ' + pct)
  }
  await colors()
  await settings()
  await page.locator('input[value=compact]').waitFor()
  assert.ok(await page.locator('input[value=auto]').isChecked())
  assert.equal(await page.locator('input[value=fiveHour]').count(), single ? 0 : 1)
  await colors()
  for (const mode of single ? ['compact'] : ['week', 'fiveHour', 'compact', 'splitWeek']) {
    await settings()
    await page.locator('.dial-settings input[value=' + mode + ']').tap()
    if (mode === 'compact') {
      await page.keyboard.press('Escape')
      const line = page.locator('.indicator-summary .chat-title__line')
      await line.waitFor()
      assert.match(await line.innerText(), /Контекст и неделя/)
      if (width === 320) {
        const aligned = await line.evaluate(el => {
          const label = el.closest('.menu__text')
          const motion = el.getAnimations()[0]
          const { delay, duration } = motion.effect.getTiming()
          motion.pause()
          return [0, 2, 4].every(n => {
            motion.currentTime = delay + duration * n
            return Math.abs(el.getBoundingClientRect().left - label.getBoundingClientRect().left) < .5
          })
        })
        assert.ok(aligned, 'The returning label must align with the title')
      }
    }
    await chat(1)
    await page.waitForFunction(() => document.querySelector('.chat-head [aria-label*="Лимиты аккаунта"]'))
    assert.equal(await dials.count(), mode === 'splitWeek' ? 2 : 1)
    const ring = dials.last()
    assert.equal((await ring.innerText()).trim(), mode === 'compact' ? '56%' : mode === 'fiveHour' ? '28%' : '76%')
    await ring.tap()
    await card.getByText('Недельный лимит').waitFor()
    await colors()
    await closeCard()
  }
  if (!single && width === 1280) {
    await settings()
    await page.locator('input[value=week]').click()
    reply = () => ({ json: { limits: { week: full().week, at: Date.now() } } })
    await chat()
    await limitsDial.waitFor()
    assert.equal(await dials.count(), 1)
    assert.equal(await limitsDial.innerText(), '76%')
    await settings()
    assert.equal(await page.locator('input[value=limits]').isChecked(), true)
    await page.locator('input[value=auto]').click()
    reply = () => ({ json: { limits: full() } })
    await chat()
    await limitsDial.waitFor()
    assert.equal(await dials.count(), 2)
  }
  // Выбор, сохранённый в #85, должен по-прежнему давать два отдельных индикатора.
  await page.evaluate(() => {
    localStorage.setItem('remotellm.headerDials', 'both')
  })
  await chat()
  await limitsDial.waitFor()
  assert.equal(await dials.count(), 2)
  assert.equal((await dials.first().innerText()).trim(), '43%')
  assert.equal((await limitsDial.innerText()).trim(), engine === 'codex' ? '69%' : '28%')
  assert.equal(await limitsDial.locator('circle').count(), engine === 'codex' ? 2 : 4)
  const label = await limitsDial.getAttribute('aria-label')
  assert.ok(label.includes(engine === 'codex' ? 'неделя — 69%' : '5 часов — 28%, неделя — 76%'), label)

  await limitsDial.tap()
  await card.getByText('Недельный лимит').waitFor()
  assert.equal(await card.getByText('Лимит на 5 часов').count(), engine === 'codex' ? 0 : 1)
  await card.getByText(engine === 'codex' ? '31%' : '24%', { exact: true }).waitFor()
  await page.waitForTimeout(350)
  const box = await card.boundingBox()
  assert.ok(box.x >= 0 && box.x + box.width <= width, 'card inside the window: ' + JSON.stringify(box))
  assert.ok(await card.evaluate(el => el.clientWidth >= el.scrollWidth))
  await closeCard()
  await dials.first().tap()
  await card.getByText('Контекст чата').waitFor()
  await closeCard()

  // Выбор индикаторов.
  for (const [mode, visible] of [['none', 0], ['context', 1], ['limits', 1], ['both', 2]]) {
    await settings()
    const input = page.locator('.dial-settings input[value=' + mode + ']')
    await input.tap()
    assert.equal(await input.isChecked(), true)
    const before = count
    await chat()
    if (mode === 'limits' || mode === 'both') await limitsDial.waitFor()
    else await page.waitForTimeout(300)
    assert.equal(await dials.count(), visible, mode)
    if (mode === 'none' || mode === 'context') assert.equal(count, before, 'no requests in mode ' + mode)
    if (mode === 'limits') assert.equal(await dials.first().getAttribute('aria-label'), label)
  }

  // Сервер не знает лимитов, отвечает ошибкой, мусором или это старый сервер — колец лимитов нет, ошибок нет.
  for (const bad of [
    () => ({ json: { limits: null } }),
    () => ({ status: 500, json: { error: 'boom' } }),
    () => ({ status: 404, json: { error: 'not found' } }),
    () => ({ json: { limits: { fiveHour: 'x', week: { usedPercent: 'many', resetsAt: 1 }, at: 'now' } } }),
    () => ({ json: { limits: { week: { usedPercent: 50, resetsAt: sec(-60) }, at: Date.now() } } }),
    () => ({ body: 'not json', contentType: 'text/plain' }),
  ]) {
    reply = bad
    const before = count
    await chat(1)
    while (count === before) await page.waitForTimeout(50)
    await page.waitForTimeout(150)
    assert.equal(await limitsDial.count(), 0, JSON.stringify(bad()))
    assert.equal(await dials.count(), 1)
  }

  // Окно, у которого прошёл сброс, пропадает без нового запроса.
  reply = () => ({ json: { limits: { week: { usedPercent: 40, resetsAt: sec(2) }, at: Date.now() } } })
  await chat()
  await limitsDial.waitFor()
  await limitsDial.waitFor({ state: 'detached', timeout: 5000 })

  assert.deepEqual(errors, [])
  console.log(engine, width, 'OK', count)
  await page.close()
}

// Одна настройка на всех агентов: у Codex только неделя, у Claude два окна. Кольцо — дуги снаружи внутрь.
async function shared(browser, width) {
  const page = await browser.newPage({ locale: 'ru-RU', viewport: { width, height: 800 }, hasTouch: true, serviceWorkers: 'block' })
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const agents = { codex: { id: 'codex', name: 'Codex', product: 'codex' }, claude: { id: 'claude', name: 'Claude', product: 'claude' } }
  const chats = Object.values(agents).map(agent => ({
    id: agent.id, projectId: 'demo', agent, title: 'Чат ' + agent.name, status: 'idle', updatedAt: new Date().toISOString(),
    pendingPermissions: [], permissionMode: 'default',
    context: { percentage: 43, maxTokens: 1000000, totalTokens: 430000, model: 'model-x', effort: 'high', at: new Date().toISOString() },
  }))
  const window = (usedPercent, seconds) => ({ usedPercent, resetsAt: sec(seconds) })
  const limits = {
    codex: { week: window(69, 3 * 86400), at: Date.now() },
    claude: { fiveHour: window(28, 7200), week: window(76, 3 * 86400), at: Date.now() },
  }
  const fixtures = { '/api/chats': chats, '/api/projects': [{ id: 'demo', name: 'Атлас', path: 'example' }], '/api/agent': agents.codex }
  for (const chat of chats) {
    fixtures['/api/chats/' + chat.id] = chat
    fixtures['/api/chats/' + chat.id + '/entries'] = [{ kind: 'assistant', text: 'Готов.', at: new Date().toISOString(), seq: 1 }]
  }
  await page.routeWebSocket('**/*', ws => ws.onMessage(() => ws.send(JSON.stringify({ type: 'hello' }))))
  await page.route('**/*', route => {
    const name = new URL(route.request().url()).pathname
    const engine = name.match(/^\/api\/chats\/(\w+)\/limits$/)?.[1]
    if (engine) return route.fulfill({ json: { limits: limits[engine] } })
    if (name.startsWith('/api/')) return route.fulfill({ json: fixtures[name] ?? {} })
    return route.fulfill({ path: path.join(__dirname, '../dist', name === '/' ? 'index.html' : name.slice(1)) })
  })
  await page.addInitScript(() => localStorage.setItem('remotellm.token', 'test'))
  let visit = 0
  const open = hash => page.goto('http://localhost:38941/?visit=' + (++visit) + hash)
  const rings = () => page.locator('.chat-head .context-dial:not([hidden]) .context-ring').evaluateAll(list => list.map(ring =>
    [...ring.querySelectorAll('circle[pathLength]')].map(arc => parseFloat(arc.getAttribute('stroke-dasharray'))).join('+')).join(' '))
  async function shows(engine, expected, note) {
    await open('#/chat/' + engine)
    await page.locator('.feed .bubble').first().waitFor()
    const until = Date.now() + 3000
    while (await rings() !== expected && Date.now() < until) await page.waitForTimeout(30)
    assert.equal(await rings(), expected, engine + ' ' + note)
  }
  async function settings() {
    await open('#/')
    await page.locator('[aria-label="Ещё"]:visible,[title="Ещё"]:visible').first().tap()
    await page.locator('.menu__item').filter({ hasText: 'Настройки' }).first().tap()
    await page.locator('.menu__item').filter({ hasText: 'Индикаторы' }).tap()
    // Пять часов есть только у Claude, но в общем списке режим доступен.
    await page.locator('.dial-settings input[value=fiveHour]').waitFor()
    assert.equal(await page.locator('.dial-settings').count(), 1)
    assert.equal(await page.locator('.dial-settings legend').innerText(), 'Индикаторы в шапке чата')
    assert.equal(await page.locator('.dial-settings input:checked').count(), 1)
  }
  const stored = () => page.evaluate(() => Object.fromEntries(Object.entries(localStorage).filter(([key]) => key.startsWith('remotellm.headerDials'))))

  const modes = [
    ['none', '', ''],
    ['auto', '69+43', '43 76+28'],
    ['context', '43', '43'],
    ['limits', '69', '76+28'],
    ['both', '43 69', '43 76+28'],
    ['fiveHour', '69', '28'],
    ['week', '69', '76'],
    ['compact', '69+43', '76+43'],
    ['splitWeek', '43 69', '43 76'],
    ['compactShort', '69+43', '28+43'],
  ]
  for (const [mode, codex, claude] of modes) {
    await settings()
    assert.equal(await page.locator('.dial-settings input').count(), modes.length)
    await page.locator('.dial-settings input[value=' + mode + ']').tap()
    assert.deepEqual(await stored(), { 'remotellm.headerDials': mode })
    await shows('codex', codex, mode)
    await shows('claude', claude, mode)
    await settings()
    assert.ok(await page.locator('.dial-settings input[value=' + mode + ']').isChecked(), mode)
  }

  // Только пять часов: выбранный вид остаётся, вместо недели стоит доступный период.
  const both = limits.claude
  limits.claude = { fiveHour: both.fiveHour, at: Date.now() }
  for (const [mode, expected] of [['week', '28'], ['splitWeek', '43 28'], ['compact', '28+43'], ['fiveHour', '28']]) {
    await page.evaluate(mode => localStorage.setItem('remotellm.headerDials', mode), mode)
    await shows('claude', expected, mode + ', 5 hours only')
  }
  // Лимитов нет совсем: остаётся контекст.
  limits.claude = null
  for (const mode of ['limits', 'week', 'fiveHour', 'both', 'splitWeek', 'compact', 'compactShort']) {
    await page.evaluate(mode => localStorage.setItem('remotellm.headerDials', mode), mode)
    await shows('claude', '43', mode + ', no limits')
  }
  limits.claude = both

  // Прежние отдельные ключи: побеждает агент по умолчанию, затем общий ключ, затем другой агент.
  for (const [agent, saved, expected] of [
    ['codex', { '.codex': 'week', '.claude': 'both', '': 'limits' }, 'week'],
    ['claude', { '.codex': 'week', '.claude': 'both', '': 'limits' }, 'both'],
    ['codex', { '.claude': 'both', '': 'limits' }, 'limits'],
    ['codex', { '.claude': 'both' }, 'both'],
  ]) {
    fixtures['/api/agent'] = agents[agent]
    await page.evaluate(saved => {
      localStorage.removeItem('remotellm.headerDials')
      for (const [suffix, mode] of Object.entries(saved)) localStorage.setItem('remotellm.headerDials' + suffix, mode)
    }, saved)
    const [, , claude] = modes.find(([mode]) => mode === expected)
    await shows('claude', claude, 'migration ' + JSON.stringify(saved))
    assert.deepEqual(await stored(), { 'remotellm.headerDials': expected })
  }
  assert.deepEqual(errors, [])
  console.log('shared setting', width, 'OK')
  await page.close()
}

;(async () => {
  const b = await chromium.launch({ channel: 'chrome' })
  try {
    for (const width of [390, 1280]) await shared(b, width)
    for (const width of [390, 320, 1280])
      for (const engine of ['claude', 'codex']) await test(b, width, engine)
  } finally { await b.close() }
})().catch(err => { console.error(err); process.exitCode = 1 })
