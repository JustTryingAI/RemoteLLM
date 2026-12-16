// After npm run build in app/, run with Playwright Core and local Chrome.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')

async function run(browser, width) {
  const page = await browser.newPage({
    viewport: { width, height: 844 }, isMobile: width < 768, hasTouch: true, serviceWorkers: 'block',
  })
  page.setDefaultTimeout(4000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const fixtures = {
    '/api/chats': [], '/api/projects': [{ id: 'demo', name: 'Атлас', path: 'demo' }],
    '/api/connect-info': { tailscale: { state: 'missing' } },
    '/api/folders': { roots: [], projects: [] },
    '/api/settings/tools': { codexImagePreviews: true, codexImageScope: 'all' },
  }
  await page.routeWebSocket('**/*', ws => ws.onMessage(() =>
    ws.send(JSON.stringify({ type: 'hello', serverTime: new Date().toISOString() }))))
  await page.route('**/*', route => {
    const name = new URL(route.request().url()).pathname
    if (name.startsWith('/api/')) return route.fulfill({ json: fixtures[name] ?? { id: 'codex', name: 'Codex' } })
    return route.fulfill({ path: path.join(process.env.READER_DIST || path.join(__dirname, '../dist'), name === '/' ? 'index.html' : name.slice(1)) })
  })
  await page.addInitScript(() => localStorage.setItem('remotellm.token', 'test'))
  await page.goto('http://localhost:38941/#/')
  await page.locator('.conn--online').waitFor()
  const sheet = page.locator('.sheet')
  const title = name => page.getByRole('dialog', { name, exact: true }).waitFor()
  const open = name => sheet.getByRole('button', { name: new RegExp('^' + name) }).tap()
  const back = () => sheet.getByRole('button', { name: 'Назад', exact: true }).tap()
  const close = async () => {
    await open('Закрыть')
    await sheet.waitFor({ state: 'hidden' })
    await page.waitForFunction(() => !history.state?.sheet)
  }
  const more = () => page.locator('.home__menu').tap()
  await more()
  await open('Настройки')
  await open('Звуковые оповещения')
  await title('Звуковые оповещения')
  const choices = await sheet.locator('select').evaluateAll(e => e.map(s => s.options.length))
  assert.deepEqual(choices, [14, 14, 14])
  assert.ok(await sheet.evaluate(el => el.scrollWidth <= el.clientWidth))
  await back()
  await title('Настройки')
  await page.keyboard.press('Escape')
  await title('Ещё')
  await open('Папки')
  await back()
  await title('Ещё')
  await open('Подключить телефон')
  await page.goBack()
  await title('Ещё')
  await open('Настройки')
  await open('Звуковые оповещения')
  for (const name of ['Настройки', 'Ещё']) {
    await page.goBack()
    await title(name)
  }
  await page.goBack()
  await sheet.waitFor({ state: 'hidden' })
  assert.ok(page.url().endsWith('#/'))
  await more()
  await open('Настройки')
  await open('Звуковые оповещения')
  await close()
  console.log(width, '14 sounds, arrow, Escape, history, close OK')
  assert.deepEqual(errors, [])
  await page.close()
}
;(async () => {
  const browser = await chromium.launch({ channel: 'chrome' })
  try {
    for (const width of [320, 390, 1024, 1440]) await run(browser, width)
  } finally { await browser.close() }
})()
