// Run from app/ after npm run build with playwright-core and local Chrome.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')

async function test(browser, width) {
  const page = await browser.newPage({ locale: 'ru-RU',
    viewport: { width, height: 900 }, hasTouch: true, isMobile: width < 768,
    timezoneId: 'Europe/Minsk', locale: 'ru-RU', serviceWorkers: 'block',
    permissions: ['clipboard-read','clipboard-write'],
  })
  page.setDefaultTimeout(4500)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const agent = { id: 'codex', name: 'Codex', product: 'Codex', modes: [{ id: 'default', title: 'С запросами' }] }
  const projects = ['Атлас','Маяк','Лира'].map(id => ({ id, name: id, path: id }))
  const chats = ['Проверка сборки', 'Расписание релиза','Настройки меню'].map((title,i) => ({
    id: String(i), projectId: 'Атлас', agent, title, updatedAt: new Date(Date.now()-i*60000).toISOString(),
    status: 'idle', unread: false, permissionMode: 'default', pendingPermissions: [],
    lastPreview: ['Все проверки пройдены','План на пятницу','Обновил подписи'][i],
  }))
  const texts = [
    'Проверь сборку.\nСм. (https://example.org/a_(b)), http://localhost:8787/#/chat/0.',
    '**Все проверки пройдены.**\n\n- Клиент и сервер собраны.\n- Тесты прошли без ошибок.\n- На телефоне текст помещается в пузыре.',
    'Спасибо! <b>Текст</b> javascript:alert(1) ftp://example.org',
    'Готово.',
  ]
  const entries = texts.map((text,i) => ({
    kind: i%2 ? 'assistant' : 'user', text, seq: i+1, at:'2026-12-15T11:0'+i+':41.000Z',
  }))
  let socket
  await page.routeWebSocket('**/*', ws => {
    socket = ws
    ws.onMessage(() => ws.send(JSON.stringify({ type: 'hello', serverTime: new Date().toISOString() })))
  })
  await page.route('**/*', route => {
    const name = new URL(route.request().url()).pathname
    if (!name.startsWith('/api/')) return route.fulfill({ path: path.join(__dirname, '../dist', name === '/' ? 'index.html' : name.slice(1)) })
    const fixtures = {
      '/api/projects': projects, '/api/chats': chats, '/api/chats/0': chats[0],
      '/api/chats/0/entries': entries, '/api/settings/tools': { codexImagePreviews: true },
    }
    return route.fulfill({ json: fixtures[name] ?? agent })
  })
  await page.addInitScript(() => {
    localStorage.setItem('remotellm.token', 'test')
    sessionStorage.setItem('remotellm.home.project', 'Атлас')
  })
  await page.goto('http://localhost:38941/#/chat/0')
  await page.bringToFront()
  const rows = page.locator('.message-line')
  await rows.nth(3).waitFor()
  const links = rows.first().locator('.bubble--me a')
  assert.deepEqual(await links.allTextContents(), ['https://example.org/a_(b)', 'http://localhost:8787/#/chat/0'])
  for (const link of await links.all()) {
    assert.equal(await link.getAttribute('href'), await link.textContent())
    assert.equal(await link.getAttribute('target'), '_blank')
    assert.equal(await link.getAttribute('rel'), 'noopener noreferrer')
  }
  assert.equal(await rows.nth(2).locator('.bubble--me > *').count(), 0)
  await page.waitForTimeout(300)
  for (let i=0;i<texts.length;i++) {
    const row=rows.nth(i), button=row.locator('.message-copy')
    assert.equal(await row.locator('time').innerText(),'14:0'+i)
    const [bubble,time,copy]=await Promise.all(['.bubble','time','.message-copy'].map(s=>row.locator(s).boundingBox()))
    const mid=r=>r.y+r.height/2
    assert.equal(copy.width,copy.height,'round copy button')
    assert.equal(await button.evaluate(el=>getComputedStyle(el).borderRadius),'50%')
    if(width>=768) await button.hover()
    assert.ok(Math.abs(time.x+time.width/2-copy.x-copy.width/2)<1, 'same axis')
    assert.ok(time.y>=bubble.y-1 && mid(time)<=mid(bubble)+1)
    if (bubble.height>=82) assert.ok(Math.abs(mid(bubble)-mid(time))<1)
    assert.ok(time.y+time.height<=copy.y, 'clock above copy button')
    assert.ok(Math.abs(bubble.y+bubble.height-copy.y-copy.height)<1)
    for(const box of [copy,time]){
      assert.ok(i%2 ? box.x>=bubble.x+bubble.width-1 : box.x+box.width<=bubble.x+1)
      assert.ok(box.x>=0 && box.x+box.width<=width)
    }
    if(width<768) await button.tap()
    else if(i===2) await button.press('Enter')
    else await button.click()
    await row.locator('[data-state=success]').waitFor()
    const done=await button.boundingBox()
    assert.equal(done.width,done.height,'round success button')
    assert.equal((await page.evaluate(()=>navigator.clipboard.readText())).replaceAll('\r\n','\n'),texts[i])
  }
  assert.ok(await page.evaluate(()=>document.querySelector('.chat-body .scroll').scrollWidth<=document.querySelector('.chat-body .scroll').clientWidth))
  await page.waitForTimeout(1600)
  assert.equal(await page.locator('.message-copy[data-state]').count(),0)
  const delta='Ответ ещё формируется.'
  socket.send(JSON.stringify({type:'delta',text:delta,chatId:'0'}))
  await rows.nth(4).locator('.message-copy').click()
  assert.equal(await rows.nth(4).locator('time').count(),0)
  await rows.nth(4).locator('[data-state=success]').waitFor()
  assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),delta)
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:undefined}))
  await rows.first().locator('.message-copy').click()
  await rows.first().getByText('Не удалось скопировать').waitFor()
  const columns = ['Компонент', 'Исполнитель', 'Подготовлено', 'Согласовано', 'Публикация']
  const table = ['| ' + columns.join(' | ') + ' |', '|---'.repeat(columns.length) + '|',
    '| Навигация | Дизайнер | Понедельник | Среда | Пятница |'].join('\n')
  socket.send(JSON.stringify({type:'entry',chatId:'0',entry:{kind:'assistant',seq:5,at:new Date().toISOString(),text:table}}))
  const wrap = page.locator('.table-wrap')
  await wrap.waitFor()
  const moved = await wrap.evaluate(el => {
    el.scrollLeft = el.scrollWidth
    return el.scrollLeft
  })
  if (width <= 390) assert.ok(moved > 0, 'wide table scrolls locally')
  assert.equal(await wrap.locator('th').last().innerText(), columns.at(-1))
  assert.ok(await page.locator('.chat-body .scroll').evaluate(el => el.scrollWidth <= el.clientWidth))
  assert.deepEqual(errors,[])
  console.log('Passed: local time, geometry, clipboard, streaming and failure at',width)
  await page.close()
}
;(async()=>{
 const b=await chromium.launch({channel:'chrome'})
 try{for(const width of [320,390,768,1440])await test(b,width)}finally{await b.close()}
})()
