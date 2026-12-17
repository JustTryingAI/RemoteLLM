// Run from app/ after npm run build with playwright-core and local Chrome.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')

async function test(browser, width, engine) {
  const page = await browser.newPage({ locale: 'ru-RU',
    viewport: { width, height: 844 }, isMobile: width < 768, hasTouch: true,
    serviceWorkers: 'block', colorScheme: engine === 'codex' ? 'dark' : 'light',
  })
  page.setDefaultTimeout(4000)
  const errors = [], patches = []
  page.on('pageerror', e => errors.push(e.message))
  const agent = { id: engine, name: engine === 'codex' ? 'Codex' : 'Claude', product: engine,
    modes: [{ id: 'default', title: 'С запросами' }] }
  const projects = [{id:'demo', name:'Атлас', path:'demo'}]
  const chat = {id:'0', projectId:'demo', title:'Проверка сборки', status:'idle', agent, updatedAt:new Date().toISOString(),
    permissionMode:'default', pendingPermissions:[], modelChoice:'full', effort:'high'}
  const model = engine === 'codex' ? 'GPT-6.3 Astra' : 'Opus 5.5'
  const supported = engine === 'codex' ? ['low','medium','high','xhigh'] : ['low','medium','high','xhigh','max']
  const models = [
    {value:'default', displayName:agent.name, description:engine === 'codex' ? '' : 'Настройки агента', effortLevels:supported},
    {value:'full', displayName:model, supportsFast:true, description:'Для сложных задач', effortLevels:supported},
    {value:'short', displayName:'Mini', description:'Быстрые ответы', effortLevels:['low','medium']},
    {value:'fixed', displayName:'Lite', description:'   ', effortLevels:[]},
    {value:'single', displayName:'Pro', description:'Один уровень', effortLevels:['high']},
  ]
  models.push(...Array.from({ length: 12 }, (_, i) => ({
    value: 'extra-' + i, displayName: 'Model ' + i,
    description: 'Дополнительная модель для проверки прокрутки', effortLevels: supported,
  })))
  await page.routeWebSocket('**/*', ws=>ws.onMessage(()=>ws.send(JSON.stringify({type:'hello',serverTime:new Date().toISOString()}))))
  await page.route('**/*', route=>{
    const req = route.request(), name = new URL(req.url()).pathname
    if(!name.startsWith('/api/')) return route.fulfill({ path:path.join(__dirname,'../dist',name==='/'?'index.html':name.slice(1)) })
    if(req.method()==='PATCH'){
      const patch=req.postDataJSON()
      patches.push(patch)
      chat.fast=patch.fast
      chat.effort=patch.effort
      chat.modelChoice=patch.model
    }
    const fixtures={'/api/projects':projects,'/api/chats':[chat],'/api/chats/0':chat,'/api/chats/0/entries':[],
      '/api/models':models,'/api/settings/tools':{codexImagePreviews:true}}
    return route.fulfill({json:fixtures[name]??agent})
  })
  await page.addInitScript(()=>{
    localStorage.setItem('remotellm.token','test')
    localStorage.setItem('remotellm.theme','system')
  })
  await page.goto('http://localhost:38941/#/chat/0')
  const open = async()=>{
    await page.getByRole('button',{name:'Меню чата'}).click()
    await page.locator('.sheet').getByRole('button',{name:/^Модель/}).click()
    await page.locator('.effort').waitFor()
    await page.waitForTimeout(430)
  }
  await open()
  const slider=page.getByRole('slider',{name:'Уровень рассуждений'})
  const selected=()=>slider.getAttribute('aria-valuetext')
  const pick=async label=>page.getByRole('radio',{name:new RegExp(label)}).click()
  assert.equal(await selected(),'Высокое')
  const rect=await slider.boundingBox()
  const list=await page.locator('.choice-list').boundingBox()
  const card = await page.locator('.choice-list [role=radio]').first().boundingBox()
  assert.ok(rect.width>=card.width-1 && rect.height>=48 && rect.y+rect.height<=list.y)
  assert.equal(await page.locator('.effort__ticks span').count(),supported.length+1)
  assert.ok(await page.locator('.sheet__body').evaluate(el=>el.scrollWidth===el.clientWidth))
  const bolt=page.getByRole('button',{name:'Ускорение Fast'})
  if(engine==='codex'){
    assert.equal(await bolt.getAttribute('aria-pressed'),'false')
    await bolt.tap()
    assert.equal(await bolt.getAttribute('aria-pressed'),'true')
    assert.equal(await selected(),'Высокое')
    assert.match(await page.locator('#fast-note').innerText(),/повышенный расход/)
    assert.equal(patches.length,0)
  }else assert.equal(await bolt.count(),0)
  const choices = page.locator('.choice-list [role=radio]')
  for (const index of [0, 1, 3]) {
    const row = choices.nth(index)
    const compact = index === 3 || (index === 0 && engine === 'codex')
    const box = await row.boundingBox()
    assert.equal(await row.locator('.choice__hint').count(), compact ? 0 : 1)
    if (compact) {
      assert.equal(box.height, 48)
      for (const part of ['.choice__title', '.choice__radio']) {
        const bounds = await row.locator(part).boundingBox()
        assert.ok(Math.abs(bounds.y + bounds.height / 2 - box.y - box.height / 2) < 1)
      }
    } else assert.ok(box.height >= 72)
  }
  // A scrollbar over the slider or footer would cover the last stop or Apply.
  const body = page.locator('.sheet__body')
  const options = page.locator('.choice-list')
  const apply = page.locator('.sheet__actions')
  assert.ok(await options.evaluate(el => el.scrollHeight > el.clientHeight))
  assert.ok(await body.evaluate(el => el.scrollHeight <= el.clientHeight + 1))
  assert.ok(await options.evaluate(el => {
    const right = el.getBoundingClientRect().left + el.clientWidth
    return [...el.children].every(row => row.getBoundingClientRect().right <= right - 12)
  }))
  const bottom = await apply.boundingBox()
  assert.ok(list.y + list.height <= bottom.y)
  await options.evaluate(el => { el.scrollTop = el.scrollHeight })
  const last = await choices.last().boundingBox()
  assert.ok(last.y + last.height <= list.y + list.height + 1)
  assert.deepEqual(await slider.boundingBox(), rect)
  assert.deepEqual(await apply.boundingBox(), bottom)
  await options.evaluate(el => { el.scrollTop = 0 })
  // CAPTURE
  for(let i=0;i<=supported.length;i++){
    await page.touchscreen.tap(rect.x+24+(rect.width-48)*i/supported.length,rect.y+rect.height/2)
    assert.equal(await slider.inputValue(),String(i))
  }
  await page.mouse.move(rect.x+rect.width-24,rect.y+rect.height/2)
  await page.mouse.down()
  await page.mouse.move(rect.x+24,rect.y+rect.height/2,{steps:10})
  await page.mouse.up()
  assert.equal(await selected(),'По умолчанию')
  await slider.press('Home')
  assert.equal(await selected(),'По умолчанию')
  await slider.press('ArrowRight')
  assert.equal(await selected(),'Низкое')
  await pick('Mini')
  assert.equal(await bolt.count(),0)
  assert.equal(await selected(),'Низкое')
  await pick(model)
  await slider.press('End')
  await pick('Mini')
  assert.equal(await selected(),'По умолчанию')
  await pick('Lite')
  assert.equal(await slider.count(),0)
  await pick('Pro')
  assert.equal(await slider.getAttribute('max'),'1')
  await page.getByRole('button',{name:'Отмена',exact:true}).click()
  await page.locator('.sheet').waitFor({state:'hidden'})
  assert.equal(patches.length,0)
  await open()
  if(engine==='codex'){
    assert.equal(await bolt.getAttribute('aria-pressed'),'false')
    await bolt.click()
  }
  await slider.press('ArrowLeft')
  await page.getByRole('button',{name:'Применить',exact:true}).click()
  await page.locator('.sheet').waitFor({state:'hidden'})
  assert.deepEqual(patches,[{model:'full',effort:'medium',...(engine==='codex'?{fast:true}:{})}])
  if(engine==='codex'){
    await open()
    assert.equal(await bolt.getAttribute('aria-pressed'),'true')
    await bolt.click()
    await page.getByRole('button',{name:'Применить',exact:true}).click()
    await page.locator('.sheet').waitFor({state:'hidden'})
    assert.deepEqual(patches[1],{model:'full',effort:'medium',fast:false})
  }
  await page.goto('http://localhost:38941/#/new/demo')
  await page.locator('.select-row[aria-label^="Модель"]').click()
  if (engine === 'claude') assert.equal(await bolt.count(), 0)
  await slider.press('Home')
  await page.getByRole('button',{name:'Применить',exact:true}).click()
  await page.locator('.sheet').waitFor({state:'hidden'})
  assert.equal(patches.length,engine==='codex'?2:1)
  assert.deepEqual(errors,[])
  console.log('Passed',engine,width,rect.width,rect.height)
  await page.close()
}
;(async()=>{
 const b=await chromium.launch({channel:'chrome',ignoreDefaultArgs:['--hide-scrollbars']})
 try{for(const width of [390,320,768,1440])await test(b,width,width===320||width===1440?'claude':'codex')}finally{await b.close()}
})()
