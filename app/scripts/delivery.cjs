// Доставка при потере связи. Run from app/ after npm run build with playwright-core and local Chrome. DIST=<folder> checks another build, SHOTS=<folder> saves screenshots.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const now = () => new Date().toISOString(), agent = { id: 'claude', name: 'Claude', product: 'Claude Code' }
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')

/** Компьютер на тестовых данных: как настоящий сервер, повтор с тем же sendId второй записи не делает. */
function computer() {
  const chat = { id: 'c1', projectId: 'demo', title: 'Возврат денег', sessionId: 's', started: true, permissionMode: 'default', archived: false, status: 'idle', unread: false, createdAt: now(), updatedAt: now(), lastSeq: 2, live: false, pendingPermissions: [], agent }
  const second = { ...chat, id: 'c2', title: 'Другой чат' }
  const pc = { chat, active: 0, most: 0, delay: 60, online: true, lose: false, refuse: '', posts: [], sockets: new Set(), entries: [{ kind: 'user', text: 'Подготовь стенд' }, { kind: 'assistant', text: 'Стенд готов.' }].map((e, i) => ({ seq: i + 1, at: now(), ...e })) }
  pc.mine = () => pc.entries.filter(e => e.kind === 'user').slice(1).map(e => e.text)
  pc.accept = b => {
    if (b.sendId && pc.entries.some(e => e.sendId === b.sendId)) return
    const entry = { seq: pc.entries.length + 1, at: now(), kind: 'user', text: b.text, sendId: b.sendId, ...(b.waitedMs >= 60000 ? { sentAt: new Date(Date.now() - b.waitedMs).toISOString() } : {}), ...(b.images ? { images: ['pic'] } : {}) }
    pc.entries.push(entry)
    if (!pc.lose) for (const ws of pc.sockets) ws.send(JSON.stringify({ type: 'entry', chatId: 'c1', entry }))
  }
  pc.attach = async context => {
    await context.routeWebSocket('**/*', ws => { if (!pc.online) return ws.close(); pc.sockets.add(ws); ws.onMessage(() => ws.send(JSON.stringify({ type: 'hello', serverTime: now() }))) })
    await context.route('**/*', async route => {
      const url = new URL(route.request().url()), name = url.pathname
      if (!name.startsWith('/api/')) return route.fulfill({ path: path.join(process.env.DIST || path.join(__dirname, '../dist'), name === '/' ? 'index.html' : name.slice(1)) })
      if (!pc.online) return route.abort()
      if (name.endsWith('/messages')) {
        const body = route.request().postDataJSON(); pc.posts.push(body)
        pc.most = Math.max(pc.most, ++pc.active)
        await new Promise(r => setTimeout(r, pc.delay))
        pc.active--
        if (body.steerTarget) return route.fulfill({ status: 409, json: { error: 'Ход уже сменился' } })
        if (pc.busy) return route.fulfill({ status: 503, json: { error: pc.busy } })
        if (pc.broken) return route.fulfill({ status: 500, json: { error: pc.broken } })
        if (pc.refuse) return route.fulfill({ status: 409, json: { error: pc.refuse } })
        pc.accept(body)
        return pc.lose ? route.abort() : route.fulfill({ status: 202, json: { ok: true } })
      }
      if (name.startsWith('/api/media/')) return route.fulfill({ contentType: 'image/png', body: PIXEL })
      return route.fulfill({ json: { '/api/projects': [{ id: 'demo', name: 'Магазин', path: 'demo' }], '/api/chats': [chat, second], '/api/chats/c1': chat, '/api/chats/c2': second, '/api/chats/c2/entries': [], '/api/chats/c1/entries': pc.entries.filter(e => e.seq > Number(url.searchParams.get('after') || 0)), '/api/chats/c1/limits': { limits: null }, '/api/agents': [agent], '/api/models': [], '/api/settings/tools': { codexImagePreviews: true } }[name] ?? agent })
    })
    await context.addInitScript(() => localStorage.setItem('remotellm.token', 'test'))
  }
  pc.drop = () => { pc.online = false; for (const ws of pc.sockets) ws.close(); pc.sockets.clear() }
  return pc
}

async function run(browser, width, theme) {
  const pc = computer(), context = await browser.newContext({ locale: 'ru-RU', viewport: { width, height: 640 }, serviceWorkers: 'block', colorScheme: theme, deviceScaleFactor: 2 }), errors = []
  await pc.attach(context)
  await context.addInitScript(t => localStorage.setItem('remotellm.theme', t), theme)
  const open = async hash => { const page = await context.newPage(); page.setDefaultTimeout(9000); page.on('pageerror', e => errors.push(e.message)); await page.goto('http://localhost:38941/' + hash); return page }
  let page = await open('#/chat/c1')
  const input = () => page.locator('.composer__input'), bubbles = () => page.locator('.bubble--me').allTextContents(), send = async text => { await input().fill(text); await page.locator('.composer__send').click() }
  const back = async () => { pc.online = true; await page.evaluate(() => window.dispatchEvent(new Event('online'))) }
  // Дошло до компьютера и на экране обычное.
  const settled = async text => {
    for (let i = 0; i < 90 && pc.mine().at(-1) !== text; i++) await page.waitForTimeout(100)
    assert.equal(pc.mine().at(-1), text)
    await page.waitForFunction(() => !document.querySelector('.bubble--waiting') && !document.querySelector('.banner'))
  }
  const shot = async name => { if (process.env.SHOTS) { fs.mkdirSync(process.env.SHOTS, { recursive: true }); const cdp = await context.newCDPSession(page); fs.writeFileSync(path.join(process.env.SHOTS, `${name}-${width}-${theme}.webp`), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'webp', quality: 90 })).data, 'base64')) } }
  await page.locator('.bubble--claude').waitFor()

  // Компьютер принял сообщение, ответ потерялся вместе со связью.
  pc.lose = true
  await send('Проверь оплату')
  pc.drop()
  await page.locator('.feed__delivery', { hasText: 'Ждёт связи' }).waitFor()
  assert.deepEqual(await bubbles(), ['Подготовь стенд', 'Проверь оплату'], 'лента на месте, сообщение в ней')
  assert.equal(await input().inputValue(), '')
  // Без связи пишем дальше, вместе с картинкой.
  await page.locator('.composer input[type=file]').setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: PIXEL })
  await page.locator('.composer .attach, .composer img').first().waitFor()
  await send('Вот снимок')
  await send('И напиши отчёт')
  assert.equal(await page.locator('.bubble--waiting').count(), 3)
  // Первое компьютер мог принять: вернуть его в поле — значит отправить дважды.
  assert.equal(await page.locator('.feed__delivery', { hasText: 'Возможно, уже доставлено' }).count(), 1)
  assert.equal(await page.getByRole('button', { name: 'Вернуть в поле' }).count(), 2)
  await shot('waiting')
  pc.lose = false
  await back()
  await settled('И напиши отчёт')
  assert.deepEqual(pc.mine(), ['Проверь оплату', 'Вот снимок', 'И напиши отчёт'], 'каждое один раз и по порядку')
  assert.deepEqual(await bubbles(), ['Подготовь стенд', 'Проверь оплату', 'Вот снимок', 'И напиши отчёт'])
  assert.equal(new Set(pc.posts.filter(p => p.text === 'Проверь оплату').map(p => p.sendId)).size, 1, 'повтор с тем же номером')
  assert.equal(pc.posts.find(p => p.text === 'Вот снимок').images.length, 1)
  // Три подряд, пока первая ещё в пути.
  pc.delay = 700
  for (const text of ['раз', 'два', 'три']) await send(text)
  await settled('три')
  pc.delay = 60
  assert.deepEqual(pc.mine().slice(-3), ['раз', 'два', 'три'])
  assert.equal(pc.most, 1, 'в чате по одной отправке, иначе порядок не удержать')

  // Передумал, пока связи нет: сообщение возвращается в поле и само уже не уйдёт.
  pc.drop()
  await send('Не надо')
  await page.locator('.bubble--waiting', { hasText: 'Не надо' }).waitFor()
  await page.getByRole('button', { name: 'Вернуть в поле' }).click()
  await page.waitForFunction(() => document.querySelector('.composer__input').value === 'Не надо')
  assert.equal(await page.locator('.bubble--waiting').count(), 0)
  await input().fill('')
  await back()
  await page.waitForFunction(() => !document.querySelector('.banner'))
  await page.waitForTimeout(500)
  assert.ok(!pc.posts.some(p => p.text === 'Не надо'))

  // Страницу закрыли, пока сообщение ждало. Доставит следующая, даже если чат в ней не открыт.
  pc.drop()
  await send('После закрытия')
  await page.locator('.bubble--waiting').waitFor()
  await page.close()
  pc.online = true
  page = await open('#/')
  await page.waitForFunction(() => document.querySelector('.chat-row'))
  for (let i = 0; i < 40 && pc.mine().at(-1) !== 'После закрытия'; i++) await page.waitForTimeout(100)
  assert.equal(pc.mine().at(-1), 'После закрытия')
  await page.waitForTimeout(300)
  await page.close()
  page = await open('#/chat/c1')
  await page.locator('.bubble--me').nth(7).waitFor()
  await page.waitForTimeout(500)
  assert.equal(pc.posts.filter(p => p.text === 'После закрытия').length, 1, 'после доставки в исходных не остаётся')

  // Историю другого чата загрузить не успели: сообщение всё равно видно.
  pc.drop()
  await page.evaluate(() => { location.hash = '#/chat/c2' })
  await page.locator('.chat-head', { hasText: 'Другой чат' }).waitFor()
  await send('В незагруженный чат')
  await page.locator('.bubble--waiting', { hasText: 'В незагруженный чат' }).waitFor()
  await back()
  await settled('В незагруженный чат')
  await page.evaluate(() => { location.hash = '#/chat/c1' })
  await page.locator('.chat-head', { hasText: 'Возврат денег' }).waitFor()

  // Ход, который уточняли, закончился, пока сообщение шло: оно уходит обычным.
  Object.assign(pc.chat, { status: 'working', canSteer: true, messageMode: 'steer', steerTarget: 'turn' })
  for (const ws of pc.sockets) ws.send(JSON.stringify({ type: 'chat', chat: pc.chat }))
  await page.locator('.composer__input[placeholder*="Скорректировать"]').waitFor()
  await send('Уточнение')
  await settled('Уточнение')
  assert.deepEqual(pc.posts.slice(-2).map(p => p.steerTarget), ['turn', undefined])
  Object.assign(pc.chat, { status: 'idle', canSteer: false, steerTarget: undefined })
  for (const ws of pc.sockets) ws.send(JSON.stringify({ type: 'chat', chat: pc.chat }))
  await page.locator('.composer__input[placeholder*="Следующая"]').waitFor()

  // Компьютер отказал: причина, повтор или обратно в поле.
  pc.refuse = 'Чат в архиве'
  await send('Удали старое')
  await page.locator('.feed__delivery--failed', { hasText: 'Не отправлено: Чат в архиве' }).waitFor()
  await shot('refused')
  await input().fill('набрано позже')
  await page.getByRole('button', { name: 'Вернуть в поле' }).click()
  await page.waitForFunction(() => document.querySelector('.composer__input').value.includes('\n'))
  assert.equal(await input().inputValue(), 'набрано позже\nУдали старое')
  assert.equal(await page.locator('.bubble--waiting').count(), 0)
  // В поле уже есть картинки, и возвращённые не помещаются: ничего не пропадает.
  await page.locator('.composer input[type=file]').setInputFiles([1, 2, 3, 4].map(n => ({ name: n + '.png', mimeType: 'image/png', buffer: PIXEL })))
  await page.waitForFunction(() => document.querySelectorAll('.composer .attachment__remove').length === 4)
  await page.locator('.composer__send').click()
  await page.getByRole('button', { name: 'Вернуть в поле' }).waitFor()
  await page.locator('.composer input[type=file]').setInputFiles([1, 2, 3].map(n => ({ name: n + '.png', mimeType: 'image/png', buffer: PIXEL })))
  await page.waitForFunction(() => document.querySelectorAll('.composer .attachment__remove').length === 3)
  await page.getByRole('button', { name: 'Вернуть в поле' }).click()
  await page.locator('.composer__error').waitFor()
  assert.deepEqual([await page.locator('.composer .attachment__remove').count(), await page.locator('.bubble--waiting').count()], [3, 1])
  for (let n = 3; n--;) await page.locator('.composer .attachment__remove').first().click()
  pc.refuse = ''
  await page.getByRole('button', { name: 'Повторить' }).click()
  await settled('набрано позже\nУдали старое')

  // Временный отказ: причина видна, повтор идёт сам.
  pc.busy = 'Предыдущая сессия ещё закрывается'
  await send('Подожди')
  await page.locator('.feed__delivery', { hasText: 'Ждёт отправки: Предыдущая сессия ещё закрывается' }).waitFor()
  pc.busy = ''
  await settled('Подожди')

  // Опоздало больше чем на минуту: рядом время, когда написано, выше — когда дошло.
  const written = new Date(Date.now() - 18 * 60000), hm = d => d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
  pc.accept({ text: 'Опоздавшее', sendId: 'late', waitedMs: 18 * 60000 })
  const line = page.locator('.message-line--me', { hasText: 'Опоздавшее' })
  await line.waitFor()
  assert.equal(await line.locator('time').textContent(), hm(written))
  assert.match(await page.locator('.feed__delivery').last().textContent(), /^(Доставлено|Написано вчера, доставлено) в \d\d:\d\d$/)
  await shot('late')
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))

  // Выход стирает недоставленное с устройства.
  pc.busy = 'Позже'
  await send('Личное')
  await page.locator('.bubble--waiting').waitFor()
  await page.evaluate(() => { location.hash = '#/' })
  await page.locator(width >= 1200 ? '.rail-tools [title="Ещё"]' : '.home__menu').click()
  page.once('dialog', d => d.accept())
  await page.getByRole('button', { name: /Сменить токен/ }).click()
  await page.locator('#token').waitFor()
  await page.waitForTimeout(500)
  assert.equal(await page.evaluate(() => new Promise(resolve => { const open = indexedDB.open('remotellm.outbox'); open.onsuccess = () => { const all = open.result.transaction('messages').objectStore('messages').getAll(); all.onsuccess = () => resolve(all.result.length) } })), 0)

  assert.deepEqual(errors, [])
  await context.close()
}

/** Большая картинка по медленной сети: передачу не обрываем и не начинаем с нуля. */
async function slow(browser) {
  const pc = computer(), context = await browser.newContext({ locale: 'ru-RU', viewport: { width: 390, height: 640 }, serviceWorkers: 'block' })
  await pc.attach(context)
  const page = await context.newPage()
  await page.clock.install()
  await page.goto('http://localhost:38941/#/chat/c1')
  await page.locator('.bubble--claude').waitFor()
  const noise = await page.evaluate(() => { const c = document.createElement('canvas'); c.width = c.height = 700; const g = c.getContext('2d'), d = g.createImageData(700, 700); for (let i = 0; i < d.data.length; i += 65536) crypto.getRandomValues(d.data.subarray(i, i + 65536)); for (let i = 3; i < d.data.length; i += 4) d.data[i] = 255; g.putImageData(d, 0, 0); return c.toDataURL('image/png').split(',')[1] })
  let started = 0, release
  const held = new Promise(resolve => { release = resolve })
  await page.route('**/messages', async route => { started++; await held; pc.accept(route.request().postDataJSON()); await route.fulfill({ status: 202, json: { ok: true } }).catch(() => {}) })
  await page.locator('.composer input[type=file]').setInputFiles({ name: 'big.png', mimeType: 'image/png', buffer: Buffer.from(noise, 'base64') })
  await page.locator('.composer .attachment__remove').waitFor()
  await page.locator('.composer__input').fill('Большая')
  await page.locator('.composer__send').click()
  for (let i = 0; i < 50 && !started; i++) await page.waitForTimeout(100)
  await page.clock.fastForward(150000)
  await page.waitForTimeout(300)
  await page.clock.fastForward(10000)
  await page.waitForTimeout(300)
  assert.equal(started, 1, 'передача не началась заново')
  release()
  for (let i = 0; i < 50 && pc.mine().at(-1) !== 'Большая'; i++) await page.waitForTimeout(100)
  assert.equal(pc.mine().at(-1), 'Большая')
  await context.close()
}

/** Компьютер раз за разом отвечает ошибкой: повторы редеют и заканчиваются, дальше решает человек. */
async function broken(browser) {
  const pc = computer(), context = await browser.newContext({ locale: 'ru-RU', viewport: { width: 390, height: 640 }, serviceWorkers: 'block' })
  await pc.attach(context)
  const page = await context.newPage()
  page.setDefaultTimeout(9000)
  await page.clock.install()
  await page.goto('http://localhost:38941/#/chat/c1')
  await page.locator('.bubble--claude').waitFor()
  const tries = async n => { for (let i = 0; i < 50 && pc.posts.length < n; i++) await page.waitForTimeout(100); await page.waitForTimeout(200); assert.equal(pc.posts.length, n) }
  pc.broken = 'Агент не запускается'
  await page.locator('.composer__input').fill('Собери отчёт')
  await page.locator('.composer__send').click()
  await tries(1)
  await page.locator('.feed__delivery', { hasText: 'Ждёт отправки: Агент не запускается' }).waitFor()
  assert.equal(await page.getByRole('button', { name: 'Вернуть в поле' }).count(), 1, 'отказ известен, можно забрать')
  for (const [n, wait] of [[2, 5], [3, 10], [4, 20], [5, 40]]) {
    await page.clock.runFor(wait * 1000 - 2500)
    await tries(n - 1)
    await page.clock.runFor(2500)
    await tries(n)
  }
  await page.locator('.feed__delivery--failed', { hasText: 'Не отправлено: Агент не запускается' }).waitFor()
  await page.clock.runFor(180000)
  await tries(5)
  pc.broken = ''
  await page.getByRole('button', { name: 'Повторить' }).click()
  await tries(6)
  assert.deepEqual(pc.mine(), ['Собери отчёт'])
  assert.equal(new Set(pc.posts.map(p => p.sendId)).size, 1)
  await context.close()
}

;(async () => {
  const browser = await chromium.launch({ channel: 'chrome' })
  try {
    await Promise.all([[320, 'dark'], [390, 'light'], [1440, 'light']].map(([w, theme]) => run(browser, w, theme).catch(e => { throw Object.assign(e, { message: `${w} ${theme}: ${e.message}` }) })))
    await Promise.all([slow(browser), broken(browser)])
    console.log('delivery: OK')
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
