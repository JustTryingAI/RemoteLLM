// Build app and server, then run with playwright-core and local Chrome.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { once } = require('node:events')
const { createServer } = require('node:http')

async function run() {
  const { loadConfig } = await import('../../server/dist/src/config.js')
  const { Store } = await import('../../server/dist/src/store.js')
  const { Media } = await import('../../server/dist/src/media.js')
  const { Runtime } = await import('../../server/dist/src/runtime.js')
  const { createApi } = await import('../../server/dist/src/http.js')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-run-'))
  const project = path.join(root, 'Example')
  const dir = project
  fs.mkdirSync(dir, { recursive: true })
  const cfg = loadConfig(path.join(root, 'config.json'))
  cfg.engine = 'codex'
  cfg.projects = cfg.configuredProjects = [{ id: 'demo', name: 'Example', path: project }]
  cfg.autoProjectRoots = []
  cfg.dataDir = path.join(root, 'data')
  const store = new Store(cfg.dataDir, { onChat() {}, onEntry() {} })
  const media = new Media(cfg.dataDir)
  const runtime = new Runtime(cfg, store, media, () => {})
  const chat = runtime.createChat('demo', 'Сборка приложения')
  const api = createApi(cfg, store, runtime, media)
  const server = createServer(api)
  const { WebSocketServer } = require('../../server/node_modules/ws')
  const sockets = new WebSocketServer({ server })
  sockets.on('connection', socket => socket.once('message', raw => {
    if (JSON.parse(raw).token === cfg.token) socket.send(JSON.stringify({ type: 'hello' }))
  }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port

  const browser = await chromium.launch({channel:'chrome'})
  try {
    const page=await browser.newPage({ locale: 'ru-RU', viewport:{width:390,height:844},hasTouch:true,serviceWorkers:"block"})
    page.setDefaultTimeout(3500)
    await page.addInitScript(token=>{localStorage.setItem('remotellm.token',token);localStorage.setItem('remotellm.headerDials','context')},cfg.token)
    const send = payload => {
      for (const ws of sockets.clients) ws.send(JSON.stringify({chatId:chat.id,...payload}))
    }
    const add = entry => send({type:'entry',entry:store.append(chat.id,entry)})
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    const entry = (runId, title, status, extra = {}) => ({
      kind: 'hook', event: 'postToolUse', title, status, runId, ...extra,
    })
    const details = { handler: 'command', scope: 'turn', source: 'project', mode: 'sync', startedAt: 1800000000170 }
    add(entry('1','Проверка контекста','running',{ details }))
    await page.goto(url+'/#/chat/'+chat.id)
    const head = page.locator('.actions__head')
    await head.waitFor()
    if (await head.getAttribute('aria-expanded') === 'false') await head.click()
    const rows = page.locator('.action__row')
    await rows.first().click()
    const card = page.locator('.hook-run')
    await card.getByText('Хук выполняется').waitFor()
    assert(!/не вернул|не сохранены/.test(await card.innerText()))
    await card.locator('summary').click()
    add(entry('1','Проверка контекста','completed',{ durationMs: 369, details: {
      completedAt: 1800000000539, counts: { context: 1 },
    }}))
    await card.getByText('Контекст для агента · 1').waitFor()
    assert(await card.locator('dl').isVisible())
    assert(!/369 мс|Проверка контекста/.test(await card.innerText()))
    await rows.first().click()
    add(entry('2','Проверка проекта','failed',{ event: 'preToolUse', durationMs: 175,
      details: { ...details, counts: { warning: 2, error: 1 } } }))
    add(entry('3','Обновление данных','completed',{event:'sessionStart',durationMs:72,
      details: { ...details, mode:'async', scope:'thread', source:'user', counts:{} } }))
    add(entry('4','Старая запись','completed',{ durationMs:220 }))
    add(entry('5','Проверка разрешения','blocked',{ event:'permissionRequest',
      details: { counts:{ stop:1, feedback:2, other:3 } } }))
    add(entry('6','Завершение','stopped',{event:'futureEvent'}))
    for (const width of [320,390,1280]) {
      await page.setViewportSize({width,height:900})
      await page.emulateMedia({colorScheme:width===320?'dark':'light'})
      await page.reload()
      await head.click()
      await rows.nth(5).waitFor()
      assert.equal(await rows.count(),6)
      const cases = [
        ['После вызова инструмента','Контекст для агента · 1','Команда · синхронно','Проект · текущий ход','Окончание'],
        ['Перед вызовом инструмента','Ошибки · 1','Предупреждения · 2','175 мс'],
        ['Хук не вернул сообщений','Команда · в фоне','Пользователь · сеанс'],
        ['Сведения о сообщениях не сохранены','Запись в чате'],
        ['Запросы остановки · 1','Обратная связь · 2','Другие сообщения · 3'],
        ['Хук остановлен','futureEvent'],
      ]
      for (const [i, expected] of cases.entries()) {
        await rows.nth(i).click()
        await card.locator('summary').click()
        const text = await card.innerText()
        for (const part of expected) assert.ok(text.includes(part), part+' missing in '+text)
        assert(await card.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
        if (process.env.HOOK_SHOTS && ((width===390 && i===0)||(width===320 && i===1)||(width===390 && i===3))) {
          await page.waitForTimeout(300)
          const data = await card.locator('..').screenshot({type:'jpeg',quality:95})
          require('node:child_process').execFileSync('magick',['jpeg:-','-quality','90',
            path.join(process.env.HOOK_SHOTS,'run-'+i+'.webp')], {input:data})
        }
        await rows.nth(i).click()
      }
      console.log(width, 'live update, details, statuses, old entry, reload and width OK')
    }
    // После «Стоп» Codex не сообщает конец хука. Поздний итог важнее нашей отметки, фоновый хук может пережить ход.
    const last = page.locator('.actions').last(), spinner = last.locator('.actions__head .spinner')
    add({ kind: 'user', text: 'Ещё раз' })
    add(entry('7','Проверка команды','running',{ event: 'preToolUse', details }))
    await spinner.waitFor()
    add({ kind: 'result', ok: true, stopped: true, subtype: 'interrupted', durationMs: 1, numTurns: 1 })
    await spinner.waitFor({ state: 'detached' })
    await page.reload()
    await last.locator('.actions__head').click()
    await last.locator('.action__row').click()
    await last.getByText('Хук остановлен').waitFor()
    assert.equal(await last.locator('.spinner').count(), 0)
    add(entry('7','Проверка команды','completed',{ event: 'preToolUse', durationMs: 12 }))
    await last.getByText('12 мс').first().waitFor()
    add({ kind: 'user', text: 'И ещё' })
    add(entry('8','Долгая сборка','running',{ details: { ...details, mode: 'async' } }))
    add({ kind: 'result', ok: true, subtype: 'completed', durationMs: 1, numTurns: 1 })
    await page.getByText('Долгая сборка').first().waitFor()
    assert.equal(await spinner.count(), 1)
    console.log('unfinished hooks: closed with the turn, a late result wins, a background one goes on')
    // С командой то же самое: Codex не сообщает и её конец.
    add({ kind: 'user', text: 'Запусти тесты' })
    add({ kind: 'tool_use', toolUseId: 'c1', name: 'Shell', summary: 'npm test' })
    await last.getByText('npm test').waitFor()
    assert.equal(await spinner.count(), 1)
    add({ kind: 'result', ok: true, stopped: true, subtype: 'interrupted', durationMs: 1, numTurns: 1 })
    await spinner.waitFor({ state: 'detached' })
    await page.reload()
    await last.locator('.actions__head').click()
    await last.getByText('Остановлено').waitFor()
    assert.equal(await last.locator('.spinner').count(), 0)
    add({ kind: 'tool_result', toolUseId: 'c1', isError: false, preview: 'ok' })
    await last.getByText('Остановлено').waitFor({ state: 'detached' })
    assert.equal(await last.locator('.action__row').count(), 1)
    console.log('unfinished command: closed with the turn, a late result wins')
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
    runtime.shutdown()
    server.close()
    fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:300})
  }
}
run().catch(e=>{console.error(e);process.exitCode=1})
