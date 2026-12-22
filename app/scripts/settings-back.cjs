// After npm run build in app/, run with Playwright Core and local Chrome.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')

async function run(browser, width) {
  const page = await browser.newPage({ locale: 'ru-RU',
    viewport: { width, height: 844 }, isMobile: width < 768, hasTouch: true, serviceWorkers: 'block',
  })
  page.setDefaultTimeout(4000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const fixtures = {
    '/api/devices': { owner: { current: true }, devices: [] },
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
  const dark = width === 320 || width === 1024
  await page.addInitScript(dark => {
    localStorage.setItem('remotellm.token', 'test')
    localStorage.setItem('remotellm.theme', dark ? 'dark' : 'light')
  }, dark)
  await page.goto('http://localhost:38941/#/')
  await page.locator('.conn--online').waitFor()
  const sheet = page.locator('.sheet')
  // Поля выбора открывают панель (Picker.tsx): шеврон справа, текст значения его не перекрывает.
  async function checkFields() {
    const fields = sheet.locator('.picker-field')
    assert.ok(await fields.count())
    for (const field of await fields.all()) {
      const box = await field.evaluate(el => {
        const icon = el.querySelector('.icon'), value = el.querySelector('.picker-field__value')
        const a = el.getBoundingClientRect(), b = icon.getBoundingClientRect(), v = value.getBoundingClientRect()
        return { gap:a.right-b.right, center:a.top+a.height/2-b.top-b.height/2, size:b.width,
          room:b.left-v.right, color:getComputedStyle(icon).color, hit:getComputedStyle(icon).pointerEvents,
          disabled:el.disabled }
      })
      assert.equal(box.gap,12)
      assert.equal(box.center,0)
      assert.equal(box.size,18)
      if (!box.disabled) assert.equal(box.color, dark ? 'rgb(130, 165, 205)' : 'rgb(91, 127, 166)')
      assert.equal(box.hit,'none')
      assert.ok(box.room >= 0, JSON.stringify(box))
    }
  }
  const title = name => page.getByRole('dialog', { name, exact: true }).waitFor()
  const open = name => sheet.getByRole('button', { name: new RegExp('^' + name) }).tap()
  const back = () => sheet.getByRole('button', { name: 'Назад', exact: true }).tap()
  const close = async () => {
    await open('Закрыть')
    await sheet.waitFor({ state: 'hidden' })
    await page.waitForFunction(() => !history.state?.sheet)
  }
  const more = () => page.locator(width >= 1200 ? '.rail-tools [title="Ещё"]' : '.home__menu').tap()
  await more()
  await open('Настройки')
  const soundState = sheet.locator('.menu__item').filter({ hasText: 'Звуковые оповещения' }).locator('.menu__value')
  assert.equal(await soundState.innerText(), 'Выкл')
  const summary = sheet.locator('.indicator-summary .chat-title__line')
  assert.equal(await summary.innerText(), 'Вкл • Авто')
  await open('Индикаторы')
  await title('Индикаторы')
  const toggle = sheet.getByRole('switch', { name: 'Индикаторы состояния проектов' })
  assert.equal(await sheet.locator('.dial-settings').count(), 1)
  await sheet.locator('input[value=none]').tap()
  assert.equal(await page.evaluate(() => localStorage.getItem('remotellm.headerDials')), 'none')
  assert.equal(await toggle.getAttribute('aria-checked'), 'true')
  await toggle.tap()
  await page.keyboard.press('Escape')
  await title('Настройки')
  assert.equal(await summary.innerText(), 'Выкл • Скрыть')
  await open('Индикаторы')
  await back()
  await title('Настройки')
  await open('Звуковые оповещения')
  await title('Звуковые оповещения')
  await sheet.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished.catch(() => {}))))
  await checkFields()
  assert.ok(await sheet.evaluate(el => el.scrollWidth <= el.clientWidth))
  // Панель выбора звука — ещё один уровень: 14 вариантов, поиск, выбор возвращает назад.
  const sounds = sheet.getByRole('switch', { name: 'Звуковые оповещения' })
  if ((await sounds.getAttribute('aria-checked')) !== 'true') await sounds.tap()
  await sheet.getByRole('button', { name: /^Ответ завершён: / }).tap()
  await title('Ответ завершён')
  assert.equal(await sheet.getByRole('radio').count(), 14)
  await sheet.getByRole('searchbox', { name: 'Найти звук' }).fill('фан')
  assert.equal(await sheet.getByRole('radio').count(), 6)
  await sheet.getByRole('radio', { name: 'Фанфары Сияние' }).tap()
  await title('Звуковые оповещения')
  await sheet.getByRole('button', { name: 'Ответ завершён: Фанфары Сияние. Изменить' }).waitFor()
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('remotellm.sounds.v1')).complete.sound), 'radiance')
  await sheet.getByRole('button', { name: /^Ошибка: / }).tap()
  await title('Ошибка')
  await page.keyboard.press('Escape')
  await title('Звуковые оповещения')
  await sheet.getByRole('button', { name: /^Ошибка: / }).tap()
  await title('Ошибка')
  await page.goBack()
  await title('Звуковые оповещения')
  await back()
  await title('Настройки')
  assert.equal(await soundState.innerText(), 'Вкл')
  await sheet.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished.catch(() => {}))))
  await checkFields()
  await page.keyboard.press('Escape')
  await title('Ещё')
  await open('Папки')
  await back()
  await title('Ещё')
  await open('Устройства')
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
  console.log(width, '14 sounds, chevrons, arrow, Escape, history, close OK')
  assert.deepEqual(errors, [])
  await page.close()
}
;(async () => {
  const browser = await chromium.launch({ channel: 'chrome' })
  try {
    for (const width of [320, 390, 1024, 1440]) await run(browser, width)
  } finally { await browser.close() }
})()
