// Run with Chrome and playwright-core after building the app. No external traffic.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')

async function test(browser, width, engine, lang) {
  const page = await browser.newPage({ locale:lang, hasTouch:width<768, viewport:{ width,height:820 }, serviceWorkers:'block' })
  page.setDefaultTimeout(5500)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const agent = { id:engine, name:engine==='claude'?'Claude':'Codex', product:engine, modes:[{id:'default',title:'Default'}] }
  const at = new Date().toISOString()
  const chat = {id:'c', projectId:'p', agent, title:'Weekly plan', status:'idle', permissionMode:'default', pendingPermissions:[], updatedAt:at}
  const entries = Array.from({length:50},(_,i)=>({kind:'assistant',text:'Note '+i+' on the weekly plan.',at,seq:i+1}))
  const data = {'/api/chats':[chat],'/api/projects':[{id:'p',name:'Demo',path:'demo'}],'/api/chats/c':chat,
    '/api/chats/c/entries':entries,'/api/agent':agent,'/api/agents':[agent],'/api/models':[],'/api/settings/tools':{}}
  let socket, posts=0
  function append(item) {
    const entry={...item,at,seq:entries.length+1}
    entries.push(entry)
    socket.send(JSON.stringify({type:'entry',chatId:'c',entry}))
  }
  await page.routeWebSocket('**/*',ws=>{socket=ws;ws.onMessage(()=>ws.send(JSON.stringify({type:'hello'})))})
  await page.route('**/*',route=>{
    const url=new URL(route.request().url()), name=url.pathname
    assert.equal(url.origin,'http://localhost:38941')
    if(name.endsWith('/messages')){
      const {text,sendId}=route.request().postDataJSON()
      posts++
      append({kind:'user',text,sendId})
      return route.fulfill({status:202,json:{ok:true}})
    }
    if(name.startsWith('/api/')) return route.fulfill({json:data[name]??{}})
    return route.fulfill({path:path.join(process.env.DIST||path.resolve(__dirname,'../dist'),name==='/'?'index.html':name.slice(1))})
  })
  await page.addInitScript(()=>localStorage.setItem('remotellm.token','test'))
  const home='http://localhost:38941/'
  const ru=lang.startsWith('ru')
  const field=page.locator('.composer__input')
  const feed=page.locator('.chat-body .scroll')
  const top=()=>feed.evaluate(el=>el.scrollTop)
  const gap=()=>feed.evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight)
  async function settings(){
    await page.goto(home+'?open='+posts+'#/')
    await page.locator(width>=1200?'.rail-tools [title="'+(ru?'Ещё':'More')+'"]':'.home__menu').click()
    await page.getByRole('button',{name:ru?'Настройки':'Settings',exact:true}).filter({visible:true}).last().click()
    const group=page.getByRole('radiogroup',{name:ru?'Прокрутка чата':'Chat scrolling',exact:true})
    await group.waitFor()
    return group.getByRole('radio')
  }
  async function send(stay,keys){
    await page.goto(home+'?test='+posts+'#/chat/c')
    await page.locator('.feed .bubble').last().waitFor()
    await page.waitForTimeout(200)
    assert.ok(await gap()<2)
    await feed.evaluate(el=>el.scrollTop=219)
    await page.locator('.jump').waitFor()
    const start=await top()
    assert.ok(start>0 && await gap()>500)
    await field.click()
    await page.setViewportSize({width,height:600})
    await page.waitForTimeout(180)
    if(stay)assert.ok(Math.abs(await top()-start)<=1,'focus and keyboard')
    await field.fill('One\nTwo\nThree')
    await page.waitForTimeout(160)
    if(stay)assert.ok(Math.abs(await top()-start)<=1,'multiline draft')
    const sent=page.waitForRequest(r=>r.url().endsWith('/messages'))
    if(keys)await field.press('Control+Enter')
    else await page.locator('.composer__send').click()
    await sent
    await page.waitForFunction(()=>document.querySelector('.composer__input').value==='')
    append({kind:'assistant',text:'Reply. '.repeat(60)})
    await page.waitForTimeout(200)
    if(stay){
      assert.ok(Math.abs(await top()-start)<=1,'send and reply')
      await page.setViewportSize({width,height:820})
      await page.waitForTimeout(180)
      assert.ok(Math.abs(await top()-start)<=1,'keyboard closed')
      await page.locator('.jump').click()
      await page.locator('.jump').waitFor({state:'hidden'})
      await page.waitForFunction(()=>{
        const el=document.querySelector('.chat-body .scroll')
        return el.scrollHeight-el.scrollTop-el.clientHeight<2
      })
    }
    assert.ok(await gap()<2)
    append({kind:'assistant',text:'At the bottom. '.repeat(60)})
    await page.waitForTimeout(180)
    assert.ok(await gap()<2,'following resumes')
    await page.setViewportSize({width,height:820})
  }
  await send(false,false)
  let options=await settings()
  assert.equal(await options.count(),2)
  assert.equal(await options.first().getAttribute('aria-checked'),'true')
  await options.last().click()
  await send(true,true)
  await send(true,false)
  options=await settings()
  assert.equal(await options.last().getAttribute('aria-checked'),'true')
  await options.first().click()
  await send(false,true)
  assert.deepEqual(errors,[])
  assert.equal(posts,4)
  console.log(engine,width,lang,'default, history, keyboard, send, jump, persistence OK')
  await page.close()
}
;(async()=>{
  const browser=await chromium.launch({channel:'chrome'})
  try{await Promise.all([[320,'claude','ru-RU'],[390,'codex','ru-RU'],[1440,'claude','en-US']].map(args=>test(browser,...args)))}
  finally{await browser.close()}
})().catch(err=>{console.error(err);process.exitCode=1})
