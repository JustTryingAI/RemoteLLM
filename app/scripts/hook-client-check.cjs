const fs = require('node:fs')
const path = require('node:path')
const { once } = require('node:events')
const { createServer } = require('node:http')
const assert = require('node:assert/strict')
const wait = ms => new Promise(resolve=>setTimeout(resolve,ms))
// Run from the repository root on Windows after building server and app.
// Requires local Codex CLI, Claude Agent SDK, Chrome and playwright-core.
const {spawn}=require('node:child_process')
const {chromium}=require('playwright-core')
assert.equal(process.platform,'win32')
const root = fs.mkdtempSync(path.resolve(process.env.HOOK_TEST_PARENT || '..','hook-check-').replace(/^[a-z]:/,d=>d.toUpperCase()))
const dir = name => { const p=path.join(root,name); fs.mkdirSync(p,{recursive:true}); return p }
const project = dir('demo')
const other = dir('other')
const codex = dir('codex-home')
const claude = dir('claude-home')
const lower = p=>p[0].toLowerCase()+p.slice(1)
const json = (file,data)=>fs.writeFileSync(file, JSON.stringify(data))
for(const key of Object.keys(process.env)) if(/^(ANTHROPIC|OPENAI|CLAUDE|CODEX|REMOTELLM)/i.test(key)) delete process.env[key]
const browserEnv={...process.env}
Object.assign(process.env,{CODEX_HOME:codex,CLAUDE_CONFIG_DIR:claude,HOME:dir('user'),USERPROFILE:dir('user'),
  ANTHROPIC_AUTH_TOKEN:'local-test',DISABLE_TELEMETRY:'1',DISABLE_AUTOUPDATER:'1'})
const trace=path.join(root,'trace.jsonl')
const records=()=>fs.existsSync(trace)?fs.readFileSync(trace,'utf8').trim().split('\n').map(JSON.parse):[]
const hook=(agent,rev)=>({type:'command',command:'node record.cjs '+agent+' '+rev})
const setCodex=(cwd,rev)=>json(path.join(cwd,'.codex','hooks.json'),{hooks:{UserPromptSubmit:[{hooks:[hook('codex',rev)]}]}})
for (const cwd of [project,other]){
  for(const name of ['.git','.claude','.codex'])fs.mkdirSync(path.join(cwd,name))
  fs.writeFileSync(path.join(cwd,'record.cjs'),`
const fs=require('node:fs')
const input=JSON.parse(fs.readFileSync(0,'utf8'))
fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify({
  agent:process.argv[2],rev:process.argv[3],cwd:process.cwd(),input:input.cwd,event:input.hook_event_name
})+'\\n')
console.error('test: stop before inference')
process.exitCode=2`)
  json(path.join(cwd,'.claude','settings.json'),{hooks:{UserPromptSubmit:[{hooks:[hook('claude','original')]}]}})
  setCodex(cwd,'v1')
}
let toolStep=0
const backend=createServer((req,res)=>{
  req.resume()
  if(!toolStep || !req.url.endsWith('/responses')){
    res.writeHead(400,{'content-type':'application/json'})
    return res.end('{"type":"error","error":{"type":"invalid_request_error","message":"local fixture"}}')
  }
  res.writeHead(200,{'content-type':'text/event-stream'})
  const emit=(type,props)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...props})+'\n\n')
  const id='fixture_'+toolStep
  const item=toolStep++===1
    ? {type:'function_call',name:'view_image',call_id:'test_call',id:'fc_1',arguments:JSON.stringify({path:path.join(project,'icon.png')})}
    : {type:'message',role:'assistant',id:'msg_1',content:[{type:'output_text',text:'OK'}]}
  emit('response.created',{response:{id,status:'in_progress',output:[]}})
  emit('response.output_item.added',{output_index:0,item})
  emit('response.output_item.done',{output_index:0,item})
  emit('response.completed',{response:{id,status:'completed',output:[item]}})
  res.end()
})
async function run(){
  backend.listen(0,'127.0.0.1')
  await once(backend,'listening')
  const base='http://127.0.0.1:'+backend.address().port
  json(path.join(claude,'settings.json'),{env:{ANTHROPIC_BASE_URL:base,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'}})
  json(path.join(claude,'.claude.json'),{hasCompletedOnboarding:true,projects:{[project]:{hasTrustDialogAccepted:true}}})
  fs.writeFileSync(path.join(codex,'config.toml'),`model_provider="fixture"
model="gpt-5"
[model_providers.fixture]
name="Fixture"
base_url="${base}/v1"
wire_api="responses"
request_max_retries=0
stream_max_retries=0
`+[project,other].map(p=>"[projects.'"+p+"']\ntrust_level='trusted'\n").join(''))
  const {loadConfig}=await import('../../server/dist/src/config.js')
  const {Store}=await import('../../server/dist/src/store.js')
  const {Media}=await import('../../server/dist/src/media.js')
  const {Runtime}=await import('../../server/dist/src/runtime.js')
  const {engineCwd}=await import('../../server/dist/src/projects.js')
  const {launch}=await import('../../server/dist/src/engines/codex/rpc.js')
  const {projectHooks}=await import('../../server/dist/src/engines/codex/hooks.js')
  const cfg=loadConfig(path.join(root,'config.json'))
  const spec={id:'a',name:'Test',path:project}
  cfg.projects=cfg.configuredProjects=[spec,{id:'b',name:'Other',path:other}]
  cfg.autoProjectRoots=[]
  cfg.imageRoots=[]
  cfg.dataDir=dir('data')
  cfg.defaultPermissionMode='default'
  const store=new Store(cfg.dataDir,{onChat(){},onEntry(){}})
  const media=new Media(cfg.dataDir)
  async function turn(agent,expected){
    cfg.engine=agent
    const runtime=new Runtime(cfg,store,media,()=>{})
    const chat=runtime.createChat('a','Check')
    const n=records().length
    try{
      await runtime.send(chat.id,'Local hook test',[])
      for(let i=0;i<180;i++){
        if(!['working','waiting'].includes(chat.status))break
        await wait(100)
      }
      assert.ok(store.entries(chat.id).some(e=>e.kind==='result'))
      if(agent==='codex'){
        const expectedCwd=engineCwd(spec,'codex')
        assert.equal(runtime.hookCwd(chat),expectedCwd)
        const original=spec.windowsDriveCase
        spec.windowsDriveCase={codex:expectedCwd===project?'lower':'upper'}
        assert.equal(runtime.hookCwd(chat),expectedCwd)
        spec.windowsDriveCase=original
      }
      const fired=records().slice(n)
      console.log(agent,'session',engineCwd(spec,agent)[0],fired.map(x=>[x.rev,x.event,x.cwd[0],x.input?.[0]]))
      if(expected){
        assert.equal(fired.length,1)
        assert.equal(fired[0].agent,agent)
        assert.equal(fired[0].event,expected==='post'?'PostToolUse':'UserPromptSubmit')
        assert.equal(fired[0].rev,expected)
        if(expected==='post')assert.ok(store.entries(chat.id).some(e=>e.kind==='tool_use'&&e.name==='ImageView'))
      }else assert.equal(fired.length,0)
    }finally{runtime.shutdown();await wait(450)}
  }
  await turn('claude','original')
  const settings=fs.readFileSync(path.join(project,'.claude','settings.json'),'utf8')
  const [first]=await projectHooks(launch,project)
  assert.ok(first&&!first.trusted)
  const [trusted]=await projectHooks(launch,project,{key:first.key,hash:first.hash,enabled:true})
  const [alt]=await projectHooks(launch,lower(project))
  console.log('same hash',trusted.hash===alt.hash,project[0],trusted.trusted,lower(project)[0],alt.trusted)
  assert.equal(alt.hash,trusted.hash)
  assert.equal(alt.trusted,false)
  assert.equal(trusted.trusted,true)
  await turn('codex','v1')
  // Отдельный процесс меняет доверие, уже открытый диалог видит это между ходами.
  toolStep=2
  const runtime=new Runtime(cfg,store,media,()=>{})
  const chat=runtime.createChat('a','Live')
  const configFile=path.join(codex,'config.toml')
  async function sameChat(expected){
    const count=records().length,seq=chat.lastSeq
    const before=fs.readFileSync(configFile,'utf8')
    const stamp=fs.statSync(configFile).mtimeMs
    await runtime.send(chat.id,'Check live hook',[])
    for(let i=0;i<200&&!store.entries(chat.id,seq).some(e=>e.kind==='result');i++)await wait(100)
    assert.ok(store.entries(chat.id,seq).some(e=>e.kind==='result'&&e.ok))
    assert.equal(records().length-count,expected)
    assert.equal(fs.readFileSync(configFile,'utf8'),before)
    assert.equal(fs.statSync(configFile).mtimeMs,stamp)
  }
  try{
    await sameChat(1)
    const thread=chat.sessionId
    const session=runtime.live.get(chat.id).session
    for(const enabled of [false,true]){
      await projectHooks(launch,project,{key:first.key,hash:first.hash,enabled})
      await sameChat(enabled?1:0)
      assert.equal(chat.sessionId,thread)
      assert.equal(runtime.live.get(chat.id).session,session)
    }
    console.log('Same process and thread: 1 -> 0 -> 1, config unchanged by reload')
  }finally{runtime.shutdown();await wait(500);toolStep=0}
  spec.path=lower(project)
  await turn('codex',null)
  await projectHooks(launch,project,{key:first.key,hash:first.hash,enabled:false})
  await projectHooks(launch,lower(project),{key:alt.key,hash:alt.hash,enabled:true})
  await turn('codex','v1')
  spec.path=project
  spec.windowsDriveCase={codex:'lower'}
  await turn('codex','v1')
  await turn('claude','original')
  assert.equal(fs.readFileSync(path.join(project,'.claude','settings.json'),'utf8'),settings)
  json(path.join(project,'.codex','hooks.json'),{hooks:{
    UserPromptSubmit:[{hooks:[hook('codex','v1')]}],
    PostToolUse:[{hooks:[hook('codex','post')]}]
  }})
  await ui(cfg)
  json(path.join(project,'.codex','hooks.json'),{hooks:{PostToolUse:[{hooks:[hook('codex','post')]}]}})
  const [post]=await projectHooks(launch,lower(project))
  assert.equal(post.trusted,true)
  fs.copyFileSync(path.resolve(__dirname,'../public/icon-192.png'),path.join(project,'icon.png'))
  toolStep=1
  await turn('codex','post')
  assert.ok(toolStep>=2)
  toolStep=0
  await turn('claude','original')
  assert.equal(fs.readFileSync(path.join(project,'.claude','settings.json'),'utf8'),settings)
}
async function ui(cfg){
  const probe=createServer()
  probe.listen(0,'127.0.0.1')
  await once(probe,'listening')
  cfg.port=probe.address().port
  await new Promise(resolve=>probe.close(resolve))
  cfg.engine='codex'
  const config=path.join(root,'ui.json')
  json(config,cfg)
  const base='http://127.0.0.1:'+cfg.port
  const headers={authorization:'Bearer '+cfg.token,'content-type':'application/json'}
  async function api(route,body){
    const res=await fetch(base+'/api/'+route,{headers,method:body?'POST':'GET',body:body?JSON.stringify(body):undefined})
    assert.ok(res.ok,route+' '+res.status)
    return res.json()
  }
  let server
  async function stop(){
    if(server?.exitCode===null){
      const ended=once(server,'exit')
      server.kill()
      await ended
    }
  }
  async function restart(){
    await stop()
    server=spawn(process.execPath,[path.resolve(__dirname,'../../server/dist/src/index.js')],{
      env:{...process.env,REMOTELLM_CONFIG:config},windowsHide:true,stdio:'ignore'
    })
    for(let i=0;i<80;i++){
      await wait(100)
      if(server.exitCode!==null)throw Error('test server exited')
      if(await api('health').catch(()=>false))return
    }
    throw Error('server not ready')
  }
  const browser=await chromium.launch({channel:'chrome',env:browserEnv})
  try{
    await restart()
    const chat=await api('chats',{projectId:'a',title:'Проверка'})
    const second=await api('chats',{projectId:'b',title:'Другой проект'})
    const hooks=(id=chat.id)=>api('chats/'+id+'/hooks')
    async function checkExecution(expected){
      const session=await api('chats',{projectId:'a',title:'Execution'})
      const path='chats/'+session.id
      const start=records().length
      await api(path+'/messages',{text:'Run the fixture hook'})
      let entries=[]
      for(let i=0;i<150;i++){
        entries=await api(path+'/entries')
        if(entries.some(e=>e.kind==='result'))break
        await wait(100)
      }
      assert.ok(entries.some(e=>e.kind==='result'))
      assert.equal((await hooks(session.id))[0].cwd,lower(project))
      const fired=records().slice(start)
      assert.deepEqual(fired.map(x=>x.rev),expected?[expected]:[])
      assert.equal(entries.some(e=>e.kind==='hook'&&e.event==='userPromptSubmit'),!!expected)
      console.log('UI -> new session -> actual hook:',expected||'did not execute')
    }
    const page=await browser.newPage({ locale: 'ru-RU', viewport:{width:390,height:844},hasTouch:true})
    page.setDefaultTimeout(15000)
    const errors=[]
    page.on('pageerror',e=>errors.push(e.message))
    await page.addInitScript(tok=>{if(location.protocol==='http:')localStorage.setItem('remotellm.token',tok)},cfg.token)
    const button=name=>page.getByRole('button',{name,exact:true})
    const toggle=name=>page.getByRole('switch',{name,exact:true})
    const item='userPromptSubmit'
    const card='Доверять команде'
    const all='Доверить все'
    async function open(){
      await page.goto(base+'/#/chat/'+chat.id)
      await button('Меню чата').tap()
      await page.getByRole('button',{name:/Хуки проекта/}).tap()
      await toggle(item).waitFor()
      assert.ok((await page.locator('.hook-path').innerText()).includes(lower(project)))
    }
    async function change(name,on){
      const control=toggle(name)
      assert.equal(await control.getAttribute('aria-checked'),String(!on))
      await page.locator('.sheet').evaluate(el=>Promise.all(el.getAnimations().map(anim=>anim.finished)))
      const [request]=await Promise.all([
        page.waitForRequest(r=>r.url().endsWith('/hooks')&&r.method()==='POST'),
        control.tap()
      ])
      const response=await request.response()
      assert.equal(response.status(),200)
      await page.waitForFunction(([name,on])=>[...document.querySelectorAll('[role=switch]')].some(b=>b.ariaLabel===name&&!b.disabled&&b.getAttribute('aria-checked')===String(on)),[name,on])
      const latest=await hooks()
      assert.equal(latest.find(h=>h.event===item).trusted,on)
      if(name===all)assert.ok(latest.every(h=>h.trusted===on&&h.enabled===on))
    }
    await open()
    assert.equal((await hooks())[0].cwd,lower(project))
    assert.equal((await hooks(second.id))[0].trusted,false)
    if(process.env.HOOK_CAPTURE){
      const cdp=await page.context().newCDPSession(page)
      const capture=async name=>{
        await page.waitForTimeout(330)
        const {data}=await cdp.send('Page.captureScreenshot',{format:'webp',quality:90})
        fs.writeFileSync(path.join(process.env.HOOK_CAPTURE,name+'.webp'),Buffer.from(data,'base64'))
      }
      await capture('list')
      await button('Подробнее о хуке '+item).tap()
      await capture('details')
      await button('К списку хуков').tap()
    }
    assert.equal(await toggle(all).getAttribute('aria-checked'),'false')
    await change(all,true)
    await change(item,false)
    await button('Подробнее о хуке '+item).tap()
    assert.ok((await page.locator('.perm__detail').innerText()).includes('record.cjs codex v1'))
    await change(card,true)
    await button('К списку хуков').tap()
    assert.equal(await toggle(all).getAttribute('aria-checked'),'true')
    await page.goto('about:blank')
    await restart()
    await open()
    assert.equal(await toggle(item).getAttribute('aria-checked'),'true')
    console.log('list, card, lower cwd and server restart OK')
    await checkExecution('v1')
    await button('Подробнее о хуке '+item).tap()
    await change(card,false)
    await checkExecution(null)
    await button('К списку хуков').tap()
    await change(item,true)
    await checkExecution('v1')
    await change(all,false)
    await change(all,true)
    await button('Подробнее о хуке '+item).tap()
    setCodex(project,'v2')
    const [conflict]=await Promise.all([
      page.waitForResponse(r=>r.url().endsWith('/hooks')&&r.request().method()==='POST'),toggle(card).tap()
    ])
    assert.equal(conflict.status(),409)
    await page.getByRole('alert').waitFor()
    assert.equal((await hooks())[0].trusted,false)
    assert.equal((await hooks(second.id))[0].trusted,false)
    await checkExecution(null)
    assert.deepEqual(errors,[])
    console.log('revocation, all, changed command conflict, second project OK')
  }finally{await browser.close();await stop()}
}
run().catch(e=>{console.error(e);process.exitCode=1}).finally(async()=>{
  backend.close()
  await wait(300)
  await fs.promises.rm(root,{recursive:true,force:true,maxRetries:6,retryDelay:400})
})
