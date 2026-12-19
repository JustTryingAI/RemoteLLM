// Run after npm run build with local Chrome and playwright-core.
const { chromium } = require('playwright-core')
const assert = require('node:assert/strict')
const path = require('node:path')

async function run(browser) {
  const page = await browser.newPage({ locale: 'ru-RU', serviceWorkers: 'block' })
  page.setDefaultTimeout(4000)
  const agent = { id: 'codex', name: 'Codex', product: 'Codex', canFullAuto: true, canFullAccess: true,
    defaultMode: 'default', modes: [{ id: 'default', title: 'С запросами' }] }
  const projects = ['Atlas', 'Beta'].map(id => ({ id, name: id, path: id }))
  const models = [{ value: 'full', displayName: 'Test Model', description: '', effortLevels: ['low', 'high'] }]
  const requests = []
  let fail = false
  let chat
  await page.routeWebSocket('**/*', ws => ws.onMessage(() => ws.send(JSON.stringify({ type: 'hello', serverTime: new Date().toISOString() }))))
  await page.route('**/*', route => {
    const req = route.request()
    const name = new URL(req.url()).pathname
    if (!name.startsWith('/api/')) return route.fulfill({ path: path.join(__dirname, '../dist', name === '/' ? 'index.html' : name.slice(1)) })
    if (req.method() !== 'GET') {
      const body = req.postDataJSON()
      requests.push({ name, body })
      if (name === '/api/chats') chat = { ...body, id: '1', agent, title: 'Test', status: 'idle', pendingPermissions: [], updatedAt: new Date().toISOString() }
      if (fail && name.endsWith('/messages')) return route.fulfill({ status: 500, json: { error: 'failed' } })
      return route.fulfill({ json: chat })
    }
    const data = { '/api/projects': projects, '/api/chats': [], '/api/models': models, '/api/chats/1': chat, '/api/chats/1/entries': [] }
    return route.fulfill({ json: data[name] ?? agent })
  })
  await page.addInitScript(() => localStorage.setItem('remotellm.token', 'test'))
  const mode = page.locator('form .select-row').first()
  const submit = page.locator('form [type=submit]')
  async function open(project, expected) {
    await page.goto('http://localhost:38941/#/new/' + project)
    await page.reload()
    await page.locator('.project-card--on').waitFor()
    await page.getByRole('button', { name: 'Режим разрешений: ' + expected + '. Изменить', exact: true }).waitFor()
  }
  async function apply() {
    await page.click('.sheet__actions .btn--primary')
    await page.locator('.sheet').waitFor({ state: 'hidden' })
  }
  async function pick(label) {
    await mode.click()
    await page.locator('.sheet').getByText(label, { exact: true }).click()
    await apply()
  }
  async function send() {
    requests.length = 0
    await page.fill('form textarea', 'test')
    await submit.click()
    if (fail) await page.locator('.form-error').waitFor()
    else await page.waitForURL(/chat\/1$/)
  }
  await open('Atlas', 'С запросами')
  await page.locator('form .select-row').last().click()
  await page.getByRole('radio', { name: /Test Model/ }).click()
  await page.getByRole('slider').press('End')
  await apply()
  await pick('Авто')
  await send()
  Object.assign(agent, { id: 'claude', canFullAuto: false, canFullAccess: false })
  await open('Beta', 'С запросами')
  assert.doesNotMatch(await page.locator('form .select-row').last().innerText(), /Test Model/)
  Object.assign(agent, { id: 'codex', canFullAuto: true, canFullAccess: true })
  await open('Beta', 'Авто')
  assert.match(await submit.innerText(), /Авто/)
  assert.match(await page.locator('form .select-row').last().innerText(), /Test Model/)
  await send()
  const patch = requests.find(r => r.name === '/api/chats/1').body
  assert.equal(patch.model, 'full')
  assert.equal(patch.effort, 'high')
  assert.deepEqual(requests.find(r => r.name.endsWith('/full-access')).body,
    { projectId: 'Beta', engineId: 'codex', scope: 'full-access', confirmed: true })
  agent.canFullAccess = false
  await open('Beta', 'С запросами')
  agent.canFullAccess = true
  await open('Atlas', 'Авто')
  await pick('С запросами')
  await open('Beta', 'Авто')
  await pick('Авто в проекте')
  await send()
  await open('Atlas', 'Авто в проекте')
  await send()
  assert.equal(requests.find(r => r.name.endsWith('/full-auto')).body.projectId, 'Atlas')
  await open('Atlas', 'Авто в проекте')
  await pick('С запросами')
  fail = true
  await send()
  fail = false
  await open('Beta', 'Авто в проекте')
  await pick('С запросами')
  await send()
  assert.ok(!requests.some(r => /full-auto|full-access/.test(r.name)))
  await open('Atlas', 'С запросами')
  console.log('Passed: model, effort, both auto scopes, capabilities, cancellation, failure and reset')
}

;(async () => {
  const browser = await chromium.launch({ channel: 'chrome' })
  try { await run(browser) } finally { await browser.close() }
})()
