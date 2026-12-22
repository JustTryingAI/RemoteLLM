// Run after npm run build with local Chrome and playwright-core.
// Choice of the agent for a new chat: settings per agent, import, readiness, slow and old servers.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')

const all = {
  codex: { id: 'codex', name: 'Codex', product: 'Codex CLI', canFullAuto: true, canFullAccess: true, canImport: true, defaultMode: 'default',
    modes: [{ id: 'default', title: 'Чтение с запросами', hint: '' }] },
  claude: { id: 'claude', name: 'Claude', product: 'Claude Code', canImport: true, defaultMode: 'default' },
}
const models = {
  codex: [{ value: 'gpt', displayName: 'GPT Test', description: '', effortLevels: ['low', 'high'] }],
  claude: [{ value: 'opus', displayName: 'Opus Test', description: '', effortLevels: ['low', 'high'] }],
}

async function open(browser, { width = 390, ready = ['codex', 'claude'], storage = {}, codexImport = true } = {}) {
  const agents = { claude: all.claude, codex: { ...all.codex, canImport: codexImport } }
  const context = await browser.newContext({ locale: 'ru-RU', viewport: { width, height: 900 }, serviceWorkers: 'block' })
  const page = await context.newPage()
  page.setDefaultTimeout(4000)
  const s = { ready, requests: [], hold: undefined, old: false, fail: false, errors: [], sessionsHold: undefined }
  page.on('pageerror', e => s.errors.push(e.message))
  let chat
  await page.routeWebSocket('**/*', ws => ws.onMessage(() => ws.send(JSON.stringify({ type: 'hello', serverTime: new Date().toISOString() }))))
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url()), name = url.pathname
    if (!name.startsWith('/api/')) return route.fulfill({ path: path.join(__dirname, '../dist', name === '/' ? 'index.html' : name.slice(1)) })
    const engine = url.searchParams.get('engineId') ?? 'codex'
    if (req.method() !== 'GET') {
      const body = req.postDataJSON()
      s.requests.push({ name, body })
      if (s.fail) return route.fulfill({ status: 500, json: { error: 'failed' } })
      if (name === '/api/chats' || name.endsWith('/import')) {
        chat = { id: '1', projectId: 'Atlas', agent: agents[body.engineId ?? 'codex'], title: 'Test', status: 'idle',
          permissionMode: 'default', pendingPermissions: [], updatedAt: new Date().toISOString() }
      }
      return route.fulfill({ json: chat })
    }
    if (name === '/api/agents') {
      if (s.old) return route.fulfill({ status: 404, json: { error: 'not found' } })
      await s.hold
      return route.fulfill({ json: s.ready.map(id => agents[id]) })
    }
    if (name === '/api/models') return route.fulfill({ json: url.searchParams.has('chatId') ? models[chat.agent.id] : models[engine] })
    if (name.endsWith('/sessions')) {
      if (engine === 'codex') await s.sessionsHold
      return route.fulfill({ json: [{ sessionId: engine + '-1', title: 'Сессия ' + engine, lastModified: Date.now(), chatId: null }] })
    }
    const data = { '/api/projects': ['Atlas', 'Beta'].map(id => ({ id, name: id, path: id })), '/api/chats': [], '/api/chats/1': chat, '/api/chats/1/entries': [],
      '/api/settings/tools': {}, '/api/agent': agents.codex }
    return route.fulfill({ json: data[name] ?? { limits: null } })
  })
  await page.addInitScript(items => {
    if (localStorage.getItem('remotellm.token')) return
    for (const [k, v] of Object.entries({ token: 'test', ...items })) localStorage.setItem('remotellm.' + k, v)
  }, storage)
  const go = async (hash, reload = true) => {
    await page.goto('http://localhost:38941/' + hash)
    if (reload) await page.reload()
  }
  const option = name => page.getByRole('radio', { name, exact: true })
  return {
    page, s, go, option, submit: page.locator('form [type=submit]'), rows: page.locator('form .select-row'),
    picked: name => page.locator('.agent-choice [aria-checked=true]', { hasText: name }).waitFor(),
    created: () => s.requests.find(r => r.name === '/api/chats')?.body,
    done: async () => { assert.deepEqual(s.errors, []); await context.close() },
  }
}

const scenarios = {
  async 'switching brings the agent own settings and keeps the task'(browser) {
    const t = await open(browser, { storage: { lastModel: 'opus', lastEffort: 'high', lastMode: 'plan', 'lastModel.codex': 'gpt', 'lastEffort.codex': 'low', 'lastMode.codex': 'full-auto' } })
    await t.go('#/new/Atlas')
    await t.picked('Codex')
    await t.page.fill('form textarea', 'Задача')
    assert.match(await t.rows.nth(0).innerText(), /Авто в проекте/)
    assert.match(await t.rows.nth(1).innerText(), /GPT Test/)
    await t.option('Claude').click()
    await t.picked('Claude')
    await t.page.waitForFunction(() => /Opus Test/.test(document.querySelectorAll('form .select-row')[1].innerText))
    assert.doesNotMatch(await t.rows.nth(0).innerText(), /Авто в проекте/)
    assert.doesNotMatch(await t.submit.innerText(), /Авто/)
    assert.equal(await t.page.inputValue('form textarea'), 'Задача')
    await t.rows.nth(1).click()
    await t.page.getByRole('radio', { name: /Opus Test/ }).waitFor()
    assert.equal(await t.page.getByRole('radio', { name: /GPT Test/ }).count(), 0)
    await t.page.keyboard.press('Escape')
    await t.page.locator('.sheet').waitFor({ state: 'hidden' })
    await t.submit.click()
    await t.page.waitForURL(/chat\/1$/)
    assert.equal(t.created().engineId, 'claude')
    assert.equal(t.created().permissionMode, 'plan')
    assert.equal(t.s.requests.find(r => r.name === '/api/chats/1').body.model, 'opus')
    assert.ok(!t.s.requests.some(r => /full-/.test(r.name)), 'the Codex auto mode must not leak into a Claude chat')
    await t.go('#/new/Beta')
    await t.picked('Claude')
    await t.option('Codex').click()
    await t.picked('Codex')
    assert.match(await t.submit.innerText(), /Авто в проекте/)
    await t.page.fill('form textarea', 'Ещё')
    t.s.requests.length = 0
    await t.submit.click()
    await t.page.waitForURL(/chat\/1$/)
    assert.equal(t.created().engineId, undefined, 'the default agent needs no parameter')
    assert.equal(t.s.requests.find(r => /full-/.test(r.name)).body.engineId, 'codex')
    await t.done()
  },
  async 'a failed creation does not change the remembered agent'(browser) {
    const t = await open(browser)
    await t.go('#/new/Atlas')
    await t.option('Claude').click()
    await t.page.fill('form textarea', 'Задача')
    t.s.fail = true
    await t.submit.click()
    await t.page.locator('.form-error').waitFor()
    await t.picked('Claude')
    await t.go('#/new/Atlas')
    await t.picked('Codex')
    await t.done()
  },
  async 'import follows the agent and ignores a late answer'(browser) {
    const t = await open(browser)
    await t.go('#/new/Atlas')
    await t.option('Claude').click()
    await t.page.locator('.link-row').click()
    await t.picked('Claude')
    await t.page.getByRole('radio', { name: /Сессия claude/ }).waitFor()
    let release
    t.s.sessionsHold = new Promise(r => { release = r })
    await t.option('Codex').click()
    await t.option('Claude').click()
    await t.page.getByRole('radio', { name: /Сессия claude/ }).click()
    release()
    await t.page.waitForTimeout(150)
    assert.equal(await t.page.getByRole('radio', { name: /Сессия codex/ }).count(), 0)
    await t.page.locator('.bottom-action .btn').click()
    await t.page.waitForURL(/chat\/1$/)
    assert.deepEqual(t.s.requests.at(-1).body, { sessionId: 'claude-1', engineId: 'claude' })
    await t.done()
  },
  async 'import offers only agents that can give their sessions'(browser) {
    const t = await open(browser, { codexImport: false })
    let release
    t.s.hold = new Promise(r => { release = r })
    await t.go('#/import/Atlas')
    await t.page.getByText('Ищем сессии').waitFor()
    assert.equal(await t.page.getByText('Сессий пока нет').count(), 0)
    release()
    await t.page.getByRole('radio', { name: /Сессия claude/ }).waitFor()
    assert.equal(await t.page.locator('.agent-choice').count(), 0)
    await t.go('#/new/Atlas')
    await t.picked('Codex')
    assert.equal(await t.page.locator('.link-row').count(), 0)
    await t.option('Claude').click()
    await t.page.locator('.link-row').waitFor()
    await t.done()
  },
  async 'one ready agent: no choice, chat is created as before'(browser) {
    const t = await open(browser, { ready: ['codex'], storage: { lastAgent: 'claude' } })
    await t.go('#/new/Atlas')
    await t.page.fill('form textarea', 'Задача')
    await t.submit.click()
    await t.page.waitForURL(/chat\/1$/)
    assert.equal(t.created().engineId, undefined)
    await t.done()
  },
  async 'the task waits while the remembered agent is being checked'(browser) {
    const t = await open(browser, { storage: { lastAgent: 'claude' } })
    let release
    t.s.hold = new Promise(r => { release = r })
    await t.go('#/new/Atlas')
    await t.page.fill('form textarea', 'Задача')
    await t.page.waitForTimeout(100)
    assert.equal(await t.submit.isDisabled(), true)
    assert.equal(await t.page.locator('.agent-choice').count(), 0)
    release()
    await t.picked('Claude')
    await t.submit.click()
    await t.page.waitForURL(/chat\/1$/)
    assert.equal(t.created().engineId, 'claude')
    await t.done()
  },
  async 'an older server has no choice and still creates chats'(browser) {
    const t = await open(browser, { storage: { lastAgent: 'claude' } })
    t.s.old = true
    await t.go('#/new/Atlas')
    await t.page.fill('form textarea', 'Задача')
    await t.submit.click()
    await t.page.waitForURL(/chat\/1$/)
    assert.equal(t.created().engineId, undefined)
    assert.equal(await t.page.locator('.agent-choice').count(), 0)
    await t.done()
  },
  async 'a dropped agents request is asked again'(browser) {
    const t = await open(browser, { storage: { lastAgent: 'claude' } })
    let asked = 0
    await t.page.route('**/api/agents', route => ++asked === 1 ? route.abort() : route.fallback())
    await t.go('#/new/Atlas', false)
    await t.page.fill('form textarea', 'Задача')
    await t.submit.click({ timeout: 10000 })
    await t.page.waitForURL(/chat\/1$/)
    assert.equal(t.created().engineId, 'claude')
    assert.ok(asked >= 2)
    await t.done()
  },
  async 'equal cards without overflow at 320, 390 and 1280 px'(browser) {
    for (const width of [320, 390, 1280]) {
      const t = await open(browser, { width })
      for (const hash of ['#/new/Atlas', '#/import/Atlas']) {
        await t.go(hash)
        await t.picked('Codex')
        const box = await t.page.evaluate(() => ({ wide: document.documentElement.scrollWidth > innerWidth,
          cards: [...document.querySelectorAll('.agent-choice .choice')].map(e => e.getBoundingClientRect()).map(b => [b.top, b.width, b.height]) }))
        assert.equal(box.wide, false, width + hash)
        assert.deepEqual(box.cards[0], box.cards[1], width + hash)
        assert.ok(box.cards[0][2] >= 44, 'touch target')
      }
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
