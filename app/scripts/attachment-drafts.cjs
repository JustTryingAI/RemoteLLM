// Run after npm run build with playwright-core and Chrome. No external server or account.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')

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
  const field = page.locator('.composer textarea')
  const remove = page.locator('.attachment__remove')
  async function switchTo(id) {
    await page.evaluate(id => { location.hash = '#/chat/' + id }, id)
    await page.locator('.chat-head').getByText(chats[id].title, { exact: true }).first().waitFor()
  }
  async function attach(fileName) {
    const data = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 96
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = '#52769d'
      ctx.fillRect(0, 0, 96, 96)
      ctx.fillStyle = 'white'
      ctx.font = 'bold 42px sans-serif'
      ctx.fillText('A', 32, 63)
      return canvas.toDataURL('image/webp', 0.9).split(',')[1]
    })
    await page.locator('.composer input[type=file]').setInputFiles({
      name: fileName, mimeType: 'image/webp', buffer: Buffer.from(data, 'base64'),
    })
    await page.getByLabel('Убрать ' + fileName).waitFor()
  }
  const sent = []
  await page.route('**/api/chats/*/messages', route => {
    sent.push(route.request().postDataJSON())
    return route.fulfill({ status: sent.length === 1 ? 500 : 200, json: { error: 'Ошибка сети' } })
  })
  await field.fill('Проверь этот вариант')
  await attach('atlas.webp')
  await switchTo(1)
  assert.equal(await remove.count(), 0)
  await attach('other.webp')
  await remove.click()
  await switchTo(0)
  assert.equal(await field.inputValue(), 'Проверь этот вариант')
  assert.equal(await remove.getAttribute('aria-label'), 'Убрать atlas.webp')
  await page.locator('.composer__send').click()
  // Компьютер не смог принять: сообщение с картинкой ждёт в ленте, поле свободно, повтор идёт сам.
  await page.locator('.feed__delivery', { hasText: 'Ждёт отправки: Ошибка сети' }).waitFor()
  assert.deepEqual([await field.inputValue(), await remove.count(), await page.locator('.feed .thumb img').count()], ['', 0, 1])
  await switchTo(1)
  await switchTo(0)
  await page.waitForFunction(() => !document.querySelector('.bubble--waiting'), undefined, { timeout: 9000 })
  assert.equal(sent.length, 2)
  assert.equal(sent[0].sendId, sent[1].sendId)
  assert.deepEqual(sent[0].images, sent[1].images)
  assert.equal(sent[1].images.length, 1)
  await switchTo(1)
  await switchTo(0)
  assert.equal(await remove.count(), 0)
  await attach('exit.webp')
  const url = await page.locator('.composer img').first().getAttribute('src')
  await page.evaluate(() => { location.hash = '#/' })
  await page.locator(width >= 1200 ? '.rail-tools [title="Ещё"]' : '.home__menu').click()
  page.once('dialog', d => d.accept())
  await page.getByRole('button', {name: /Сменить токен/}).click()
  await page.locator('#token').waitFor()
  assert.equal(await page.evaluate(async url => {
    try { await fetch(url); return true } catch { return false }
  }, url), false)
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
