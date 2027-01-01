// The page's own half of the player: standalone and framed, against a mock engine.
//
//   node foundation/acceptance/bridge.mjs
//
// T1 to T7 need nothing but web/. T8 and T9 mount the listing page's real React stage and need
// the packages of app/ (npm ci in app/). MIRASA_HUD_EXPORT names a BUILD/godot folder to
// replay T8 with a real engine, and MIRASA_HUD_SHOTS a folder for its pictures.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DESKTOP, launch, listen, MOBILE, settleFrames, touchSession, watchErrors } from './chrome.mjs'

const PROTOCOL = 'mirasa.tour/1'
const VIEW_ID_RE = /^[a-z0-9_]{1,64}$/
const PHOTO_ID_RE = /^[0-9a-f]{64}$/
const NONCE_RE = /^[A-Za-z0-9_-]{22,128}$/
const CMD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const PAUSE_REASONS = ['modal', 'chat-input', 'host', 'hidden', 'blur']
const ACK_ERRORS = ['not_ready', 'unknown_view', 'unknown_photo', 'invalid_period', 'unsupported_command', 'busy', 'invalid_payload']
const UI_EVENTS = ['mira_button', 'cta_click', 'photo_opened', 'modal_open', 'modal_close']
const ALLOWED_TOUR_KEYS = {
  'tour.hello': ['p', 't', 'v', 'engine'],
  'tour.ready': ['p', 't', 'n', 'views', 'photos'],
  'tour.state': ['p', 't', 'n', 'view_id', 'period', 'lights', 'curtains', 'paused', 'pause_reasons', 'map_open'],
  'tour.ui': ['p', 't', 'n', 'event', 'photo_id', 'modal'],
  'tour.ack': ['p', 't', 'n', 'id', 'ok', 'error'],
  'tour.error': ['p', 't', 'n', 'code'],
  'tour.room': ['p', 't', 'n', 'view_id', 'previous_view_id', 'index'],
  'tour.action': ['p', 't', 'n', 'text', 'visible'],
}

function assertValidTourMessage(msg) {
  assert(msg && typeof msg === 'object' && msg.p === PROTOCOL, `bad protocol: ${JSON.stringify(msg)}`)
  assert(Buffer.byteLength(JSON.stringify(msg), 'utf8') <= 16 * 1024, 'oversized tour message')
  const allowed = ALLOWED_TOUR_KEYS[msg.t]
  assert(allowed, `unexpected tour message type: ${msg.t}`)
  for (const k of Object.keys(msg)) assert(allowed.includes(k), `unknown key ${k} on ${msg.t}`)
  if (msg.t !== 'tour.hello') assert.match(String(msg.n), NONCE_RE, `bad nonce on ${msg.t}`)
  if (msg.t === 'tour.hello') {
    assert.equal(msg.v, 1)
    assert.deepEqual(Object.keys(msg.engine).sort(), ['name', 'version'])
    assert.equal(msg.engine.name, 'godot')
  } else if (msg.t === 'tour.ready') {
    assert(Array.isArray(msg.views) && msg.views.length > 0 && Array.isArray(msg.photos))
    for (const v of msg.views) { assert.deepEqual(Object.keys(v).sort(), ['id', 'label']); assert.match(v.id, VIEW_ID_RE) }
    for (const p of msg.photos) { assert.deepEqual(Object.keys(p).sort(), ['id', 'label', 'view']); assert.match(p.id, PHOTO_ID_RE); assert(p.view === null || VIEW_ID_RE.test(p.view)) }
  } else if (msg.t === 'tour.state') {
    assert.match(msg.view_id, VIEW_ID_RE)
    assert([0, 1, 2, 3].includes(msg.period))
    for (const k of ['lights', 'curtains', 'paused', 'map_open']) assert.equal(typeof msg[k], 'boolean')
    assert(Array.isArray(msg.pause_reasons) && msg.pause_reasons.length <= 5 && msg.pause_reasons.every(r => PAUSE_REASONS.includes(r)))
  } else if (msg.t === 'tour.ui') {
    assert(UI_EVENTS.includes(msg.event))
    if (msg.photo_id !== undefined) assert.match(msg.photo_id, PHOTO_ID_RE)
    if (msg.modal !== undefined) assert(['guide', 'gallery', 'viewer'].includes(msg.modal))
  } else if (msg.t === 'tour.ack') {
    assert.match(msg.id, CMD_ID_RE); assert.equal(typeof msg.ok, 'boolean')
    if (msg.error !== undefined) assert(ACK_ERRORS.includes(msg.error))
  } else if (msg.t === 'tour.error') {
    assert(['webgl_lost', 'boot_failed'].includes(msg.code))
  } else if (msg.t === 'tour.room') {
    assert.match(msg.view_id, VIEW_ID_RE); assert(msg.previous_view_id === null || VIEW_ID_RE.test(msg.previous_view_id))
    assert(Number.isInteger(msg.index) && msg.index >= 0)
  } else if (msg.t === 'tour.action') {
    assert(msg.text === null || typeof msg.text === 'string'); assert.equal(typeof msg.visible, 'boolean')
  }
}

const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const TINY_JPG_1 = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==', 'base64')
const TINY_JPG_2 = Buffer.concat([TINY_JPG_1, Buffer.from([0x00])])
const reply = (res, type, body, extra = {}) => { res.writeHead(200, { 'content-type': type, ...extra }); res.end(body) }

// Bundle the same components used by /p/[slug]. Only the account response and
// listing props are fixtures. The cross-origin iframe uses the real HUD.
async function stageFixture(root, tourOrigin, src) {
  const app = join(root, 'app')
  const require = createRequire(join(app, 'package.json'))
  const from = join(app, 'src/app/globals.css')
  const { css } = await require('postcss')([require('@tailwindcss/postcss')({ base: app })]).process(await readFile(from, 'utf8'), { from })
  const bundle = await require('esbuild').build({
    nodePaths: require.resolve.paths('react'),
    absWorkingDir: app, write: false, bundle: true, jsx: 'automatic', minify: true,
    stdin: { loader: 'tsx', resolveDir: app, contents: `
      import {createRoot} from 'react-dom/client'
      import {MiraRoot} from './src/components/tour/MiraContext'
      import {TourStage} from './src/components/tour/TourStage'
      import {MiraChatBox} from './src/components/tour/MiraChatBox'
      import {locales} from '../contracts/copy.json'
      const {listing:L, portal:P, mira, hud, common} = locales.en
      const chips = Object.entries(L.quick_answers.chips).map(([key,label]) => ({key,label}))
      const box = location.search === '?box'
      const views = [{id:'living',label:'Living'},{id:'kitchen',label:'Kitchen'}]
      createRoot(document.querySelector('main')).render(
        <MiraRoot slug="fixture" locale="en" chips={chips} views={views} photos={[]} signInUrl="/signin"
          copy={{mira,hud,common,chat:P,askOwnerChip:L.fact_states.ask_owner_chip,contactChip:L.fact_states.contact_for_detail_chip}}>
          <TourStage locale="en" tour={{src:${JSON.stringify(src)},views,sizeMb:80,poster:null,still:null}}
            photos={[]} toursOrigin=${JSON.stringify(tourOrigin)} tourMode="live" initialView={box ? 'living' : null} title={hud.eyebrow}
            copy={{stage:{title:P.detail_stage_title,note:P.detail_stage_note,enter:P.detail_enter},media:L.media,renderCaption:'',
              tourCard:L.tour_card,hud,common,tourReady:L.hero.tour_ready_badge}}/>
          {box ? <MiraChatBox/> : null}
        </MiraRoot>)
    ` },
  })
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style><main></main><script>${bundle.outputFiles[0].text}</script>`
}

async function testStage(page, frame, mobile, shots) {
  const activate = locator => mobile ? locator.tap() : locator.click()
  const hit = selector => activate(frame.locator(selector))
  const capture = async name => {
    if (!shots) return
    await mkdir(shots, { recursive: true })
    await page.getByTestId('tour-shell').screenshot({ path: join(shots, name + '.png'), animations: 'disabled' })
  }
  await frame.locator('#mira').waitFor({ timeout: 90000 })
  await page.getByTestId('mira-launcher-tour').waitFor({ state: 'detached' })
  assert.equal(await frame.locator('#dock-panel').isVisible(), false)
  assert.equal(await frame.locator('#look-pad').isVisible(), mobile)
  assert.equal(await frame.locator('#pad').isVisible(), mobile)
  assert.equal(await frame.locator('#legend').isVisible(), !mobile)
  assert(await frame.evaluate(() => document.elementFromPoint(innerWidth * .72, innerHeight * .55)?.id === 'canvas'))
  await settleFrames(frame, 2)
  await capture(mobile ? 'mobile-dualstick' : 'desktop-collapsed')
  await hit('#dock-toggle')
  for (const id of ['room', 'lights', 'drape', 'time']) await frame.locator('#' + id).waitFor()
  if (mobile) await capture('mobile-launcher-open')
  await hit('#lights'); await frame.locator('#lights[aria-pressed=false]').waitFor()
  await hit('#lights'); await frame.locator('#lights[aria-pressed=true]').waitFor()
  await hit('#drape'); await frame.locator('#drape[aria-pressed=true]').waitFor()
  await hit('#time'); await frame.locator('#time[data-period="2"]').waitFor()
  const kitchen = await frame.locator('#room option').filter({ hasText: /^kitchen$/i }).textContent()
  await frame.locator('#room').selectOption({ label: kitchen })
  assert.equal(await frame.locator('#current-room').textContent(), kitchen)
  await hit('#dock-toggle'); await frame.locator('#dock-panel').waitFor()
  const outside = await frame.locator('#canvas').boundingBox()
  const y = outside.y + outside.height / 2
  if (mobile) await page.touchscreen.tap(outside.x + 40, y); else await page.mouse.click(outside.x + 40, y)
  await frame.locator('#dock-panel').waitFor({ state: 'hidden' })
  assert.equal(await frame.locator('#dock-toggle').getAttribute('aria-expanded'), 'false')
  assert.equal(await frame.evaluate(() => document.activeElement.id), 'canvas')
  if (mobile) {
    const send = await touchSession(page)
    const box = await frame.locator('#look-pad').boundingBox()
    const point = { x: box.x + 44, y: box.y + 44, id: 31 }
    await hit('#map')
    if (await frame.locator('#plan-2d').isVisible()) await hit('#plan-2d')
    await frame.waitForFunction(() => document.querySelector('#player').style.transform)
    const mock = await frame.evaluate(() => !!window.__mockGodot)
    const turns = () => frame.evaluate(() => window.__mockGodot?.turns.length ?? document.querySelector('#player').style.transform)
    const initial = await turns()
    await send('touchStart', [point])
    await send('touchMove', [{ ...point, x: point.x + 23, y: point.y - 10 }])
    if (mock) {
      await frame.waitForFunction(() => window.__mockGodot.turns.length >= 4)
      assert(await frame.evaluate(() => window.__mockGodot.turns.every(([op, x, y]) => op === 'look' && x >= 0 && y <= 0)))
    } else await frame.waitForFunction(start => document.querySelector('#player').style.transform !== start, initial)
    await send('touchEnd')
    await settleFrames(frame, 3)
    const stopped = await turns()
    await settleFrames(frame, 3)
    assert.equal(await turns(), stopped)
    if (mock) {
      await send('touchStart', [point])
      await send('touchMove', [{ ...point, x: point.x - 20 }])
      await frame.waitForFunction(n => window.__mockGodot.turns.length > n, stopped)
      await send('touchCancel')
      const cancelled = await turns()
      await settleFrames(frame, 3)
      assert.equal(await turns(), cancelled)
    }
    assert.equal(await frame.locator('#look-stick').evaluate(el => el.style.transform), '')
    await hit('#map')
  }
  const drawer = page.getByTestId('mira-drawer')
  await hit('#mira'); await drawer.waitFor()
  const panel = await drawer.boundingBox(), shell = await page.getByTestId('tour-shell').boundingBox()
  assert(Math.abs(panel.x + panel.width - shell.x - shell.width) < 1 && panel.x > shell.x)
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  if (!mobile) await capture('desktop-mira-open')
  const view = page.viewportSize()
  assert.deepEqual([shell.x, shell.y, shell.width, shell.height], [0, 0, view.width, view.height])
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).overflow), 'hidden')
  const reasons = names => page.waitForFunction(n => n.every(r => window.lastState?.pause_reasons.includes(r)), names)
  await reasons(['host'])
  await activate(page.getByTestId('mira-input'))
  await reasons(['host', 'chat-input'])
  if (mobile) await activate(page.getByTestId('mira-close')); else await page.keyboard.press('Escape')
  await drawer.waitFor({ state: 'hidden' })
  await page.waitForFunction(() => window.lastState?.paused === false)
  await frame.waitForFunction(() => document.hasFocus() && document.activeElement.id === 'canvas')
  if (!mobile) {
    await hit('#mira'); await drawer.waitFor()
    await hit('#mira'); await drawer.waitFor({ state: 'hidden' })
    await frame.waitForFunction(() => document.hasFocus() && document.activeElement.id === 'canvas')
    await page.keyboard.press('p'); await frame.locator('#guide').waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await frame.evaluate(() => document.activeElement.id), 'canvas')
    await page.evaluate(() => { const b = document.body.appendChild(document.createElement('button')); b.id = 'behind'; b.focus() })
    assert.equal(await page.evaluate(() => document.activeElement.dataset.testid), 'tour-shell')
    await page.keyboard.press('Escape')
  } else await activate(page.getByTestId('tour-exit'))
  await page.getByTestId('tour-shell').waitFor({ state: 'detached' })
  await page.waitForFunction(() => document.activeElement.dataset.testid === 'tour-enter')
  assert.notEqual(await page.evaluate(() => getComputedStyle(document.documentElement).overflow), 'hidden')
}

async function testChatBox(page, origin) {
  const sent = [], replies = []
  let release
  const answer = (conversation_id, text) => ({ json: { ok: true, turn_id: text, conversation_id, text, charged: true, messages_remaining: 5 } })
  const balance = { available: 5, reserved: 0, consumed: 0 }
  await page.route(origin + '/api/account/summary', r => r.fulfill({ json: { authenticated: true, completed: true, balances: { tour_credit: balance, chat_message: balance }, referral: {} } }))
  await page.route(origin + '/api/mira/quick', r => r.fulfill({ status: 503, json: {} }))
  await page.route(origin + '/api/mira/turn', async r => {
    sent.push(r.request().postDataJSON())
    const next = replies.shift()
    if (next === 'hold') { await new Promise(done => { release = done }); return r.fulfill(answer('conversation-a', 'first')) }
    return next ? r.fulfill(next) : r.abort()
  })
  await page.route('**/tour.html*', async r => { await new Promise(done => setTimeout(done, 700)); await r.continue() })
  await page.goto(origin + '/stage?box')
  await page.getByTestId('tour-enter').click(); await page.getByTestId('tour-iframe').waitFor()
  await page.evaluate(() => dispatchEvent(new CustomEvent('mirasa:tour-jump', { detail: { viewId: 'kitchen' } })))
  await page.waitForFunction(() => window.lastState); await page.waitForTimeout(500)
  assert.equal(await page.evaluate(() => window.lastState.view_id), 'kitchen', 'the newer wish wins')
  const input = page.getByTestId('mira-input'), send = page.getByTestId('mira-send'), log = page.getByRole('log')
  await input.focus()
  assert.equal(await page.evaluate(() => document.activeElement.dataset.testid), 'tour-shell')
  await page.getByTestId('tour-exit').click(); await page.getByTestId('tour-shell').waitFor({ state: 'detached' })
  const until = async n => { for (let i = 0; sent.length < n; i++) { assert(i < 200, 'nothing sent'); await page.waitForTimeout(25) } }
  await input.fill('one'); await send.click(); await log.getByRole('button', { name: /retry|try again/i }).waitFor()
  replies.push('hold'); await input.fill('two'); await send.click(); await until(2)
  await input.fill('three'); await input.press('Enter'); await page.waitForTimeout(200)
  assert.equal(sent.length, 2, 'one question at a time')
  assert.equal(await input.inputValue(), 'three', 'what waits is kept')
  release(); await log.getByText('first', { exact: true }).waitFor()
  replies.push(answer('conversation-b', 'late'))
  await log.getByRole('button', { name: /retry|try again/i }).click(); await log.getByText('late', { exact: true }).waitFor()
  assert.deepEqual(sent[2], sent[0], 'a retry is the same request, or it is paid twice')
  replies.push({ status: 401, json: { ok: false, error: 'unauthenticated' } })
  await send.click(); await log.locator('a[href*="signin"]').waitFor()
  assert.equal(sent[3].conversation_id, 'conversation-a', 'a late retry does not move the conversation')
  assert.equal(await page.evaluate(() => sessionStorage.getItem('mirasa:mira-draft:fixture')), 'three', 'the question outlives signing in')
}

async function runBridgeSuite() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
  const [hudCss, hudHtml, hudJs, icon] = await Promise.all([
    readFile(join(root, 'web/godot-hud.css'), 'utf8'),
    readFile(join(root, 'web/godot-hud.html'), 'utf8'),
    readFile(join(root, 'web/godot-controls.js'), 'utf8'),
    readFile(join(root, 'app/public/brand/icon.svg')),
  ])
  const sha1 = createHash('sha256').update(TINY_JPG_1).digest('hex')
  const sha2 = createHash('sha256').update(TINY_JPG_2).digest('hex')
  const photoFiles = new Map([[`/photos/${sha1}.jpg`, TINY_JPG_1], [`/photos/${sha2}.jpg`, TINY_JPG_2]])

  const buildTourHtml = (delayAttachMs, noCurtains) => {
    const spec = {
      title: 'Sample home',
      views: ['living', 'balcony', 'kitchen', 'master', 'ensuite', 'living_dining'].map((id, i) => [id, [i, 0, 0]]),
      bounds: { min: [-5, -5], max: [5, 5] }, mapInset: [0.08, 0.08],
      curtains: noCurtains ? [] : ['living'],
      photos: [{ src: `photos/${sha1}.jpg`, label: 'Living Dining', view: 'living_dining' }, { src: `photos/${sha2}.jpg`, label: 'Kitchen Counter', view: 'kitchen' }],
    }
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>html,body{margin:0;height:100%;overflow:hidden;background:#101318}#canvas{display:block;width:100%;height:100%;outline:none}#tour[hidden]{display:none}${hudCss}</style></head>
<body><canvas id="canvas" tabindex="0"></canvas><div id="tour" hidden>${hudHtml}</div><script>${hudJs}</script><script>(()=>{
const spec=${JSON.stringify(spec)},mock={calls:[],pauseEdges:[],paused:false,move:[0,0],turns:[],heldKeys:[],pos:[0,0,0],period:1,lit:true,closed:false,view:0,map:false,attached:false};
window.__mockGodot=mock;
document.addEventListener('keydown',e=>{if(!mock.paused&&/^Key[WASD]$|^Arrow/.test(e.code)&&!mock.heldKeys.includes(e.code)){mock.heldKeys.push(e.code);mock.pos[0]+=0.25;window.placePlayer?.(...mock.pos)}});
document.addEventListener('keyup',e=>{mock.heldKeys=mock.heldKeys.filter(k=>k!==e.code)});
let dragging=false;document.getElementById('canvas').onmousedown=()=>{dragging=true};window.addEventListener('mouseup',()=>{dragging=false});
window.addEventListener('pointermove',e=>{if(dragging&&!mock.paused)mock.turns.push(['drag',e.movementX,e.movementY])});
const sync=()=>window.syncTour?.(mock.period,mock.lit,mock.closed,mock.view);
const command=(...args)=>{mock.calls.push(args);const[op,a,b]=args;
if(op==='pause'){mock.paused=Boolean(a);mock.pauseEdges.push(mock.paused);if(mock.paused){mock.heldKeys=[];mock.move=[0,0]}}
else if(op==='look')mock.turns.push(args);
else if(op==='move'){mock.move=[Number(a)||0,Number(b)||0];if(!mock.paused&&(mock.move[0]||mock.move[1])){mock.pos[0]+=mock.move[0]*0.5;mock.pos[1]+=mock.move[1]*0.5;window.placePlayer?.(...mock.pos)}}
else if(op==='jump'){mock.view=Number(a);sync()}else if(op==='period'){mock.period=Number(a);sync()}
else if(op==='lights'){mock.lit=!mock.lit;sync()}else if(op==='curtains'){mock.closed=!mock.closed;sync()}
else if(op==='map'){mock.map=Boolean(a);if(mock.map)window.placePlayer?.(...mock.pos)}};
const boot=()=>{mock.attached=true;window.attachTour(command,JSON.stringify(spec),location.search.includes('nativeLook'));window.placePlayer?.(...mock.pos)};
const delay=${Number(delayAttachMs) || 0};delay>0?setTimeout(boot,delay):boot();
})();</script></body></html>`
  }

  let hostsMode = 'normal', hostsFetches = 0, hostOrigin = '', tourOrigin = '', fixture
  const exported = process.env.MIRASA_HUD_EXPORT
  const tourServer = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://localhost')
    if (u.pathname === '/favicon.ico') return res.writeHead(204).end()
    if (exported && u.pathname.startsWith('/game/')) {
      const file = u.pathname.slice(6)
      const types = { html: 'text/html; charset=utf-8', js: 'text/javascript', wasm: 'application/wasm', pck: 'application/octet-stream', png: 'image/png', jpg: 'image/jpeg' }
      if (!/^(?:index(?:\.[a-z0-9-]+)+|unit\.(?:mobile|desktop)\.pck|blueprint\.png|photos\/[a-f0-9]{64}\.jpg)$/.test(file)) return res.writeHead(404).end()
      try {
        let body = await readFile(join(exported, file))
        if (file === 'index.html' && !body.includes('id="enfilade"')) {
          body = body.toString().replace(/\/\* Mirasa Godot Web HUD[^]*?(?=#tour\[hidden\])/, () => hudCss)
            .replace(/<div id="tour" hidden>[^]*?<\/script><\/body>/, () => `<div id="tour" hidden>${hudHtml}</div><script>${hudJs}</script></body>`)
        }
        return reply(res, types[file.split('.').at(-1)] || 'application/octet-stream', body)
      } catch { return res.writeHead(404).end() }
    }
    if (u.pathname === '/hosts.json') {
      hostsFetches += 1
      if (hostsMode === '404') { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found') }
      return reply(res, 'application/json', JSON.stringify({ origins: hostsMode === 'wildcard' ? ['*', 'null', 'javascript:alert(1)'] : [hostOrigin] }), { 'cache-control': 'no-store' })
    }
    if (u.pathname === '/tour.html') return reply(res, 'text/html; charset=utf-8', buildTourHtml(u.searchParams.get('delayAttach'), u.searchParams.get('noCurtains') === '1'))
    if (u.pathname === '/blueprint.png') return reply(res, 'image/png', TINY_PNG)
    if (photoFiles.has(u.pathname)) return reply(res, 'image/jpeg', photoFiles.get(u.pathname))
    res.writeHead(404).end('not found')
  })

  const hostServer = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (u.pathname === '/favicon.ico') return res.writeHead(204).end()
    if (u.pathname === '/stage') return reply(res, 'text/html; charset=utf-8', fixture)
    if (u.pathname === '/brand/icon.svg') return reply(res, 'image/svg+xml', icon)
    if (u.pathname === '/sibling.html') {
      return reply(res, 'text/html; charset=utf-8', '<!doctype html><html><body><script>addEventListener("message",e=>{if(e.data?.spoof)parent.frames[0].postMessage(e.data.spoof,e.data.targetOrigin)})</script></body></html>')
    }
    if (u.pathname === '/host.html') {
      const tourSrc = u.searchParams.get('tourSrc') || `${tourOrigin}/tour.html`
      const delayReady = Number(u.searchParams.get('delayReady') || 0)
      const locale = u.searchParams.get('locale') || 'vi'
      const features = { mira: u.searchParams.get('mira') !== '0', cta: u.searchParams.get('cta') === '1' }
      const nonce = randomBytes(18).toString('base64url')
      return reply(res, 'text/html; charset=utf-8', `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>html,body{margin:0;height:100%;display:flex;flex-direction:column;background:#111}#bar{display:flex;gap:8px;padding:4px 8px;background:#222;color:#fff}#tour-frame{flex:1;width:100%;border:0}#sibling-frame{display:none}</style></head>
<body><div id="bar"><input id="parent-chat" type="text" placeholder="Ask Mira..."></div><iframe id="tour-frame" referrerpolicy="no-referrer"></iframe><iframe id="sibling-frame" src="/sibling.html"></iframe><script>(()=>{
const TO=${JSON.stringify(tourOrigin)},N=${JSON.stringify(nonce)},L=${JSON.stringify(locale)},F=${JSON.stringify(features)},D=${delayReady};
const iframe=document.getElementById('tour-frame'),sib=document.getElementById('sibling-frame');let seq=0;
const state={nonce:N,tourOrigin:TO,messages:[],hellos:0,readySent:false,
sendRaw(m,o=TO){iframe.contentWindow.postMessage(m,o)},
sendCmd(t,p={},id){const c=id||('cmd_'+(++seq));iframe.contentWindow.postMessage({p:'mirasa.tour/1',t,n:N,id:c,...p},TO);return c},
spoofFromSibling(m){sib.contentWindow.postMessage({spoof:m,targetOrigin:TO},location.origin)}};
window.__host=state;
addEventListener('message',e=>{if(e.origin!==TO||e.source!==iframe.contentWindow)return;state.messages.push(e.data);
if(e.data?.p==='mirasa.tour/1'&&e.data.t==='tour.hello'){state.hellos++;const go=()=>{state.readySent=true;iframe.contentWindow.postMessage({p:'mirasa.tour/1',t:'host.ready',n:N,locale:L,features:F},TO)};
if(D>0&&!state.readySent){if(state.hellos===1)setTimeout(go,D)}else go()}});
iframe.src=${JSON.stringify(tourSrc)};})();</script></body></html>`)
    }
    res.writeHead(404).end('not found')
  })

  const evilServer = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (u.pathname === '/favicon.ico') return res.writeHead(204).end()
    if (u.pathname === '/evil.html') {
      const nonce = randomBytes(18).toString('base64url')
      return reply(res, 'text/html; charset=utf-8', `<!doctype html><html><body style="margin:0;height:100vh"><iframe id="tour-frame" src="${tourOrigin}/tour.html" referrerpolicy="no-referrer" style="width:100%;height:100%;border:0"></iframe><script>
const f=document.getElementById('tour-frame'),received=[];
window.__evil={received,sendSpoof(){f.contentWindow.postMessage({p:'mirasa.tour/1',t:'host.ready',n:${JSON.stringify(nonce)},locale:'en',features:{mira:true,cta:true}},${JSON.stringify(tourOrigin)});f.contentWindow.postMessage({p:'mirasa.tour/1',t:'cmd.jump',n:${JSON.stringify(nonce)},id:'evil_1',view_id:'kitchen'},${JSON.stringify(tourOrigin)})}};
addEventListener('message',e=>received.push({origin:e.origin,data:e.data}));</script></body></html>`)
    }
    res.writeHead(404).end('not found')
  })

  const [tourPort, hostPort, evilPort] = await Promise.all([listen(tourServer, 'localhost'), listen(hostServer), listen(evilServer)])
  tourOrigin = `http://localhost:${tourPort}`
  hostOrigin = `http://127.0.0.1:${hostPort}`
  const evilOrigin = `http://127.0.0.1:${evilPort}`
  assert.notEqual(tourOrigin, hostOrigin)

  const browser = await launch()
  const errors = []
  const openPage = async (opts = DESKTOP, hook = true) => { const p = await browser.newPage(opts); if (hook) watchErrors(p, errors, ' '); return p }
  const sendAck = async (page, t, payload = {}, id) => {
    const cid = await page.evaluate(([type, pl, explicitId]) => window.__host.sendCmd(type, pl, explicitId), [t, payload, id])
    await page.waitForFunction(k => window.__host.messages.some(m => m.t === 'tour.ack' && m.id === k), cid)
    return page.evaluate(k => window.__host.messages.find(m => m.t === 'tour.ack' && m.id === k), cid)
  }
  const validateAll = async page => { for (const m of await page.evaluate(() => window.__host.messages)) assertValidTourMessage(m) }
  const waitReadyState = page => page.waitForFunction(() => window.__host.messages.some(m => m.t === 'tour.ready') && window.__host.messages.some(m => m.t === 'tour.state'))
  const tourFrameOf = page => page.frames().find(f => f.url().startsWith(tourOrigin))

  try {
    // T1: Standalone mode (mobile 390x844 + desktop 1280x800)
    hostsFetches = 0
    {
      const page = await openPage(MOBILE)
      await page.goto(`${tourOrigin}/tour.html`); await page.waitForSelector('#dock-toggle')
      assert.equal(hostsFetches, 0, 'standalone mode must NOT fetch /hosts.json')
      assert.equal(await page.locator('#mira').evaluate(el => el.hidden), true, 'standalone must hide #mira')
      assert.equal(await page.locator('#guide-cta-wrap').evaluate(el => el.hidden), true, 'standalone must hide guide CTA')
      const hit = await page.evaluate(() => ({ tag: document.elementFromPoint(300, 470)?.id, overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth }))
      assert.equal(hit.tag, 'canvas', 'standalone mobile swipe-to-look must hit canvas')
      assert.equal(hit.overflow, false, 'standalone mobile must have no horizontal scroll')
      await page.tap('#map')
      const before = await page.locator('#player').getAttribute('style')
      const send = await touchSession(page)
      await send('touchStart', [{ x: 72, y: 762, id: 1 }]); await send('touchMove', [{ x: 72, y: 712, id: 1 }]); await send('touchEnd')
      assert.notEqual(await page.locator('#player').getAttribute('style'), before, 'touch stick should move player')
      await page.tap('#help'); assert.equal(await page.evaluate(() => window.__mockGodot.paused), true)
      await page.tap('#guide-close'); assert.equal(await page.evaluate(() => window.__mockGodot.paused), false)
      await page.tap('#more'); await page.locator('.hud-shot').first().tap()
      assert.equal(await page.locator('#viewer').evaluate(el => el.hidden), false)
      await page.tap('#viewer-close'); await page.tap('#close'); await page.close()

      const desktop = await openPage(DESKTOP)
      await desktop.goto(`${tourOrigin}/tour.html`); await desktop.waitForSelector('#dock-toggle')
      assert.equal(hostsFetches, 0, 'standalone desktop must NOT fetch /hosts.json')
      assert.equal(await desktop.locator('#look-pad').isVisible(), false)
      assert(await desktop.locator('#legend').isVisible())
      await desktop.keyboard.press('m'); await desktop.click('#dock-toggle'); await desktop.keyboard.press('Escape')
      assert.equal(await desktop.locator('#dock-panel').isVisible(), false)
      assert.equal(await desktop.locator('#plan').isVisible(), true)
      await desktop.keyboard.press('p'); await desktop.waitForSelector('#guide', { state: 'visible' })
      await desktop.keyboard.press('Escape'); await desktop.waitForSelector('#guide', { state: 'hidden' })
      assert.equal(await desktop.evaluate(() => document.activeElement?.id), 'canvas', 'Esc returns focus to canvas')
      assert.equal(await desktop.locator('#plan').isVisible(), true)
      await desktop.keyboard.press('Escape'); assert.equal(await desktop.locator('#plan').isVisible(), false)
      await desktop.close()
      console.log('[PASS] T1 Standalone mode (mobile 390x844 + desktop 1280x800, 0 /hosts.json, #mira & CTA hidden)')
    }

    // T2: Framed Order A: host.ready BEFORE attachTour
    {
      hostsFetches = 0
      const page = await openPage()
      await page.goto(`${hostOrigin}/host.html?${new URLSearchParams({ tourSrc: `${tourOrigin}/tour.html?delayAttach=350`, locale: 'vi', mira: '1', cta: '1' })}`)
      await page.waitForFunction(() => window.__host.readySent === true)
      const frame = page.frameLocator('#tour-frame')
      const earlyAck = await sendAck(page, 'cmd.jump', { view_id: 'kitchen' }, 'early_1')
      assert.deepEqual({ ok: earlyAck.ok, error: earlyAck.error }, { ok: false, error: 'not_ready' })
      await waitReadyState(page)
      assert.equal(hostsFetches, 1, 'framed tour must fetch /hosts.json once')
      const readyMsg = await page.evaluate(() => window.__host.messages.find(m => m.t === 'tour.ready'))
      assert.equal(readyMsg.views[0].id, 'living'); assert.equal(readyMsg.photos[0].id, sha1)
      assert.equal(await frame.locator('#current-room').textContent(), 'Phòng khách')
      assert.equal(await frame.locator('#help .hud-lbl').textContent(), 'Hướng dẫn')
      assert.equal(await frame.locator('#mira').isVisible(), true)
      assert.equal(await frame.locator('#mira .hud-lbl').textContent(), 'Hỏi Mira')
      await frame.locator('#mira').click()
      await page.waitForFunction(() => window.__host.messages.some(m => m.t === 'tour.ui' && m.event === 'mira_button'))
      await frame.locator('#help').click()
      assert.equal(await frame.locator('#guide-cta').isVisible(), true)
      assert.equal(await frame.locator('#guide-cta').textContent(), 'Tour 3D đầu tiên miễn phí — đăng căn của bạn')
      await frame.locator('#guide-cta').click()
      await page.waitForFunction(() => window.__host.messages.some(m => m.t === 'tour.ui' && m.event === 'cta_click'))
      await validateAll(page); await page.close()
      console.log('[PASS] T2 Handshake Order A (host.ready before attachTour, early not_ready ack, VI #mira & CTA)')
    }

    // T3: Framed Order B: attachTour BEFORE host.ready
    {
      const page = await openPage()
      await page.goto(`${hostOrigin}/host.html?${new URLSearchParams({ tourSrc: `${tourOrigin}/tour.html?lang=vi`, delayReady: '350', locale: 'en', mira: '1', cta: '0' })}`)
      await waitReadyState(page)
      const hellos = await page.evaluate(() => window.__host.hellos)
      assert(hellos >= 2, `expected hello retries while host.ready delayed, got ${hellos}`)
      const frame = page.frameLocator('#tour-frame')
      assert.equal(await frame.locator('#mira').isVisible(), true)
      assert.equal(await frame.locator('#dock-toggle .hud-cap').textContent(), 'Controls')
      assert.equal(await frame.locator('#map .hud-lbl').textContent(), 'Map')
      assert.equal(await frame.locator('#mira .hud-lbl').textContent(), 'Ask Mira')
      assert.equal(await frame.locator('#guide-cta-wrap').evaluate(el => el.hidden), true, 'CTA must stay hidden when features.cta=false')
      await validateAll(page); await page.close()
      console.log('[PASS] T3 Handshake Order B (attachTour before host.ready, hello retry, EN #mira, CTA hidden)')
    }

    // T4: Security & Spoofing
    {
      const evilPage = await openPage({ viewport: { width: 1024, height: 640 } })
      await evilPage.goto(`${evilOrigin}/evil.html`); await evilPage.waitForTimeout(450)
      await evilPage.evaluate(() => window.__evil.sendSpoof()); await evilPage.waitForTimeout(200)
      const evilFrame = tourFrameOf(evilPage)
      assert.equal(await evilPage.evaluate(() => window.__evil.received.length), 0, 'tour must NOT post to non-allowlisted parent origin')
      assert.equal(await evilFrame.evaluate(() => window.__mockGodot.view), 0, 'evil origin cmd.jump must be ignored')
      assert.equal(await evilFrame.locator('#mira').evaluate(el => el.hidden), true, 'evil origin must not enable #mira')
      await evilPage.close()

      const page = await openPage()
      await page.goto(`${hostOrigin}/host.html?locale=en&mira=1&cta=0`)
      await page.waitForFunction(() => window.__host.messages.some(m => m.t === 'tour.ready'))
      const tourFrame = tourFrameOf(page)
      await page.evaluate(() => {
        const h = window.__host
        h.spoofFromSibling({ p: 'mirasa.tour/1', t: 'cmd.jump', n: h.nonce, id: 'spoof_src', view_id: 'kitchen' })
        h.sendRaw({ p: 'mirasa.tour/1', t: 'cmd.jump', n: 'Z'.repeat(24), id: 'spoof_nonce', view_id: 'kitchen' })
        h.sendRaw({ p: 'mirasa.tour/1', t: 'host.ready', n: 'Y'.repeat(24), locale: 'vi', features: { mira: false, cta: true } })
        h.sendRaw({ p: 'mirasa.tour/1', t: 'cmd.jump', n: h.nonce, id: 'spoof_big', view_id: 'kitchen', pad: 'x'.repeat(17000) })
        h.sendRaw({ p: 'mirasa.tour/1', t: 'cmd.jump', n: h.nonce, id: 'bad_key', view_id: 'kitchen', extra: 1 })
      })
      await page.waitForFunction(() => window.__host.messages.some(m => m.t === 'tour.ack' && m.id === 'bad_key'))
      await page.waitForTimeout(150)
      const sec = await page.evaluate(() => ({
        spoofAcks: window.__host.messages.filter(m => m.t === 'tour.ack' && ['spoof_src', 'spoof_nonce', 'spoof_big'].includes(m.id)),
        badKeyAck: window.__host.messages.find(m => m.t === 'tour.ack' && m.id === 'bad_key'),
      }))
      assert.equal(sec.spoofAcks.length, 0, 'wrong source / wrong nonce / oversized must be silently ignored')
      assert.deepEqual({ ok: sec.badKeyAck.ok, error: sec.badKeyAck.error }, { ok: false, error: 'invalid_payload' })
      assert.equal(await tourFrame.evaluate(() => window.__mockGodot.view), 0, 'no spoofed command may move the camera')
      assert.equal((await sendAck(page, 'cmd.jump', { view_id: 'balcony' }, 'after_dup_ready')).ok, true)
      await page.close()

      for (const mode of ['404', 'wildcard']) {
        hostsMode = mode
        const fc = await openPage({ viewport: { width: 1024, height: 640 } }, false)
        fc.on('pageerror', e => errors.push(`pageerror: ${e.message}`))
        fc.on('console', m => { if (m.type() === 'error' && !(mode === '404' && m.text().includes('404'))) errors.push(`console.error: ${m.text()}`) })
        await fc.goto(`${hostOrigin}/host.html`); await fc.waitForTimeout(450)
        assert.equal(await fc.evaluate(() => window.__host.messages.length), 0, `hosts.json ${mode} must fail closed`)
        await fc.close()
      }
      hostsMode = 'normal'
      console.log('[PASS] T4 Security & spoofing (wrong origin/source/nonce, dup ready, >16 KiB, extra key, fail-closed /hosts.json)')
    }

    // T5: Nested pause-reason set, focus suppression, joystick release & stuck-key clear
    {
      const page = await openPage(MOBILE)
      await page.goto(`${hostOrigin}/host.html?locale=en&mira=1&cta=0`)
      await page.waitForFunction(() => window.__host.messages.some(m => m.t === 'tour.ready'))
      const tourFrame = tourFrameOf(page), frame = page.frameLocator('#tour-frame')
      const padBox = await frame.locator('#pad').boundingBox()
      const cx = padBox.x + padBox.width / 2, cy = padBox.y + padBox.height / 2
      const send = await touchSession(page)
      await send('touchStart', [{ x: cx, y: cy, id: 7 }]); await send('touchMove', [{ x: cx, y: cy - 30, id: 7 }])
      const moving = await tourFrame.evaluate(() => ({ move: window.__mockGodot.move, transform: document.getElementById('stick').style.transform }))
      assert(moving.move[1] < -0.1 && moving.transform.includes('translate'), 'touch stick should be active before pause')
      assert.equal(padBox.width, 112)
      const right = await frame.locator('#look-pad').boundingBox()
      assert.equal(right.width, 88)
      const leftTouch = { x: cx, y: cy - 30, id: 7 }, rightTouch = { x: right.x + 44, y: right.y + 44, id: 8 }
      await send('touchStart', [leftTouch, rightTouch])
      await send('touchMove', [leftTouch, { ...rightTouch, x: rightTouch.x + 20, y: rightTouch.y - 16 }])
      await tourFrame.waitForFunction(() => window.__mockGodot.turns.length >= 4)
      assert(await tourFrame.evaluate(() => window.__mockGodot.turns.some(([type, x, y]) => type === 'drag' && x > 0 && y < 0)))
      assert.deepEqual(await tourFrame.evaluate(() => window.__mockGodot.move), moving.move)
      assert.equal((await sendAck(page, 'cmd.pause', { reason: 'chat-input', on: true })).ok, true)
      const afterPause = await tourFrame.evaluate(() => ({ paused: window.__mockGodot.paused, move: window.__mockGodot.move, transform: document.getElementById('stick').style.transform }))
      assert.equal(afterPause.paused, true); assert.deepEqual(afterPause.move, [0, 0], 'joystick move must reset to 0,0 on pause')
      assert.equal(afterPause.transform, '', 'joystick visual transform must reset on pause')
      const turnCount = await tourFrame.evaluate(() => window.__mockGodot.turns.length)
      assert.equal(await tourFrame.locator('#look-stick').evaluate(el => el.style.transform), '')
      const moveCalls = () => tourFrame.evaluate(() => window.__mockGodot.calls.filter(c => c[0] === 'move' && (c[1] !== 0 || c[2] !== 0)).length)
      const callsBefore = await moveCalls()
      await send('touchMove', [{ x: cx, y: cy - 40, id: 7 }]); await send('touchEnd')
      assert.equal(await moveCalls(), callsBefore, 'touch stick must ignore movement while paused')
      assert.equal((await sendAck(page, 'cmd.pause', { reason: 'chat-input', on: false })).ok, true)
      assert.equal(await tourFrame.evaluate(() => window.__mockGodot.paused), false)
      await settleFrames(tourFrame, 2)
      assert.equal(await tourFrame.evaluate(() => window.__mockGodot.turns.length), turnCount)
      await tourFrame.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyW', key: 'w', bubbles: true })))
      assert.deepEqual(await tourFrame.evaluate(() => window.__mockGodot.heldKeys), ['KeyW'])
      assert.equal((await sendAck(page, 'cmd.pause', { reason: 'host', on: true })).ok, true)
      assert.deepEqual(await tourFrame.evaluate(() => window.__mockGodot.heldKeys), [], 'pause must clear held keys')
      assert.equal((await sendAck(page, 'cmd.pause', { reason: 'host', on: false })).ok, true)

      await tourFrame.evaluate(() => { window.__mockGodot.pauseEdges = [] })
      await frame.locator('#help').tap()
      assert.deepEqual(await tourFrame.evaluate(() => window.__mockGodot.pauseEdges), [true], 'modal open triggers 0->1 pause edge')
      await page.evaluate(() => document.getElementById('parent-chat').focus())
      assert.equal((await sendAck(page, 'cmd.pause', { reason: 'chat-input', on: true })).ok, true)
      assert.deepEqual(await tourFrame.evaluate(() => window.__mockGodot.pauseEdges), [true], 'adding second reason must not emit duplicate pause edge')
      assert.equal((await sendAck(page, 'cmd.close_overlays')).ok, true)
      assert.equal(await tourFrame.evaluate(() => window.__mockGodot.paused), true, 'closing modal while chat-input active MUST stay paused')
      assert.deepEqual(await tourFrame.evaluate(() => window.__mockGodot.pauseEdges), [true], 'must not unpause while chat-input active')
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'parent-chat', 'focusGame must be suppressed while host focus is active')
      await page.evaluate(() => document.getElementById('tour-frame').focus())
      assert.equal((await sendAck(page, 'cmd.pause', { reason: 'chat-input', on: false })).ok, true)
      assert.equal(await tourFrame.evaluate(() => window.__mockGodot.paused), false, 'clearing last pause reason must resume tour')
      assert.deepEqual(await tourFrame.evaluate(() => window.__mockGodot.pauseEdges), [true, false])
      await page.waitForFunction(() => { const last = window.__host.messages.filter(m => m.t === 'tour.state').at(-1); return last && !last.paused && !last.pause_reasons.length })
      await validateAll(page); await page.close()
      console.log('[PASS] T5 Nested pause-reason set, focus suppression, joystick release & stuck-key clear')
    }

    // T6: Commands, dedupe, edge events & webgl_lost
    {
      const page = await openPage()
      await page.goto(`${hostOrigin}/host.html?locale=en&mira=1&cta=0`)
      await page.waitForFunction(() => window.__host.messages.some(m => m.t === 'tour.ready'))
      const tourFrame = tourFrameOf(page), frame = page.frameLocator('#tour-frame')
      assert.equal((await sendAck(page, 'cmd.pause', { reason: 'host', on: true })).ok, true)
      assert.equal((await sendAck(page, 'cmd.jump', { view_id: 'kitchen' })).ok, true)
      assert.equal(await tourFrame.evaluate(() => window.__mockGodot.view), 2)
      assert.equal(await tourFrame.evaluate(() => window.__mockGodot.paused), true)
      await page.waitForFunction(() => window.__host.messages.some(m => m.t === 'tour.room' && m.view_id === 'kitchen' && m.previous_view_id === 'living' && m.index === 2))
      const badView = await sendAck(page, 'cmd.jump', { view_id: 'garage' })
      assert.deepEqual({ ok: badView.ok, error: badView.error }, { ok: false, error: 'unknown_view' })
      assert.equal(await tourFrame.evaluate(() => window.__mockGodot.view), 2)
      assert.equal((await sendAck(page, 'cmd.open_photo', { photo_id: sha2 })).ok, true)
      assert.equal(await frame.locator('#viewer').isVisible(), true)
      assert.equal(await frame.locator('#viewer-img').getAttribute('src'), `photos/${sha2}.jpg`)
      await page.waitForFunction(id => window.__host.messages.some(m => m.t === 'tour.ui' && m.event === 'photo_opened' && m.photo_id === id), sha2)
      const busyJump = await sendAck(page, 'cmd.jump', { view_id: 'master' })
      assert.deepEqual({ ok: busyJump.ok, error: busyJump.error }, { ok: false, error: 'busy' })
      const badPh = await sendAck(page, 'cmd.open_photo', { photo_id: '0'.repeat(64) })
      assert.deepEqual({ ok: badPh.ok, error: badPh.error }, { ok: false, error: 'unknown_photo' })
      await frame.locator('#map').click({ force: true })
      assert.equal((await sendAck(page, 'cmd.close_overlays')).ok, true)
      for (const id of ['#viewer', '#gallery', '#plan']) assert.equal(await frame.locator(id).evaluate(el => el.hidden), true)
      assert.equal((await sendAck(page, 'cmd.set_period', { period: 3 })).ok, true)
      assert.equal(await tourFrame.evaluate(() => window.__mockGodot.period), 3)
      const badPeriod = await sendAck(page, 'cmd.set_period', { period: 9 })
      assert.deepEqual({ ok: badPeriod.ok, error: badPeriod.error }, { ok: false, error: 'invalid_period' })
      const beforeLights = await tourFrame.evaluate(() => window.__mockGodot.lit)
      assert.equal((await sendAck(page, 'cmd.toggle_lights', {}, 'dedupe_light_1')).ok, true)
      const afterLights1 = await tourFrame.evaluate(() => window.__mockGodot.lit)
      assert.equal(afterLights1, !beforeLights)
      const ackCountBefore = await page.evaluate(() => window.__host.messages.filter(m => m.t === 'tour.ack' && m.id === 'dedupe_light_1').length)
      await page.evaluate(() => window.__host.sendCmd('cmd.toggle_lights', {}, 'dedupe_light_1'))
      await page.waitForFunction(n => window.__host.messages.filter(m => m.t === 'tour.ack' && m.id === 'dedupe_light_1').length > n, ackCountBefore)
      assert.equal(await tourFrame.evaluate(() => window.__mockGodot.lit), afterLights1, 'duplicate command id must not re-execute toggle')
      assert.equal((await sendAck(page, 'cmd.toggle_curtains')).ok, true)
      assert.equal(await tourFrame.evaluate(() => window.__mockGodot.closed), true)
      await tourFrame.evaluate(() => { window.showAction('Start tap'); window.showAction(''); document.getElementById('canvas').dispatchEvent(new Event('webglcontextlost')) })
      await page.waitForFunction(() =>
        window.__host.messages.some(m => m.t === 'tour.action' && m.text === 'Start tap' && m.visible === true) &&
        window.__host.messages.some(m => m.t === 'tour.action' && m.text === null && m.visible === false) &&
        window.__host.messages.some(m => m.t === 'tour.error' && m.code === 'webgl_lost'))
      await validateAll(page); await page.close()

      const nc = await openPage({ viewport: { width: 1024, height: 640 } })
      await nc.goto(`${hostOrigin}/host.html?${new URLSearchParams({ tourSrc: `${tourOrigin}/tour.html?noCurtains=1`, locale: 'en', mira: '1', cta: '0' })}`)
      await nc.waitForFunction(() => window.__host.messages.some(m => m.t === 'tour.ready'))
      const ncAck = await sendAck(nc, 'cmd.toggle_curtains')
      assert.deepEqual({ ok: ncAck.ok, error: ncAck.error }, { ok: false, error: 'unsupported_command' })
      await nc.close()
      console.log('[PASS] T6 Commands (jump/open_photo/close_overlays/extended), dedupe, tour.room, tour.action & webgl_lost')
    }

    // T7: Mobile 390x844 framed layout
    {
      const page = await openPage(MOBILE)
      await page.goto(`${hostOrigin}/host.html?locale=vi&mira=1&cta=1`)
      await page.waitForFunction(() => window.__host.messages.some(m => m.t === 'tour.ready'))
      const layout = await tourFrameOf(page).evaluate(() => ({
        hit: document.elementFromPoint(300, 470)?.id,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        innerWidth: window.innerWidth,
        rects: ['map', 'more', 'help', 'mira', 'pad', 'dock-toggle', 'look-pad'].map(id => {
          const r = document.getElementById(id).getBoundingClientRect()
          return { id, left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
        }),
      }))
      assert.equal(layout.hit, 'canvas', 'framed mobile 390x844 swipe-to-look must hit canvas')
      assert.equal(layout.overflow, false, 'framed mobile 390x844 must have no horizontal scroll')
      for (const r of layout.rects) {
        assert(r.width >= 44 && r.height >= 44, `${r.id} tap target too small: ${r.width}x${r.height}`)
        assert(r.left >= 0 && r.right <= layout.innerWidth + 1, `${r.id} overflows viewport`)
      }
      for (const a of layout.rects) for (const b of layout.rects) {
        if (a !== b) assert(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top, a.id + ' overlaps ' + b.id)
      }
      await page.close()
      console.log('[PASS] T7 Mobile 390x844 framed layout (swipe-to-look hits canvas, 0 overflow, >=44px non-overlapping tools)')
    }

    // T8: Real React drawer, stage, and host
    if (!existsSync(join(root, 'app/node_modules'))) throw new Error('T8 needs the packages of app/: run npm ci in app/')
    const initState = () => {
      // This fixture enters the tour directly. Chrome can classify even loopback as 3G
      // and insert a download confirmation before the iframe exists.
      if (window === window.top) Object.defineProperty(navigator, 'connection', { value: { effectiveType: '4g' } })
      localStorage.setItem('mirasa.hud.hinted', '1')
      window.addEventListener('message', e => { if (e.data?.t === 'tour.state') window.lastState = e.data })
    }
    for (const live of exported ? [false, true] : [false]) {
      fixture = await stageFixture(root, tourOrigin, tourOrigin + (live ? '/game/index.html' : '/tour.html?nativeLook'))
      for (const mobile of [true, false]) {
        const page = await openPage(mobile ? MOBILE : DESKTOP)
        await page.addInitScript(initState)
        await page.route(hostOrigin + '/api/account/summary', route => route.fulfill({ json: { authenticated: false } }))
        await page.goto(hostOrigin + '/stage')
        const enter = page.getByTestId('tour-enter')
        if (mobile) await enter.tap(); else await enter.click()
        const frame = await page.getByTestId('tour-iframe').elementHandle().then(el => el.contentFrame())
        await testStage(page, frame, mobile, exported && !live ? null : process.env.MIRASA_HUD_SHOTS)
        await page.close()
        console.log('[PASS] T8 React stage, controls, Mira pause and canvas return', mobile ? 'mobile' : 'desktop', live ? 'local export' : 'mock engine')
      }
    }

    // T9: Chat window (no error hooks: one request is meant to fail)
    {
      const page = await openPage({ viewport: { width: 1280, height: 1400 } }, false)
      await page.addInitScript(initState)
      fixture = await stageFixture(root, tourOrigin, tourOrigin + '/tour.html?nativeLook')
      await testChatBox(page, hostOrigin)
      await page.close()
      console.log('[PASS] T9 Chat window: behind the tour, newest room wins, one question at a time, retry and expired sign-in')
    }

    assert.deepEqual(errors, [], `Unexpected browser errors: ${errors.join('; ')}`)
    console.log('Mirasa mirasa.tour/1 framed cross-origin + standalone HUD bridge suite PASSED (0 errors)')
  } finally {
    await browser.close(); tourServer.close(); hostServer.close(); evilServer.close()
  }
}

await runBridgeSuite()
