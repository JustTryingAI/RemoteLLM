// After npm run build in app/, run with Playwright Core and local Chrome. SHOTS=<folder> saves screenshots.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const at = '2026-12-25T09:20:00.000Z'
const claude = { id: 'claude', name: 'Claude', product: 'Claude Code' }, codex = { id: 'codex', name: 'Codex', product: 'Codex CLI' }
const chat = (id, title, agent, status = 'idle') => ({ id, projectId: 'demo', title, sessionId: 's', started: true, permissionMode: 'default', archived: false, status, unread: false,
  createdAt: at, updatedAt: at, lastSeq: 9, live: false, pendingPermissions: [], agent })
const feed = list => list.map((e, i) => ({ seq: i + 1, at, ...e }))
const to = (extra) => ({ chatId: 'c2', title: 'Старое название', agent: 'Codex', ...extra })
const from = { chatId: 'c1', title: 'Проверка оплаты', agent: 'Claude', project: 'Банк' }
const done = { kind: 'result', ok: true, subtype: 'success', durationMs: 1, numTurns: 1 }
const LONG = 'Проверь функцию:\n\n```js\nexport function refund(order) { if (order.cancelled) return order.total; return 0 }\n```\n\nЧто она вернёт для отменённого заказа?'
const entries = {
  c1: feed([
    { kind: 'user', text: 'Проверь возврат денег' },
    { kind: 'tool_use', toolUseId: 'l', name: 'mcp__remotellm__list_chats', summary: 'Чаты' },
    { kind: 'tool_result', toolUseId: 'l', isError: false, preview: '[]' },
    { kind: 'tool_use', toolUseId: 'e', name: 'mcp__remotellm__send_message', summary: 'Неверный адрес' },
    { kind: 'tool_result', toolUseId: 'e', isError: true, preview: 'There is no such chat' },
    { kind: 'tool_use', toolUseId: 't', name: 'mcp__remotellm__send_message', summary: 'Сборка' },
    { kind: 'assistant', text: LONG, peer: to() },
    { kind: 'tool_result', toolUseId: 't', isError: false, preview: 'Delivered' },
    done,
    { kind: 'user', text: 'Вернёт **сумму** заказа.', peer: to({ reply: true }) },
    { kind: 'assistant', text: 'Возврат работает.' },
    { kind: 'error', text: 'Сбой после письма' },
  ]),
  // Отправку оборвал перезапуск, потом две доставки подряд и отказ. Адресат уже в архиве.
  c3: feed([
    { kind: 'user', text: 'Моя задача' },
    { kind: 'tool_use', toolUseId: 'cut', name: 'mcp__remotellm__send_message', summary: 'Оборванная' },
    { kind: 'system', text: 'Сервер перезапущен' },
    { kind: 'user', text: 'Письмо в очереди', peer: from, delivery: 'queue' },
    { kind: 'user', text: 'Письмо посреди работы', peer: from, delivery: 'steer' },
    ...['p', 'q'].map(id => ({ kind: 'tool_use', toolUseId: id, name: 'mcp__remotellm__send_message', summary: 'Доставлено ' + id })),
    ...['p', 'q'].map(id => ({ kind: 'assistant', text: 'Письмо ' + id, peer: { chatId: 'gone', title: 'Архивный', agent: 'Codex' } })),
    ...['p', 'q'].map(id => ({ kind: 'tool_result', toolUseId: id, isError: false, preview: 'Delivered' })),
    { kind: 'tool_use', toolUseId: 'bad', name: 'mcp__remotellm__send_message', summary: 'Отказ' },
    { kind: 'tool_result', toolUseId: 'bad', isError: true, preview: 'There is no such chat' },
    { kind: 'error', text: 'Процесс упал' },
  ]),
  c2: feed([
    { kind: 'user', text: '/compact из письма', peer: from },
    { kind: 'assistant', text: 'Ответ другому агенту.' },
    done,
    { kind: 'user', text: 'Моё сообщение' },
    // Codex иногда сообщает о вызове уже после доставки письма.
    { kind: 'assistant', text: 'Письмо раньше вызова', peer: from },
    { kind: 'tool_use', toolUseId: 'x', name: 'MCP', summary: 'remotellm / send_message' },
    { kind: 'tool_result', toolUseId: 'x', isError: false, preview: 'completed' },
    { kind: 'error', text: 'Сбой после моего сообщения' },
  ]),
  // Ушёл один ответ из трёх, отметка о нём опоздала. Название чата в строках сервера может быть любым: ссылкой без пробелов или словами об обрыве.
  c4: feed([
    { kind: 'user', text: 'Вопрос', peer: from },
    { kind: 'assistant', text: 'Смотрю' },
    { kind: 'assistant', text: 'Готово: art/hit_01.webp' },
    done,
    { kind: 'user', text: 'Моё сообщение' },
    { kind: 'assistant', text: 'Ответ человеку' },
    { kind: 'tool_use', toolUseId: 'g1', name: 'Read', summary: 'Первое действие' },
    { kind: 'replied', seqs: [3], peer: from },
    { kind: 'tool_use', toolUseId: 'g2', name: 'Read', summary: 'Второе действие' },
    done,
    ...['https://github.com/JustTryingAI/RemoteLLM/issues/113#issueco', 'Почему ход прерван посреди хода'].map(title => (
      { kind: 'system', text: `The reply of Codex from the chat "${title}" was not delivered`, l10n: { ru: { text: `Ответ агента Codex из чата «${title}» не доставлен` } } })),
  ]),
}

/** own — ленты этого прогона: их можно менять, другие ширины идут одновременно. */
async function open(browser, width, theme, settings, hash = '#/', own = {}) {
  const context = await browser.newContext({ locale: 'ru-RU', viewport: { width, height: 844 }, isMobile: width < 768, hasTouch: true, serviceWorkers: 'block', deviceScaleFactor: 2 })
  const page = await context.newPage(), errors = [], patches = []
  let refuse = false
  page.setDefaultTimeout(5000)
  page.on('pageerror', e => errors.push(e.message))
  let socket
  await page.routeWebSocket('**/*', ws => { socket = ws; ws.onMessage(() => ws.send(JSON.stringify({ type: 'hello', serverTime: at }))) })
  await page.route('**/*', route => {
    const request = route.request(), name = new URL(request.url()).pathname
    if (!name.startsWith('/api/')) return route.fulfill({ path: path.join(process.env.READER_DIST || path.join(__dirname, '../dist'), name === '/' ? 'index.html' : name.slice(1)) })
    if (name === '/api/settings/tools' && request.method() === 'PATCH') {
      if (refuse) return route.fulfill({ status: 500, json: { error: 'no' } })
      patches.push(request.postDataJSON())
      Object.assign(settings, request.postDataJSON())
    }
    const [, id, rest] = /^\/api\/chats\/(c\d)(\/\w+)?$/.exec(name) ?? []
    const chats = { c1: chat('c1', 'Проверка оплаты', claude), c2: chat('c2', 'Сборка магазина с очень длинным названием для проверки ширины', codex), c3: chat('c3', 'Обрывы', claude), c4: chat('c4', 'Ответы', codex), c5: chat('c5', 'Длинная лента', codex) }
    if (rest === '/image') return route.fulfill({ contentType: 'image/gif', body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64') })
    if (id) return route.fulfill({ json: rest === '/entries' ? own[id] ?? entries[id] : rest === '/limits' ? { limits: null } : rest ? {} : chats[id] })
    return route.fulfill({ json: { '/api/projects': [{ id: 'demo', name: 'Атлас', path: 'demo' }], '/api/chats': Object.values(chats), '/api/agents': [claude, codex], '/api/settings/tools': settings, '/api/models': [] }[name] ?? claude })
  })
  await page.addInitScript(t => { localStorage.setItem('remotellm.token', 'test'); localStorage.setItem('remotellm.theme', t) }, theme)
  await page.goto('http://localhost:38941/' + hash)
  const shot = async name => {
    if (!process.env.SHOTS) return
    await page.waitForTimeout(350)
    fs.mkdirSync(process.env.SHOTS, { recursive: true })
    const cdp = await context.newCDPSession(page)
    fs.writeFileSync(path.join(process.env.SHOTS, `${name}-${width}-${theme}.webp`), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'webp', quality: 90 })).data, 'base64'))
  }
  return { page, errors, patches, shot, push: event => socket.send(JSON.stringify(event)), refuse: v => { refuse = v }, close: () => context.close() }
}

/** Раскрыть все письма, как это сделал бы человек. */
async function unfold(page) {
  for (const letter of await page.locator('.bubble--folded').elementHandles()) await letter.click()
}

async function openSettings(page) {
  await page.locator('.conn--online').waitFor()
  await page.locator('[aria-label="Ещё"]:visible,[title="Ещё"]:visible').first().click()
  await page.locator('.sheet .menu__item', { hasText: 'Настройки' }).click()
  await page.locator('.sheet .menu__item', { hasText: 'Звуковые оповещения' }).waitFor()
}

async function settings(browser, width, theme) {
  const p = await open(browser, width, theme, { codexImagePreviews: true, codexImageScope: 'current', agentMail: false }), { page } = p
  await openSettings(page)
  const row = page.locator('.sheet .menu__item', { hasText: 'Переписка агентов' })
  assert.match(await row.textContent(), /Выкл/)
  await row.click()
  const toggle = page.getByRole('switch', { name: 'Переписка агентов' })
  assert.equal(await toggle.getAttribute('aria-checked'), 'false')
  p.refuse(true)
  await toggle.click()
  await page.getByRole('alert').waitFor()
  assert.equal(await toggle.getAttribute('aria-checked'), 'false', 'отказ сервера не включает переключатель')
  p.refuse(false)
  await toggle.click()
  await page.waitForFunction(() => document.querySelector('[role=switch]').getAttribute('aria-checked') === 'true')
  assert.deepEqual(p.patches, [{ agentMail: true }])
  assert.equal(await page.getByRole('alert').count(), 0)
  await p.shot('settings')
  await page.getByRole('button', { name: 'Назад', exact: true }).click()
  await row.waitFor()
  assert.match(await row.textContent(), /Вкл/)
  assert.deepEqual(p.errors, [])
  await p.close()
}

async function failures(browser, width, theme) {
  const p = await open(browser, width, theme, { codexImagePreviews: true, agentMail: true }, '#/chat/c3'), { page } = p
  await page.locator('.bubble--peer').nth(2).waitFor()
  const groups = page.locator('.feed .actions__head, .feed .actions > button')
  assert.equal(await groups.count(), 2, 'оборванная и отклонённая отправки видны, доставленные скрыты')
  for (const group of await groups.all()) if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
  await unfold(page)
  const text = await page.locator('.feed').innerText()
  assert.deepEqual(['Оборванная', 'Отказ', 'Доставлено'].map(s => text.includes(s)), [true, true, false])
  assert.equal(await page.locator('a.peer__name').count(), 2, 'архивный чат не открыть, подпись без ссылки')
  assert.equal(await page.locator('.peer', { hasText: 'Архивный' }).count(), 2)
  // Письмо ждало очереди: пометка стоит прямо над ним, как у сообщения человека.
  assert.deepEqual(await page.locator('.feed__delivery').allTextContents(), ['Отправлено в очередь'])
  assert.equal(await page.locator('.feed__delivery + .message-line--me .bubble--peer', { hasText: 'Письмо в очереди' }).count(), 1)
  assert.equal(await page.locator('.message-line--me .bubble--peer', { hasText: 'Письмо посреди работы' }).count(), 1)
  assert.equal(await page.locator('.feed__delivery', { hasText: 'Уточнение' }).count(), 0, 'письмо агента — не уточнение человека')
  assert.equal(await page.getByRole('button', { name: 'Повторить задачу' }).count(), 0, 'письмо агента не повторяем от имени человека')
  assert.deepEqual(p.errors, [])
  await p.close()
}

async function replied(browser, width, theme) {
  const p = await open(browser, width, theme, { codexImagePreviews: true, agentMail: true }, '#/chat/c4'), { page } = p
  const lines = page.locator('.feed .pill-note', { hasText: 'не доставлен' })
  await lines.nth(1).waitFor()
  assert.deepEqual(await page.locator('.peer').allTextContents(), ['От кого письмо', 'Кому пишу'].map(s => s + ': Claude · Проверка оплаты · проект\u00a0Банк'))
  assert.deepEqual((await page.locator('.feed .prose').allTextContents()).map(s => s.trim()), ['Смотрю', 'Ответ человеку'], 'письма свёрнуты, слова человеку видны')
  assert.equal(await page.locator('.feed .message-line img').count(), 0, 'картинка из свёрнутого ответа не видна')
  await unfold(page)
  assert.deepEqual((await page.locator('.feed .prose').allTextContents()).map(s => s.trim()), ['Вопрос', 'Смотрю', 'Готово: art/hit_01.webp', 'Ответ человеку'], 'порядок прежний, текст не повторяется')
  assert.deepEqual(await page.locator('.bubble--claude .prose').allInnerTexts(), ['Смотрю', 'Ответ человеку'], 'пузырём письма стал только ушедший ответ')
  const sent = page.locator('.message-line:not(.message-line--me)', { has: page.locator('.bubble--peer') })
  await sent.locator('img').waitFor()
  assert.equal(await page.locator('.feed .message-line img').count(), 1, 'картинка из ответа осталась при нём')
  assert.deepEqual([await page.locator('.feed .pill-note:not(.feed__day)').count(), await page.locator('.feed .actions').count()], [4, 1], 'сама запись не видна и не делит действия')
  // Второй ответ уходит у человека на глазах: меняется только вид, иначе сбились бы выделение и раскрытый код.
  const node = page.locator('.message-line', { hasText: 'Ответ человеку' })
  await node.evaluate(el => { el.kept = el.querySelector('.prose').kept = true })
  p.push({ type: 'entry', chatId: 'c4', entry: { kind: 'replied', seqs: [6], peer: from, seq: entries.c4.length + 1, at } })
  await node.locator('.peer', { hasText: 'Кому пишу' }).waitFor()
  assert.deepEqual(await node.evaluate(el => [el.kept, el.querySelector('.prose').kept]), [true, true], 'ответ не создан заново')
  assert.equal(await node.locator('.peer__fold').getAttribute('aria-expanded'), 'true', 'и не свёрнут, пока его читают')
  assert.deepEqual(await lines.evaluateAll(all => all.map(el => el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().right > innerWidth)), [false, false], 'название видно целиком')
  assert.equal(await page.getByRole('button', { name: 'Продолжить', exact: true }).count(), 0, 'ход закончен, продолжать нечего')
  await p.shot('replied')
  assert.deepEqual(p.errors, [])
  await p.close()
}

/** Приложение загрузило ленту заново: место сообщений сменилось, а раскрытые письма и ответы человеку остались при своих номерах. */
async function reloaded(browser, width, theme) {
  const letter = i => i % 3 === 0, long = Array.from({ length: 60 }, (_, i) => `Строка ${i + 1}`).join('\n\n')
  const list = Array.from({ length: 90 }, (_, i) => ({ seq: i + 1, at, kind: 'assistant', text: 'Текст ' + (i + 1), ...(letter(i + 1) ? { peer: from } : {}) }))
  list.push({ seq: 91, at, kind: 'user', text: long, peer: from })
  const own = { c5: list.slice(0, 60) }
  const p = await open(browser, width, theme, { codexImagePreviews: true, agentMail: true }, '#/chat/c5', own), { page } = p
  const state = () => page.locator('.feed .bubble').evaluateAll(all => ({ empty: all.filter(el => !el.innerText.trim()).length, open: all.filter(el => el.matches('.bubble--peer:not(.bubble--folded)')).map(el => el.querySelector('.prose').innerText.trim()) }))
  await page.locator('.bubble--folded').last().click()
  assert.deepEqual(await state(), { empty: 0, open: ['Текст 60'] })
  own.c5 = list.slice(35)
  await page.getByRole('button', { name: 'Меню чата' }).click()
  await page.locator('.sheet .menu__item', { hasText: 'Обновить чат' }).click()
  await page.locator('.bubble--claude', { hasText: 'Текст 89' }).waitFor()
  assert.deepEqual(await state(), { empty: 0, open: ['Текст 60'] }, 'ответы видны, раскрыто то же письмо')
  // Длинное письмо внизу ленты открывается с начала, а не с конца.
  await page.locator('.scroll').first().evaluate(el => el.scrollTo(0, el.scrollHeight))
  await page.waitForTimeout(300)
  const label = page.locator('.bubble--peer').last(), top = () => label.evaluate(el => Math.round(el.getBoundingClientRect().top)), before = await top()
  await label.click()
  await page.waitForTimeout(400)
  assert.ok(Math.abs(await top() - before) < 4, `подпись осталась на месте: ${before} → ${await top()}`)
  assert.deepEqual(p.errors, [])
  await p.close()
}

async function messages(browser, width, theme) {
  const p = await open(browser, width, theme, { codexImagePreviews: true, agentMail: true }, '#/chat/c1'), { page } = p
  const peers = page.locator('.bubble--peer')
  await peers.nth(1).waitFor()
  assert.deepEqual(await page.locator('.peer').allTextContents(), ['Кому пишу: ', 'От кого письмо: '].map(s => s + 'Codex · Сборка магазина с очень длинным названием для проверки ширины'), 'название нынешнее')
  const pill = await page.locator('.actions__head').first().evaluate(el => [el.offsetHeight, getComputedStyle(el).backgroundColor])
  const folded = await peers.evaluateAll(all => all.map(el => ({ lines: Math.round((el.querySelector('.peer__name span').offsetHeight - 8) / 20), height: el.offsetHeight, background: getComputedStyle(el).backgroundColor, wide: el.scrollWidth > el.clientWidth + 1 })))
  for (const f of folded) assert.deepEqual(f, { lines: f.lines, height: pill[0] + (f.lines - 1) * 20, background: pill[1], wide: false }, 'свёрнутое письмо выглядит как действия агента')
  assert.equal(await peers.locator('.prose').count(), 0, 'текст письма скрыт')
  await p.shot('folded')
  // Нажать можно в любом месте, второе нажатие на стрелку сворачивает, фокус остаётся на кнопке.
  await peers.nth(1).click({ position: { x: 40, y: 12 } })
  assert.equal(await peers.locator('.prose').count(), 1)
  assert.ok(await peers.nth(1).locator('.peer__fold').evaluate(el => el === document.activeElement && el.offsetWidth >= 44 && el.offsetHeight >= 44))
  await page.waitForTimeout(100)
  if (width >= 390) {
    assert.ok(await page.locator('.chat-body .scroll').evaluate(el => el.scrollHeight <= el.clientHeight), 'вся лента на экране')
    assert.equal(await page.locator('.jump').count(), 0, 'листать некуда: кнопки «К последнему сообщению» нет')
  }
  await page.keyboard.press('Enter')
  assert.equal(await peers.locator('.prose').count(), 0)
  assert.equal(new URL(page.url()).hash, '#/chat/c1', 'свёрнутая подпись чат не открывает')
  await unfold(page)
  const box = await peers.evaluateAll(all => all.map(el => {
    const a = el.getBoundingClientRect(), f = el.closest('.feed').getBoundingClientRect()
    return { left: a.left - f.left, right: f.right - a.right, wide: el.scrollWidth > el.clientWidth + 1, background: getComputedStyle(el).backgroundColor }
  }))
  assert.ok(box[0].left < box[0].right, 'своё слева')
  assert.ok(box[1].left > box[1].right, 'чужое справа')
  assert.deepEqual(box.map(b => b.wide), [false, false])
  const mine = await page.locator('.bubble--me').first().evaluate(el => getComputedStyle(el).backgroundColor)
  assert.notEqual(box[1].background, mine, 'письмо агента не похоже на сообщение человека')
  const said = await page.locator('.bubble--claude').first().evaluate(el => getComputedStyle(el).backgroundColor)
  assert.deepEqual(box.map(b => b.background), [said, said], 'письма белые, как всё, что пишет агент')
  assert.equal(await peers.nth(0).locator('pre code').count(), 1)
  assert.equal(await peers.nth(1).locator('strong').textContent(), 'сумму')
  assert.equal(await page.getByRole('button', { name: 'Повторить', exact: false }).count(), 0, 'письмо агента нельзя повторить от имени человека')
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  const calls = page.locator('.feed').getByRole('button', { expanded: false })
  assert.equal(await calls.count(), 1, 'одна группа: список чатов и неудачная отправка')
  await calls.first().click()
  const text = await page.locator('.feed').innerText()
  assert.match(text, /Список чатов/)
  assert.equal(text.split('Сообщение агенту').length - 1, 1, 'доставленное письмо второй строкой не показано, неудачное видно')
  await p.shot('sender')
  await page.locator('a.peer__name').first().click()
  await page.waitForURL('**/#/chat/c2')
  await page.locator('.peer', { hasText: 'От кого письмо: Claude · Проверка оплаты · проект\u00a0Банк' }).waitFor()
  assert.deepEqual(await page.locator('.peer__name span').evaluateAll(all => all.map(e => e.scrollWidth > e.clientWidth + 1)), [false, false], 'подпись видна целиком')
  await unfold(page)
  assert.equal((await peers.first().locator('.prose').textContent()).trim(), '/compact из письма', 'команда из письма остаётся текстом')
  assert.equal(await page.getByText('send_message').count(), 0)
  assert.equal(await page.getByRole('button', { name: 'Повторить', exact: false }).count(), 1)
  await p.shot('receiver')
  // На широком экране список чатов рядом и кнопки «Назад» в чате нет.
  if (width < 768) await page.getByRole('button', { name: 'Назад', exact: true }).first().click()
  else await page.goBack()
  await page.waitForURL('**/#/chat/c1')
  assert.deepEqual(p.errors, [])
  await p.close()
}

;(async () => {
  const browser = await chromium.launch({ channel: 'chrome' })
  try {
    await Promise.all([[320, 'dark'], [390, 'light'], [390, 'dark'], [1440, 'light']].flatMap(([w, theme]) => [settings(browser, w, theme), messages(browser, w, theme), replied(browser, w, theme), ...(w === 390 ? [failures(browser, w, theme)] : []), ...(theme === 'light' ? [reloaded(browser, w, theme)] : [])]))
    const old = await open(browser, 390, 'light', { codexImagePreviews: true })
    await openSettings(old.page)
    assert.equal(await old.page.locator('.sheet .menu__item', { hasText: 'Переписка агентов' }).count(), 0, 'старый сервер: строки нет')
    await old.close()
    console.log('agent mail: OK')
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
