// Build app and server, then run with playwright-core and local Chrome.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { once } = require('node:events')
const { createServer } = require('node:http')
const { createHash } = require('node:crypto')
const digest = data => createHash('sha256').update(data).digest('hex')

async function main() {
  const { loadConfig } = await import('../../server/dist/src/config.js')
  const { Store } = await import('../../server/dist/src/store.js')
  const { Media } = await import('../../server/dist/src/media.js')
  const { Runtime } = await import('../../server/dist/src/runtime.js')
  const { createApi } = await import('../../server/dist/src/http.js')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-ui-'))
  const project = path.join(root, 'Example')
  const dir = path.join(project, 'notes')
  fs.mkdirSync(dir, { recursive: true })
  const cfg = loadConfig(path.join(root, 'config.json'))
  cfg.engine = process.env.READER_ENGINE === 'claude' ? 'claude' : 'codex'
  cfg.projects = cfg.configuredProjects = [{ id: 'demo', name: 'Example', path: project }]
  cfg.autoProjectRoots = []
  cfg.dataDir = path.join(root, 'data')
  const store = new Store(cfg.dataDir, { onChat() {}, onEntry() {} })
  const media = new Media(cfg.dataDir)
  const runtime = new Runtime(cfg, store, media, () => {})
  const chat = runtime.createChat('demo', 'Документы')
  const title = 'Заметка 1.md'
  const sample = '# Механика игры\n\n> Исследование\n\n- Один\n- Два\n\n| Параметр | Значение |\n|---|---|\n| Скорость | 42 |\n\n~~~js\nlet a = 1\n~~~'
  const wide = '\n\n| Участник | Что ему поручаем | Что проверили |\n|---|---|---|\n| Менеджер | ' +
    'Создать экземпляр и запомнить свойства. '.repeat(3) + '| ' + 'Проверили результат. '.repeat(6) + '|'
  const bytes = Buffer.from([80,75,3,4,0,254,13,19])
  const content = sample + '\n\n![Локально](pic.png)\n\n![Remote](https://invalid.example/a.png)\n\n<script>alert(1)</script>\n\n' +
    'Проект и его файлы.\n\n'.repeat(65) + '[Дальше](../next.md) · [Архив](result.zip)'
  fs.writeFileSync(path.join(dir, title), content + wide)
  fs.copyFileSync(path.join(__dirname, '../public/icon-192.png'), path.join(dir,'pic.png'))
  fs.writeFileSync(path.join(dir,'result.zip'), bytes)
  fs.writeFileSync(path.join(project,'next.md'), '## Глава 2')
  store.append(chat.id, { kind:'assistant', text:sample + wide })
  store.append(chat.id, { kind:'assistant', text:'`notes/Заметка 1.md`' })
  store.append(chat.id, { kind:'assistant', text:'[Открыть](<notes/' + title + '>) и [Скачать](notes/result.zip)' })
  const api = createApi(cfg, store, runtime, media)
  const server = createServer((req,res) => req.url.startsWith('/kuips/') || req.url.startsWith('/preview/') ? res.end('KUIPS') : api(req,res))
  const { WebSocketServer } = require('../../server/node_modules/ws')
  new WebSocketServer({ server }).on('connection', socket => socket.once('message', raw => {
    if (JSON.parse(raw).token === cfg.token) socket.send(JSON.stringify({ type: 'hello' }))
  }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port
  store.append(chat.id, {kind:'assistant', text:'[KUIPS](' + url + '/kuips/select-map.html)'})
  const webPages = ['/kuips/quotes.html?example&dark', '/preview/report.html', '/kuips/quotes-map.html']
  store.append(chat.id, {kind:'assistant', text:webPages.map((path,i) => '[Web'+i+']('+(i===2?'':url)+path+')').join(' ')})
  const quote = 'Начало **цитаты** и продолжение. '.repeat(5).trim()
  const snippet = 'first\n  second\nthird\nfourth'
  const response = 'Введение\n\n> '+quote+'\n>\n> Конец.\n\n~~~text\n'+snippet+'\n~~~\n\nИтог'
  store.append(chat.id,{kind:'assistant',text:response})
  const browser = await chromium.launch({ channel:'chrome' })
  try {
    for (const width of [320, 390, 1280]) {
      const page = await browser.newPage({ locale: 'ru-RU',  viewport:{ width, height:780 }, hasTouch:true })
      page.setDefaultTimeout(4500)
      const errors = []
      page.on('pageerror', e => errors.push(e.message))
      await page.route('https://invalid.example/**', route => { errors.push('external image'); return route.abort() })
      await page.addInitScript(tok => localStorage.setItem('remotellm.token',tok), cfg.token)
      await page.goto(url + '/#/chat/' + chat.id)
      const reader = page.locator('.reader')
      const button = name => reader.getByRole('button', { name, exact:true })
      const download = async (label, file, expected) => {
        const promise = page.waitForEvent('download')
        await button(label).click()
        const got = await promise
        assert.equal(got.suggestedFilename(), file)
        assert.equal(digest(fs.readFileSync(await got.path())), digest(expected))
      }
      await page.evaluate(async () => { await navigator.serviceWorker.ready })
      for (const [i,path] of webPages.entries()) {
        const [tab] = await Promise.all([
          page.waitForEvent('popup'), page.locator('.feed').getByText('Web'+i,{exact:true}).tap()
        ])
        await tab.waitForURL(url+path)
        assert.equal(await tab.locator('body').innerText(),'KUIPS')
        await tab.close()
        assert.ok(page.url().endsWith(chat.id))
      }
      assert.ok(await page.evaluate(async () => (await (await caches.match('/')).text()).includes('id="app"')))
      await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async t=>window.copied=t}}))
      const message = page.locator('.message-line').filter({hasText:'Введение'})
      for (const [tag,expected] of [['blockquote',quote.replaceAll('**','')+'\n\nКонец.'],['pre',snippet]]) {
        const buttons = message.locator(tag+' .block-copy:visible')
        assert.equal(await buttons.count(),1)
        const toggle = message.locator(tag+' .block-toggle')
        if (await toggle.count()) await toggle.tap()
        for (const btn of await buttons.all()) {
          await page.evaluate(()=>window.copied=null)
          await btn.tap()
          assert.equal(await page.evaluate(()=>window.copied),expected)
        }
      }
      assert.equal(await page.locator('.feed blockquote').first().locator('.block-copy:visible').count(),1)
      await message.locator('.message-copy').tap()
      assert.equal(await page.evaluate(()=>window.copied), response)
      await page.evaluate(()=>delete navigator.clipboard)
      const [popup] = await Promise.all([
        page.waitForEvent('popup'), page.locator('.feed').getByText('KUIPS', {exact:true}).click()
      ])
      await popup.waitForURL(url + '/kuips/select-map.html', {waitUntil:'commit'})
      await popup.close()
      assert.equal(await reader.count(), 0)
      await page.locator('.feed').getByText('Открыть', {exact:true}).click()
      await reader.locator('h1').waitFor()
      const signature = el => Array.from(el.querySelectorAll('h1, blockquote, li, th, td, pre code'), node => {
        const style = getComputedStyle(node)
        return [node.textContent, style.font, style.color, style.backgroundColor, style.lineHeight]
      })
      assert.deepEqual(await reader.locator('article').evaluate(signature), await page.locator('.feed .prose').first().evaluate(signature))
      await page.waitForFunction(() => document.querySelector('.reader img')?.naturalWidth > 0)
      assert.equal(await reader.locator('script').count(), 0)
      assert.ok(await reader.evaluate(el => el.scrollWidth <= el.clientWidth))
      for (const selector of ['.reader article', '.feed .prose']) {
        const metrics = await page.locator(selector).first().evaluate(root => {
          const [small, wide] = root.querySelectorAll('.table-wrap')
          const range = document.createRange()
          range.selectNodeContents(wide.querySelector('th'))
          wide.scrollLeft = 100
          return [small.scrollLeft, wide.scrollLeft, root.scrollLeft, range.getClientRects().length]
        })
        assert.equal(metrics[0], 0)
        if (width <= 390) assert.ok(metrics[1] > 0)
        assert.deepEqual(metrics.slice(2), [0, 1])
      }
      if (process.env.READER_CAPTURE) {
        const cdp = await page.context().newCDPSession(page)
        const {data} = await cdp.send('Page.captureScreenshot',{format:'webp', quality:90})
        fs.writeFileSync(path.join(process.env.READER_CAPTURE,'reader-'+width+'.webp'),Buffer.from(data,'base64'))
        await cdp.detach()
      }
      const menu = button('Инструменты')
      const mode = reader.getByRole('switch', {name:'Исходный текст'})
      const card = reader.locator('.reader__card')
      const openTools = async () => {
        await menu.click()
        await card.waitFor()
        await page.waitForFunction(() => getComputedStyle(document.querySelector('.reader__card')).opacity === '1')
      }
      assert.equal(await reader.locator('header').getByRole('button').count(), 2)
      assert.ok(!await mode.isVisible())
      await openTools()
      const box = await card.boundingBox()
      assert.ok(box.x >= 0 && box.x + box.width <= width)
      const circle = await menu.evaluate(el => [el.offsetWidth, getComputedStyle(el,'::before').width])
      assert.deepEqual(circle, [44, '32px'])
      if (process.env.READER_CAPTURE) {
        const cdp = await page.context().newCDPSession(page)
        const {data} = await cdp.send('Page.captureScreenshot',{format:'webp', quality:90})
        fs.writeFileSync(path.join(process.env.READER_CAPTURE,'tools-'+width+'.webp'),Buffer.from(data,'base64'))
        await cdp.detach()
      }
      if (width === 390) {
        await page.waitForTimeout(1700)
        const started = Date.now()
        await mode.focus()
        await card.waitFor({state:'hidden',timeout:12000})
        assert.ok(Date.now() - started >= 9900)
        await reader.locator('h1').waitFor()
        await openTools()
      }
      await page.keyboard.press('Escape')
      await card.waitFor({state:'hidden'})
      await openTools()
      await page.mouse.click(14, 410)
      await card.waitFor({state:'hidden'})
      if (width === 390) {
        await openTools()
        const session = await page.context().newCDPSession(page)
        const touch = (type,y) => session.send('Input.dispatchTouchEvent', {
          type, touchPoints: y ? [{x: 150,y}] : []
        })
        await touch('touchStart', 580)
        await touch('touchMove', 390)
        await touch('touchEnd')
        await card.waitFor({state:'hidden'})
        await reader.locator('h1').waitFor()
        await session.detach()
      }
      await page.evaluate(() => { navigator.clipboard.writeText = async value => { window.copied = value } })
      await openTools()
      await button('Копировать ссылку').click()
      await reader.getByText('Ссылка скопирована').waitFor()
      assert.ok((await page.evaluate(() => window.copied)).includes('#/file/demo/'))
      await openTools()
      await button('Копировать текст').click()
      await reader.getByText('Исходный текст скопирован').waitFor()
      assert.equal(await page.evaluate(() => window.copied),content + wide)
      await openTools()
      await mode.click()
      assert.equal(await mode.getAttribute('aria-checked'), 'true')
      await page.waitForFunction(() => getComputedStyle(document.querySelector('.reader__mode'), '::before').transform === 'matrix(1, 0, 0, 1, 44, 0)')
      assert.equal(await reader.locator('article').textContent(), content + wide)
      await download('Скачать оригинал', title, content + wide)
      await openTools()
      await mode.click()
      await button('Найти в документе').click()
      await reader.getByRole('searchbox').fill('Скорость')
      await reader.locator('mark').waitFor()
      await button('Закрыть поиск').click()
      await reader.getByText('Дальше').click()
      await reader.getByText('Глава 2').waitFor()
      await page.goBack()
      await reader.locator('h1').waitFor()
      assert.ok(await reader.locator('.reader__body').evaluate(el => el.scrollTop > 100))
      await reader.getByText('Архив').click()
      await download('Скачать · 8 Б','result.zip',bytes)
      await button('Назад').click()
      await reader.locator('h1').waitFor()
      await button('Назад').click()
      await reader.waitFor({state:'detached'})
      assert.ok(page.url().endsWith(chat.id))
      await page.locator('.feed .project-file').click()
      await reader.locator('h1').waitFor()
      await button('Назад').click()
      await reader.waitFor({state:'detached'})
      await page.getByRole('button',{name:'Меню чата'}).click()
      await page.getByRole('button',{name:'Открыть файл',exact:true}).click()
      await page.getByPlaceholder('researches/notes.md').fill(path.join(dir,title))
      await page.getByRole('button',{name:'Открыть',exact:true}).click()
      await reader.locator('h1').waitFor()
      await button('Назад').click()
      await reader.waitFor({state:'detached'})
      await page.locator('.feed').getByText('Открыть', {exact:true}).waitFor()
      await page.goto(url + '/Example/notes/' + encodeURIComponent(title))
      await reader.locator('h1').waitFor()
      await page.reload()
      await reader.locator('h1').waitFor()
      assert.deepEqual(errors, [])
      await page.close()
      console.log(width, 'chat styles, source, search, documents, image, back, deep link, reload, SHA-256 OK')
    }
  } finally {
    await browser.close()
    runtime.shutdown()
    server.close()
    fs.rmSync(root,{recursive:true,force:true})
  }
}
main().catch(e => { console.error(e); process.exitCode = 1 })
