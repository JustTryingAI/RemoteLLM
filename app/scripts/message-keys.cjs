// Run after the app build with Chrome and playwright-core. All API responses are local fixtures.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')

async function test(browser, engine, width, touch) {
  // touch — телефон (pointer: coarse): без выбора Enter переносит строку. На компьютере — отправляет.
  const page = await browser.newPage({viewport:{width,height:844},serviceWorkers:'block',hasTouch:touch,isMobile:touch})
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', err => errors.push(err.message))
  const agent = { id:engine, name:engine==='codex'?'Codex':'Claude', product:engine, modes:[{id:'default',title:'С запросами'}] }
  const projects = ['Атлас','Маяк'].map((name,i)=>({name,id:'p'+i,path:'demo'+i}))
  const chat = {id:'a', projectId:'p0', agent, title:'План на неделю', status:'idle', permissionMode:'default',
    updatedAt:new Date().toISOString(), pendingPermissions:[]}
  const chats = [chat]
  const fixtures = {
    '/api/chats':chats, '/api/projects':projects, '/api/agent':agent, '/api/models':[],
    '/api/chats/a':chat, '/api/chats/a/entries':[], '/api/settings/tools':{codexImagePreviews:true,codexImageScope:'current'},
  }
  let socket
  await page.routeWebSocket('**/*', ws => {
    socket = ws
    ws.onMessage(() => ws.send(JSON.stringify({type:'hello'})))
  })
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    assert.equal(url.origin,'http://localhost:38941')
    const name = url.pathname
    if (name.startsWith('/api/')) return route.fulfill({ json:fixtures[name] ?? {} })
    return route.fulfill({path:path.join(__dirname,'../dist',name==='/'?'index.html':name.slice(1))})
  })
  await page.addInitScript(()=>localStorage.setItem('remotellm.token','test'))
  const home = 'http://localhost:38941/#/'
  async function settings() {
    await page.goto(home)
    await page.locator(width >= 1200 ? '.rail-tools [title="Ещё"]' : '.home__menu').click()
    await page.getByRole('dialog',{name:'Ещё'}).getByRole('button',{name:'Настройки',exact:true}).click()
  }
  const sent = []
  await page.route('**/api/chats',route=>{
    if (route.request().method() !== 'POST') return route.fallback()
    const next = {...chat, id:'created'+sent.length}
    fixtures['/api/chats/'+next.id] = next
    fixtures['/api/chats/'+next.id+'/entries'] = []
    return route.fulfill({json:next})
  })
  await page.route('**/api/chats/*/messages',route=>{
    sent.push(route.request().postDataJSON().text)
    return route.fulfill({json:{ok:true}})
  })
  const field = page.locator('textarea').first()
  async function check(route,classic) {
    await page.goto(home+route)
    await field.waitFor()
    await page.waitForFunction(()=>!document.querySelector('textarea').disabled)
    const n=sent.length
    const text='Проверь макет '+n
    await field.fill(text)
    for (const props of [{isComposing:true},{keyCode:229},{repeat:true}]) {
      await field.evaluate((el,p)=>el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true,...p})),props)
    }
    await field.press(classic?'Shift+Enter':'Enter')
    assert.equal(await field.inputValue(), text+'\n')
    assert.equal(sent.length,n)
    await field.pressSequentially('OK')
    const response=page.waitForResponse(r=>r.url().endsWith('/messages'))
    await field.press(classic?'Enter':'Control+Enter')
    await response
    await page.waitForURL(home+(route==='chat/a'?route:'chat/created'+n))
    await page.waitForFunction(()=>document.querySelector('textarea')?.value==='')
    assert.deepEqual(sent.slice(n),[text+'\nOK'])
  }
  const byDefault = !touch
  await check('chat/a',byDefault)
  await check('new/p0',byDefault)
  await settings()
  const option = classic => page.getByRole('radio',{name:classic?/^Enter — отправить/:/^Enter — новая строка/})
  assert.equal(await option(byDefault).getAttribute('aria-checked'),'true')
  await option(!byDefault).click()
  await page.reload()
  await page.locator('.conn--online').first().waitFor({state:'attached'})
  await check('chat/a',!byDefault)
  await check('new/p0',!byDefault)
  await settings()
  await option(byDefault).click()
  await page.reload()
  await page.locator('.conn--online').first().waitFor({state:'attached'})
  await check('chat/a',byDefault)
  assert.deepEqual(errors,[])
  console.log(engine,width,touch?'touch':'mouse','OK')
  await page.close()
}
;(async()=>{
  const browser = await chromium.launch({channel:'chrome'})
  try {
    for (const [engine,width,touch] of [['codex',390,true],['claude',320,true],['claude',1280,false],['codex',1440,false]]) {
      await test(browser,engine,width,touch)
    }
  } finally { await browser.close() }
})().catch(err=>{console.error(err);process.exitCode=1})
