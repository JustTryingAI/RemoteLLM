// Run after npm run build with local Chrome and playwright-core. The "Agents" window: versions, sign-in, commands.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')

const codex = { id: 'codex', name: 'Codex', product: 'Codex CLI', isDefault: true, state: 'ready', account: 'ChatGPT Pro', version: '0.178.0', latest: '0.179.0', outdated: true,
  updateCommand: 'npm i -g @openai/codex@latest', loginCommand: 'codex login' }
const claude = { id: 'claude', name: 'Claude', product: 'Claude Code', isDefault: false, state: 'ready', account: 'Claude Team', version: '2.1.355', latest: '2.1.355', outdated: false, loginCommand: 'claude auth login' }

async function open(browser, reply, { width = 390, theme = 'light' } = {}) {
  const context = await browser.newContext({ locale: 'ru-RU', viewport: { width, height: 844 }, serviceWorkers: 'block', permissions: ['clipboard-read', 'clipboard-write'] })
  const page = await context.newPage(), errors = [], s = { reply, hold: undefined, calls: 0 }
  page.setDefaultTimeout(4000); page.on('pageerror', e => errors.push(e.message))
  await page.routeWebSocket('**/*', ws => ws.onMessage(() => ws.send(JSON.stringify({ type: 'hello', serverTime: new Date().toISOString() }))))
  await page.route('**/*', async route => {
    const name = new URL(route.request().url()).pathname
    if (!name.startsWith('/api/')) return route.fulfill({ path: path.join(__dirname, '../dist', name === '/' ? 'index.html' : name.slice(1)) })
    if (name === '/api/agents/status') { s.calls++; await s.hold; return route.fulfill(Array.isArray(s.reply) ? { json: s.reply } : { status: s.reply, json: { error: 'нет' } }) }
    return route.fulfill({ json: { '/api/projects': [{ id: 'a', name: 'Atlas', path: 'a' }], '/api/chats': [], '/api/settings/tools': {} }[name] ?? { id: 'codex', name: 'Codex', product: 'Codex CLI' } })
  })
  await page.addInitScript(t => { localStorage.setItem('remotellm.token', 'test'); localStorage.setItem('remotellm.theme', t) }, theme)
  await page.goto('http://localhost:38941/#/')
  const show = async () => {
    await page.locator('[aria-label="Ещё"]:visible,[title="Ещё"]:visible').first().click()
    await page.locator('.menu__item').filter({ hasText: 'Агенты' }).click()
  }
  const card = name => page.getByRole('region', { name, exact: true })
  return { page, s, show, card, text: async name => (await card(name).innerText()).replace(/\s+/g, ' '), done: async () => { assert.deepEqual(errors, []); await context.close() } }
}

const scenarios = {
  async 'both agents: versions, plan and the update command'(browser) {
    const t = await open(browser, [codex, claude])
    await t.show(); await t.card('Codex').waitFor()
    assert.match(await t.text('Codex'), /по умолчанию Вход ChatGPT Pro Версия 0\.178\.0 Обновление 0\.179\.0 Обновить на компьютере: npm i -g @openai\/codex@latest Копировать/)
    assert.match(await t.text('Claude'), /^Claude Вход Claude Team Версия 2\.1\.355 Обновление последняя$/)
    await t.card('Codex').getByRole('button').click()
    await t.card('Codex').getByRole('button', { name: 'Скопировано' }).waitFor()
    assert.equal(await t.page.evaluate(() => navigator.clipboard.readText()), codex.updateCommand)
    await t.page.locator('.sheet__back').click()
    await t.page.locator('.menu__item').filter({ hasText: 'Устройства' }).waitFor()
    await t.done()
  },
  async 'signed out, missing, bundled update and unknown latest version'(browser) {
    const t = await open(browser, [{ ...codex, state: 'unavailable', account: undefined, version: undefined, latest: undefined, outdated: undefined },
      { ...claude, state: 'signedOut', account: undefined, latest: undefined, outdated: undefined }])
    await t.show(); await t.card('Codex').waitFor()
    assert.match(await t.text('Codex'), /Вход не установлен или не отвечает$/)
    assert.match(await t.text('Claude'), /Вход не выполнен .*Обновление не удалось проверить Чтобы работать с Claude, войдите на компьютере: claude auth login/)
    t.s.reply = [codex, { ...claude, latest: '2.1.400', outdated: true }]
    await t.page.getByRole('button', { name: 'Проверить снова' }).click()
    await t.card('Claude').getByText('Обновляется вместе с RemoteLLM.').waitFor()
    assert.equal(await t.card('Claude').getByRole('button').count(), 0)
    assert.equal(t.s.calls, 2)
    await t.done()
  },
  async 'slow check, an older server and recovery'(browser) {
    const t = await open(browser, [codex, claude])
    let release; t.s.hold = new Promise(r => { release = r })
    await t.show(); await t.page.locator('.agents .skeleton').first().waitFor()
    assert.equal(await t.page.locator('.agents > .btn').isDisabled(), true)
    release(); await t.card('Claude').waitFor()
    await t.done()
    const old = await open(browser, 404)
    await old.show(); await old.page.getByText('Сервер устарел').waitFor()
    old.s.reply = [codex]; await old.page.getByRole('button', { name: 'Проверить снова' }).click(); await old.card('Codex').waitFor()
    assert.equal(await old.page.locator('.agents .form-error').count(), 0)
    await old.done()
  },
  async 'no overflow at 320, 390 and 1280 px in both themes'(browser) {
    for (const [width, theme] of [[320, 'dark'], [390, 'light'], [1280, 'dark']]) {
      const t = await open(browser, [{ ...codex, account: 'ChatGPT Enterprise Business Workspace' }, { ...claude, state: 'signedOut' }], { width, theme })
      await t.show(); await t.card('Codex').waitFor(); await t.page.waitForTimeout(350)
      assert.deepEqual(await t.page.evaluate(() => [...document.querySelectorAll('.sheet__body, .agent, .agent__command')].filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.className)), [], String(width))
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
