// After npm run build in app/, run with Playwright Core and local Chrome. SHOTS=<folder> saves screenshots.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ago = min => new Date(Date.now() - min * 60_000).toISOString()
const at = ago(40)
const claude = { id: 'claude', name: 'Claude', product: 'Claude Code' }
const chatOf = (extra = {}) => ({ id: 'c1', projectId: 'demo', title: 'Заметки по дизайну игры', agent: claude, sessionId: 's', started: true, permissionMode: 'default', archived: false,
  status: 'idle', unread: false, createdAt: at, updatedAt: at, lastSeq: 90, live: true, background: 2, pendingPermissions: [], canSteer: true, messageMode: 'steer', ...extra })
const feed = (list, time = at) => list.map((e, i) => ({ seq: i + 1, at: time, ...e }))
const launch = (id, name, sub) => [
  { kind: 'tool_use', toolUseId: id, name: 'Agent', summary: name },
  { kind: 'tool_result', toolUseId: id, isError: false, preview: `Async agent launched successfully.\nagentId: ${sub}` },
]
const agents = () => [
  { id: 'a3', title: 'Drawing of the clan yard', toolUseId: 't3', status: 'done', startedAt: ago(39), endedAt: ago(29), fresh: true },
  { id: 'a1', title: 'Ladder played by touch', toolUseId: 't1', status: 'running', startedAt: ago(35), last: { name: 'Bash', summary: 'python tools/ladder.py --touch' } },
  { id: 'a2', title: 'Light opponents for the phone build', toolUseId: 't2', status: 'running', startedAt: ago(34), last: { name: 'Read', summary: 'tests/out/light/fight_all.png' } },
  { id: 'a0', title: 'Old agent', toolUseId: 't0', status: 'done', startedAt: ago(300), old: true },
]
const main = feed([
  ...Array.from({ length: 40 }, (_, i) => [{ kind: 'user', text: `Вопрос ${i}` }, { kind: 'assistant', text: `Ответ ${i}` }]).flat(),
  ...launch('t1', 'Ladder played by touch', 'a1'), ...launch('t2', 'Light opponents for the phone build', 'a2'),
  { kind: 'assistant', text: 'Запустил агентов.' },
])
const task = { kind: 'user', text: 'Play the ladder by touch only.', peer: { chatId: 'c1', title: 'Заметки по дизайну игры', agent: 'Claude' } }
const feeds = {
  a1: feed([task, { kind: 'assistant', text: 'Проверяю первую ступень.' }, { kind: 'tool_use', toolUseId: 'b1', name: 'Bash', summary: 'python tools/ladder.py --touch' }]),
  a0: feed([task, { kind: 'assistant', text: 'Старый отчёт.' }], ''),
}

async function open(browser, width, theme, hash = '#/chat/c1', chat = chatOf(), entries = main) {
  const context = await browser.newContext({ locale: 'ru-RU', viewport: { width, height: 844 }, isMobile: width < 768, hasTouch: true, serviceWorkers: 'block', deviceScaleFactor: 2 })
  const page = await context.newPage(), errors = [], posts = [], list = agents()
  let socket, refuse = 0
  page.setDefaultTimeout(5000)
  page.on('pageerror', e => errors.push(e.message))
  await page.routeWebSocket('**/*', ws => { socket = ws; ws.onMessage(() => ws.send(JSON.stringify({ type: 'hello', serverTime: at }))) })
  await page.route('**/*', route => {
    const request = route.request(), name = new URL(request.url()).pathname
    if (!name.startsWith('/api/')) return route.fulfill({ path: path.join(process.env.READER_DIST || path.join(__dirname, '../dist'), name === '/' ? 'index.html' : name.slice(1)) })
    if (request.method() === 'POST') {
      posts.push([name.replace('/api/chats/c1/', ''), request.postDataJSON()])
      return refuse ? route.fulfill({ status: refuse, json: { error: 'Этот агент сейчас не работает' } }) : route.fulfill({ status: 202, json: { ok: true } })
    }
    const rest = /^\/api\/chats\/c1(\/.+)?$/.exec(name)
    if (rest) {
      const sub = /^\/subagents\/(\w+)\/entries$/.exec(rest[1] ?? '')
      return route.fulfill({ json: sub ? feeds[sub[1]] ?? [] : rest[1] === '/entries' ? entries : rest[1] === '/subagents' ? list : rest[1] === '/limits' ? { limits: null } : rest[1] ? {} : chat })
    }
    return route.fulfill({ json: { '/api/projects': [{ id: 'demo', name: 'battleengine', path: 'demo' }], '/api/chats': [chat], '/api/agents': [claude], '/api/settings/tools': { codexImagePreviews: true }, '/api/models': [] }[name] ?? claude })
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
  const push = event => socket.send(JSON.stringify(event))
  const change = (id, extra) => push({ type: 'subagent', chatId: 'c1', subagent: Object.assign(list.find(a => a.id === id), extra) })
  return { page, errors, posts, shot, push, change, refuse: v => { refuse = v }, close: async () => { assert.deepEqual(errors, []); await context.close() } }
}

const bar = page => page.locator('.subagents-bar')
const top = page => page.locator('.detail > .screen:not(.screen--subagent) .scroll').evaluate(el => el.scrollTop)
const noOverflow = async page => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'нет прокрутки вбок')

async function listAndFeed(browser, width, theme) {
  const p = await open(browser, width, theme), { page } = p
  await bar(page).waitFor()
  assert.match(await bar(page).textContent(), /^Работают 2 агента/)
  // Новое сообщение в чате плашку не сдвигает.
  const place = await bar(page).boundingBox()
  p.push({ type: 'entry', chatId: 'c1', entry: { seq: main.length + 1, at, kind: 'user', text: 'Новое сообщение в чат' } })
  await page.getByText('Новое сообщение в чат').waitFor()
  assert.deepEqual(await bar(page).boundingBox(), place)
  await noOverflow(page)
  await p.shot('bar')

  // Прочитал середину чата, посмотрел агента, вернулся туда же.
  await page.locator('.detail .scroll').first().hover()
  await page.mouse.wheel(0, -900)
  await page.locator('.jump').waitFor()
  await page.waitForTimeout(150)
  const before = await top(page)
  await bar(page).click()
  const rows = page.locator('.sheet .menu__item')
  await rows.first().waitFor()
  const texts = await rows.allTextContents()
  assert.deepEqual(texts.map(x => /Light|Ladder|Drawing|Old/.exec(x)[0]), ['Light', 'Ladder', 'Drawing', 'Old'].sort((a, b) => texts.findIndex(x => x.includes(a)) - texts.findIndex(x => x.includes(b))))
  assert.ok(texts.slice(0, 2).every(x => /Light|Ladder/.test(x)), 'сначала те, кто работает')
  assert.match(texts.find(x => x.includes('Ladder')), /Команда · python tools\/ladder\.py --touch.*35.мин$/)
  assert.match(texts.find(x => x.includes('Drawing')), /Готово.*10.мин$/)
  assert.match(texts.find(x => x.includes('Old')), /Готово$/, 'время старого агента неизвестно')
  assert.deepEqual(p.posts, [['subagents/seen', null]])
  await noOverflow(page)
  await p.shot('list')
  await rows.filter({ hasText: 'Ladder' }).click()
  await page.waitForURL('**/#/chat/c1/subagent/a1')
  const screen = page.locator('.screen--subagent')
  await screen.getByText('Проверяю первую ступень.').waitFor()
  await page.locator('.sheet').waitFor({ state: 'detached' })
  assert.match(await screen.locator('.chat-head').textContent(), /Ladder played by touch.*Работает · 35.мин/)
  assert.match(await screen.locator('.peer').textContent(), /От кого письмо: Claude/)
  p.push({ type: 'entry', chatId: 'c1/subagents/a1', entry: { seq: 4, at: ago(0), kind: 'tool_result', toolUseId: 'b1', isError: false, preview: 'ok' } })
  p.push({ type: 'entry', chatId: 'c1/subagents/a1', entry: { seq: 5, at: ago(0), kind: 'assistant', text: 'Первая ступень пройдена.' } })
  await screen.getByText('Первая ступень пройдена.').waitFor()
  await noOverflow(page)
  await p.shot('feed')
  await screen.getByRole('button', { name: 'Назад в чат' }).click()
  await screen.waitFor({ state: 'detached' })
  await page.waitForURL('**/#/chat/c1')
  assert.ok(Math.abs(await top(page) - before) < 2, 'чат остался на том же месте')

  // Все закончили: строка меняется, а после просмотра списка исчезает.
  p.change('a1', { status: 'done', endedAt: ago(0), fresh: true })
  p.change('a2', { status: 'failed', endedAt: ago(0), fresh: true })
  await page.getByText('Агенты закончили: 3').waitFor()
  for (const id of ['a1', 'a2', 'a3']) p.change(id, { fresh: undefined })
  await bar(page).waitFor({ state: 'detached' })
  await page.locator('.detail > .screen > .chat-head > .icon-btn').last().click()
  await page.locator('.sheet .menu__item', { hasText: 'Агенты' }).click()
  await page.locator('.sheet .menu__item', { hasText: 'Old agent' }).click()
  await screen.getByText('Старый отчёт.').waitFor()
  assert.equal(await screen.locator('.feed__day, .message-tools time').count(), 0, 'у старых записей времени нет')
  await p.close()
}

async function writing(browser, width, theme) {
  const p = await open(browser, width, theme), { page } = p
  // Строка запуска в ленте чата открывает агента.
  await page.locator('.actions__head').last().click()
  await page.getByRole('button', { name: /Ladder played by touch.*Открыть ленту агента/ }).click()
  const screen = page.locator('.screen--subagent'), field = screen.locator('textarea')
  await screen.getByText('Проверяю первую ступень.').waitFor()
  await field.fill('Начни со второй ступени')
  await screen.getByText('Сообщение передаст Claude из этого чата, дословно').waitFor()
  p.refuse(409)
  await screen.getByRole('button', { name: 'Отправить' }).click()
  await screen.getByRole('alert').waitFor()
  assert.equal(await field.inputValue(), 'Начни со второй ступени', 'после отказа текст остаётся в поле')
  p.refuse(0)
  await screen.getByRole('button', { name: 'Отправить' }).click()
  await page.waitForFunction(() => !document.querySelector('.screen--subagent textarea').value)
  assert.deepEqual(p.posts.at(-1), ['subagents/a1/messages', { text: 'Начни со второй ступени' }])
  const say = (seq, e) => p.push({ type: 'entry', chatId: 'c1/subagents/a1', entry: { seq, at: ago(0), ...e } })
  say(4, { kind: 'user', text: 'Начни со второй ступени', relay: 'r1' })
  await screen.getByText('Передаётся агенту…').waitFor()
  say(5, { kind: 'relayed', relay: 'r1', ok: true })
  await screen.getByText('Передано агенту', { exact: true }).waitFor()
  say(6, { kind: 'user', text: 'Второе', relay: 'r2' })
  say(7, { kind: 'relayed', relay: 'r2', ok: false })
  await screen.getByText('Не передано. Отправьте ещё раз').waitFor()
  await p.shot('message')

  // Остановка спрашивает, и после неё писать нельзя.
  await screen.getByRole('button', { name: 'Остановить' }).click()
  await page.getByText('Написать ему после этого будет нельзя').waitFor()
  await p.shot('stop')
  await page.locator('.sheet').getByRole('button', { name: 'Остановить' }).click()
  await page.locator('.sheet').waitFor({ state: 'detached' })
  assert.deepEqual(p.posts.at(-1), ['subagents/a1/stop', null])
  p.change('a1', { status: 'stopped', endedAt: ago(0), locked: true })
  await screen.getByText('Вы остановили этого агента').waitFor()
  assert.equal(await screen.locator('textarea').count(), 0)

  // В чате видно, кому писали, и оттуда можно открыть агента.
  await page.goBack()
  await screen.waitFor({ state: 'detached' })
  p.push({ type: 'entry', chatId: 'c1', entry: { seq: main.length + 1, at: ago(0), kind: 'user', text: 'Начни со второй ступени', to: { id: 'a1', title: 'Ladder played by touch' } } })
  await page.getByRole('button', { name: 'Агенту «Ladder played by touch»' }).click()
  await page.waitForURL('**/#/chat/c1/subagent/a1')
  await p.close()
}

/** Открыли по ссылке: «Назад» ведёт в чат. Карточка разрешения видна и у агента, и в чате; непрочитанное под лентой агента не снимается. */
async function direct(browser, width, theme) {
  const perm = sub => ({ kind: 'permission', requestId: 'p-' + sub, toolName: 'Bash', title: 'Claude хочет выполнить команду', detail: 'rm -r out', canAlways: false, subagent: { id: sub, title: sub === 'a1' ? 'Ladder played by touch' : 'Light' } })
  const entries = [...main, { ...perm('a1'), seq: main.length + 1, at }, { ...perm('a2'), seq: main.length + 2, at }]
  const p = await open(browser, width, theme, '#/chat/c1/subagent/a1', chatOf({ status: 'waiting', unread: true, pendingPermissions: ['p-a2', 'p-a1'] }), entries), { page } = p
  const screen = page.locator('.screen--subagent')
  await screen.getByText('Спрашивает агент «Ladder played by touch»').waitFor()
  assert.equal(await screen.locator('.perm').count(), 1)
  assert.doesNotMatch(await screen.locator('.perm').textContent(), /из 2/, 'чужой запрос не считается')
  await p.shot('permission')
  assert.equal(await page.locator('.detail > .screen').first().evaluate(el => el.inert), true)
  assert.equal(p.posts.length, 0)
  await screen.getByRole('button', { name: 'Назад в чат' }).click()
  await page.waitForURL('**/#/chat/c1')
  await page.locator('.perm').waitFor()
  await p.close()
}

;(async () => {
  const browser = await chromium.launch({ channel: 'chrome' })
  try {
    await Promise.all([[320, 'dark'], [390, 'light'], [1440, 'light']].flatMap(([w, theme]) => [listAndFeed(browser, w, theme), writing(browser, w, theme), direct(browser, w, theme)]))
    console.log('subagents: OK')
  } finally { await browser.close() }
})().catch(e => { console.error(e); process.exit(1) })
