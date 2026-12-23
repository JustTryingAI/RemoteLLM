// Run after the app build with Chrome and playwright-core. All API responses are local fixtures.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')

async function test(browser, engine, width) {
  const page = await browser.newPage({ locale: 'ru-RU', viewport:{width,height:844},serviceWorkers:'block'})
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
    await page.locator('.menu__item').filter({hasText:'Индикаторы'}).click()
  }
  const busy = {...chat,id:'b',projectId:'p1',status:'working',title:'Собрать приложение'}
  const done = {...busy,id:'c',status:'idle',unread:true,title:'Обновить документацию'}
  const asking = {...busy,id:'d',status:'waiting',title:'Запрос разрешения'}
  // На широком экране выбор проекта сразу открывает его первый чат.
  Object.assign(fixtures, {'/api/chats/d':asking,'/api/chats/d/entries':[]})
  chats.push(busy, done, asking,
    {...chat,id:'e',archived:true,status:'working',title:'Архив'})
  await page.goto(home)
  const beacon = page.getByRole('button',{name:/Показать чаты проекта Маяк/})
  const atlas = page.getByRole('button',{name:/Показать чаты проекта Атлас/})
  const signals = beacon.locator('.project-signal')
  await signals.nth(2).waitFor()
  assert.equal(await atlas.locator('.project-signal').count(),0)
  assert.match(await beacon.getAttribute('aria-label'), /Агент работает/)
  await atlas.click()
  assert.equal(await page.locator('.chip__count').count(),0)
  assert.equal(await signals.count(),3)
  if (width < 768) await page.getByLabel('Поиск',{exact:true}).click()
  await page.locator('input[placeholder="Поиск по чатам"]:visible').fill('План')
  assert.equal(await signals.count(),3)
  socket.send(JSON.stringify({ type:'chat', chat:{...done,unread:false} }))
  await beacon.locator('.project-signal--done').waitFor({state:'detached'})
  assert.equal(await signals.count(),2)
  const row = page.locator('.chat-row[href$="/c"]')
  await beacon.click()
  await page.locator('input[placeholder="Поиск по чатам"]:visible').fill('')
  socket.send(JSON.stringify({ type:'chat', chat:{...done,asks:true} }))
  await row.locator('.counter--waiting').waitFor()
  assert.equal(await row.locator('.counter--waiting').innerText(),'?')
  assert.match(await row.getAttribute('aria-label'), /Агент задал вопрос/)
  assert.equal(await beacon.locator('.project-signal--done').count(),0)
  if (process.env.SHOT) await page.screenshot({path:path.join(process.env.SHOT,`asks-${engine}-${width}.png`)})
  socket.send(JSON.stringify({ type:'chat', chat:{...done,unread:false,asks:true} }))
  await row.locator('.counter').waitFor({state:'detached'})
  await settings()
  const toggle = page.getByRole('switch',{name:'Индикаторы состояния проектов'})
  await page.getByRole('button',{name:'Что означают цвета'}).click()
  await page.locator('#indicator-legend .project-legend').waitFor()
  await toggle.click()
  await page.reload()
  await beacon.waitFor()
  assert.equal(await signals.count(),0)
  await settings()
  assert.equal(await toggle.getAttribute('aria-checked'),'false')
  await toggle.click()
  await page.emulateMedia({reducedMotion:'reduce'})
  await page.reload()
  await signals.nth(2).waitFor()
  assert.equal(await signals.first().evaluate(el=>el.getAnimations({subtree:true}).length),0)
  assert.deepEqual(errors,[])
  console.log(engine,width,'OK')
  await page.close()
}
;(async()=>{
  const browser = await chromium.launch({channel:'chrome'})
  try {
    for (const [engine,width] of [['codex',390],['claude',320],['claude',1280],['codex',1440]]) {
      await test(browser,engine,width)
    }
  } finally { await browser.close() }
})().catch(err=>{console.error(err);process.exitCode=1})
