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
import { launch } from './chrome.mjs'

// ---------- Framed cross-origin mirasa.tour/1 bridge + standalone HUD verification ----------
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
  assert.equal(typeof msg, 'object')
  assert.notEqual(msg, null)
  assert.equal(msg.p, PROTOCOL, `bad protocol: ${JSON.stringify(msg)}`)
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
    assert(Array.isArray(msg.views) && msg.views.length > 0)
    for (const v of msg.views) {
      assert.deepEqual(Object.keys(v).sort(), ['id', 'label'])
      assert.match(v.id, VIEW_ID_RE)
    }
    assert(Array.isArray(msg.photos))
    for (const p of msg.photos) {
      assert.deepEqual(Object.keys(p).sort(), ['id', 'label', 'view'])
      assert.match(p.id, PHOTO_ID_RE)
      assert(p.view === null || VIEW_ID_RE.test(p.view))
    }
  } else if (msg.t === 'tour.state') {
    assert.match(msg.view_id, VIEW_ID_RE)
    assert([0, 1, 2, 3].includes(msg.period))
    for (const k of ['lights', 'curtains', 'paused', 'map_open']) assert.equal(typeof msg[k], 'boolean')
    assert(Array.isArray(msg.pause_reasons) && msg.pause_reasons.length <= 5)
    for (const r of msg.pause_reasons) assert(PAUSE_REASONS.includes(r))
  } else if (msg.t === 'tour.ui') {
    assert(UI_EVENTS.includes(msg.event))
    if (msg.photo_id !== undefined) assert.match(msg.photo_id, PHOTO_ID_RE)
    if (msg.modal !== undefined) assert(['guide', 'gallery', 'viewer'].includes(msg.modal))
  } else if (msg.t === 'tour.ack') {
    assert.match(msg.id, CMD_ID_RE)
    assert.equal(typeof msg.ok, 'boolean')
    if (msg.error !== undefined) assert(ACK_ERRORS.includes(msg.error))
  } else if (msg.t === 'tour.error') {
    assert(['webgl_lost', 'boot_failed'].includes(msg.code))
  } else if (msg.t === 'tour.room') {
    assert.match(msg.view_id, VIEW_ID_RE)
    assert(msg.previous_view_id === null || VIEW_ID_RE.test(msg.previous_view_id))
    assert(Number.isInteger(msg.index) && msg.index >= 0)
  } else if (msg.t === 'tour.action') {
    assert(msg.text === null || typeof msg.text === 'string')
    assert.equal(typeof msg.visible, 'boolean')
  }
}

// Minimal valid 1x1 JPEG and 1x1 PNG buffers (deterministic hashes).
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)
const TINY_JPG_1 = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==',
  'base64',
)
const TINY_JPG_2 = Buffer.concat([TINY_JPG_1, Buffer.from([0x00])])

function listen(server, host) {
  return new Promise((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(0, host, () => resolvePromise(server.address().port))
  })
}

// Bundle the same components used by /p/[slug]. Only the account response and
// listing props are fixtures. The cross-origin iframe uses the real HUD.
async function stageFixture(root, tourOrigin, src) {
  const app = join(root, 'app')
  const require = createRequire(join(app, 'package.json'))
  const from = join(app, 'src/app/globals.css')
  const { css } = await require('postcss')([require('@tailwindcss/postcss')({ base: app })])
    .process(await readFile(from, 'utf8'), { from })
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
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>${css}</style><main></main><script>${bundle.outputFiles[0].text}</script>`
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
  await page.getByTestId('mira-launcher-tour').waitFor({state:'detached'})
  assert.equal(await frame.locator('#dock-panel').isVisible(), false)
  assert.equal(await frame.locator('#look-pad').isVisible(), mobile)
  assert.equal(await frame.locator('#pad').isVisible(), mobile)
  assert.equal(await frame.locator('#legend').isVisible(), !mobile)
  assert(await frame.evaluate(() => document.elementFromPoint(innerWidth * .72, innerHeight * .55)?.id === 'canvas'))
  // Allow the cross-origin frame to paint after the stage switches from poster to live.
  await frame.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
  await capture(mobile ? 'mobile-dualstick' : 'desktop-collapsed')
  await hit('#dock-toggle')
  for (const id of ['room','lights','drape','time']) await frame.locator('#' + id).waitFor()
  if (mobile) await capture('mobile-launcher-open')
  await hit('#lights')
  await frame.locator('#lights[aria-pressed=false]').waitFor()
  await hit('#lights')
  await frame.locator('#lights[aria-pressed=true]').waitFor()
  await hit('#drape')
  await frame.locator('#drape[aria-pressed=true]').waitFor()
  await hit('#time')
  await frame.locator('#time[data-period="2"]').waitFor()
  await frame.locator('#room').selectOption({ label: 'kitchen' })
  assert.equal(await frame.locator('#current-room').textContent(), 'kitchen')
  await hit('#dock-toggle')
  await frame.locator('#dock-panel').waitFor()
  const outside = await frame.locator('#canvas').boundingBox()
  const y = outside.y + outside.height / 2
  if (mobile) await page.touchscreen.tap(outside.x + 40, y)
  else await page.mouse.click(outside.x + 40, y)
  await frame.locator('#dock-panel').waitFor({ state:'hidden' })
  assert.equal(await frame.locator('#dock-toggle').getAttribute('aria-expanded'), 'false')
  assert.equal(await frame.evaluate(() => document.activeElement.id), 'canvas')
  if (mobile) {
    const cdp = await page.context().newCDPSession(page)
    const send = (type, ...touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints })
    const box = await frame.locator('#look-pad').boundingBox()
    const point = { x: box.x + 44, y: box.y + 44, id: 31 }
    await hit('#map')
    await frame.waitForFunction(() => document.querySelector('#player').style.transform)
    const mock = await frame.evaluate(() => !!window.__mockGodot)
    const turns = () => frame.evaluate(() => window.__mockGodot?.turns.length ?? document.querySelector('#player').style.transform)
    const initial = await turns()
    await send('touchStart', point)
    await send('touchMove', { ...point, x: point.x + 23, y: point.y - 10 })
    if (mock) {
      await frame.waitForFunction(() => window.__mockGodot.turns.length >= 4)
      assert(await frame.evaluate(() => window.__mockGodot.turns.every(([op, x, y]) => op === 'look' && x >= 0 && y <= 0)))
    } else {
      await frame.waitForFunction(start => document.querySelector('#player').style.transform !== start, initial)
    }
    await send('touchEnd')
    const settle = () => frame.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done)))))
    await settle()
    const stopped = await turns()
    await settle()
    assert.equal(await turns(), stopped)
    if (mock) {
      await send('touchStart', point)
      await send('touchMove', { ...point, x: point.x - 20 })
      await frame.waitForFunction(n => window.__mockGodot.turns.length > n, stopped)
      await send('touchCancel')
      const cancelled = await turns()
      await settle()
      assert.equal(await turns(), cancelled)
    }
    assert.equal(await frame.locator('#look-stick').evaluate(el => el.style.transform), '')
    await hit('#map')
  }
  const drawer = page.getByTestId('mira-drawer')
  await hit('#mira')
  await drawer.waitFor()
  const panel = await drawer.boundingBox()
  const shell = await page.getByTestId('tour-shell').boundingBox()
  assert(Math.abs(panel.x + panel.width - shell.x - shell.width) < 1 && panel.x > shell.x)
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  if (!mobile) await capture('desktop-mira-open')
  // The tour is a window over the whole page, which stays where it was.
  const view = page.viewportSize()
  assert.deepEqual([shell.x, shell.y, shell.width, shell.height], [0, 0, view.width, view.height])
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).overflow), 'hidden')
  const reasons = async names => page.waitForFunction(names => names.every(r => window.lastState?.pause_reasons.includes(r)), names)
  await reasons(['host'])
  await activate(page.getByTestId('mira-input'))
  await reasons(['host','chat-input'])
  if (mobile) await activate(page.getByTestId('mira-close'))
  else await page.keyboard.press('Escape')
  await drawer.waitFor({state:'hidden'})
  await page.waitForFunction(() => window.lastState?.paused === false)
  await frame.waitForFunction(() => document.hasFocus() && document.activeElement.id === 'canvas')
  if (!mobile) {
    await hit('#mira')
    await drawer.waitFor()
    await hit('#mira')
    await drawer.waitFor({state:'hidden'})
    await frame.waitForFunction(() => document.hasFocus() && document.activeElement.id === 'canvas')
    await page.keyboard.press('p')
    await frame.locator('#guide').waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await frame.evaluate(() => document.activeElement.id), 'canvas')
    // Nothing on the page behind takes the focus. Esc outside the frame closes the window.
    await page.evaluate(() => { const b = document.body.appendChild(document.createElement('button')); b.id = 'behind'; b.focus() })
    assert.equal(await page.evaluate(() => document.activeElement.dataset.testid), 'tour-shell')
    await page.keyboard.press('Escape')
  } else await activate(page.getByTestId('tour-exit'))
  await page.getByTestId('tour-shell').waitFor({ state:'detached' })
  await page.waitForFunction(() => document.activeElement.dataset.testid === 'tour-enter')
  assert.notEqual(await page.evaluate(() => getComputedStyle(document.documentElement).overflow), 'hidden')
}

// The chat window beside a running tour, for a visitor who is signed in.
async function testChatBox(page, origin) {
  const sent = [], replies = []
  let release
  const answer = (conversation_id, text) => ({ json:{ ok:true, turn_id:text, conversation_id, text, charged:true, messages_remaining:5 } })
  const balance = { available:5, reserved:0, consumed:0 }
  await page.route(origin + '/api/account/summary', r => r.fulfill({ json:{ authenticated:true, completed:true, balances:{ tour_credit:balance, chat_message:balance }, referral:{} } }))
  await page.route(origin + '/api/mira/quick', r => r.fulfill({ status:503, json:{} }))
  await page.route(origin + '/api/mira/turn', async r => {
    sent.push(r.request().postDataJSON())
    const reply = replies.shift()
    if (reply === 'hold') { await new Promise(done => { release = done }); return r.fulfill(answer('conversation-a', 'first')) }
    return reply ? r.fulfill(reply) : r.abort()
  })
  // The frame is slow, so the second wish comes before the tour can take the first.
  await page.route('**/tour.html*', async r => { await new Promise(done => setTimeout(done, 700)); await r.continue() })
  await page.goto(origin + '/stage?box')
  await page.getByTestId('tour-enter').click()
  await page.getByTestId('tour-iframe').waitFor()
  await page.evaluate(() => dispatchEvent(new CustomEvent('mirasa:tour-jump', { detail:{ viewId:'kitchen' } })))
  await page.waitForFunction(() => window.lastState)
  await page.waitForTimeout(500)
  assert.equal(await page.evaluate(() => window.lastState.view_id), 'kitchen', 'the newer wish wins')

  const input = page.getByTestId('mira-input'), send = page.getByTestId('mira-send'), log = page.getByRole('log')
  // The chat on the page lies behind the tour. It is there again when the tour closes.
  await input.focus()
  assert.equal(await page.evaluate(() => document.activeElement.dataset.testid), 'tour-shell')
  await page.getByTestId('tour-exit').click()
  await page.getByTestId('tour-shell').waitFor({ state:'detached' })

  const until = async n => { for (let i = 0; sent.length < n; i++) { assert(i < 200, 'nothing sent'); await page.waitForTimeout(25) } }
  // Lost on the way, then a question in a conversation, then the lost one again.
  await input.fill('one'); await send.click()
  await log.getByRole('button', { name:/retry|try again/i }).waitFor()
  replies.push('hold')
  await input.fill('two'); await send.click()
  await until(2)
  await input.fill('three'); await input.press('Enter')
  await page.waitForTimeout(200)
  assert.equal(sent.length, 2, 'one question at a time')
  assert.equal(await input.inputValue(), 'three', 'what waits is kept')
  release()
  await log.getByText('first', { exact:true }).waitFor()
  replies.push(answer('conversation-b', 'late'))
  await log.getByRole('button', { name:/retry|try again/i }).click()
  await log.getByText('late', { exact:true }).waitFor()
  assert.deepEqual(sent[2], sent[0], 'a retry is the same request, or it is paid twice')
  replies.push({ status:401, json:{ ok:false, error:'unauthenticated' } })
  await send.click()
  await log.locator('a[href*="signin"]').waitFor()
  assert.equal(sent[3].conversation_id, 'conversation-a', 'a late retry does not move the conversation')
  assert.equal(await page.evaluate(() => sessionStorage.getItem('mirasa:mira-draft:fixture')), 'three', 'the question outlives signing in')
}

async function runBridgeSuite() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
  const [hudCss, hudHtml, hudJs] = await Promise.all([
    readFile(join(root, 'web/godot-hud.css'), 'utf8'),
    readFile(join(root, 'web/godot-hud.html'), 'utf8'),
    readFile(join(root, 'web/godot-controls.js'), 'utf8'),
  ])

  const sha1 = createHash('sha256').update(TINY_JPG_1).digest('hex')
  const sha2 = createHash('sha256').update(TINY_JPG_2).digest('hex')
  const photoFiles = new Map([
    [`/photos/${sha1}.jpg`, TINY_JPG_1],
    [`/photos/${sha2}.jpg`, TINY_JPG_2],
  ])

  const makeSpec = (noCurtains = false) => ({
    title: 'Sample home',
    views: [
      ['living', [0, 0, 0]],
      ['balcony', [1, 0, 0]],
      ['kitchen', [2, 0, 0]],
      ['master', [3, 0, 0]],
      ['ensuite', [4, 0, 0]],
      ['living_dining', [5, 0, 0]],
    ],
    bounds: { min: [-5, -5], max: [5, 5] },
    mapInset: [0.08, 0.08],
    curtains: noCurtains ? [] : ['living'],
    photos: [
      { src: `photos/${sha1}.jpg`, label: 'Living Dining', view: 'living_dining' },
      { src: `photos/${sha2}.jpg`, label: 'Kitchen Counter', view: 'kitchen' },
    ],
  })

  function buildTourHtml(delayAttachMs, noCurtains) {
    const specJson = JSON.stringify(makeSpec(noCurtains))
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
html,body{margin:0;height:100%;overflow:hidden;background:#101318}
#canvas{display:block;width:100%;height:100%;outline:none}
#tour[hidden]{display:none}
${hudCss}
</style></head><body>
<canvas id="canvas" tabindex="0"></canvas>
<div id="tour" hidden>${hudHtml}</div>
<script>${hudJs}</script>
<script>
(() => {
  const spec = ${specJson};
  const mock = {
    calls: [],
    pauseEdges: [],
    paused: false,
    move: [0, 0],
    turns: [],
    heldKeys: [],
    pos: [0, 0, 0],
    period: 1,
    lit: true,
    closed: false,
    view: 0,
    map: false,
    attached: false,
  };
  window.__mockGodot = mock;
  document.addEventListener('keydown', e => {
    if (mock.paused) return;
    if (/^Key[WASD]$|^Arrow/.test(e.code) && !mock.heldKeys.includes(e.code)) {
      mock.heldKeys.push(e.code);
      mock.pos[0] += 0.25;
      window.placePlayer?.(mock.pos[0], mock.pos[1], mock.pos[2]);
    }
  });
  document.addEventListener('keyup', e => {
    mock.heldKeys = mock.heldKeys.filter(k => k !== e.code);
  });
  // Mirror Godot Web's window pointermove and button-mask behavior.
  const surface = document.getElementById('canvas');
  let dragging = false;
  surface.onmousedown = () => { dragging = true };
  window.addEventListener('mouseup', () => { dragging = false });
  window.addEventListener('pointermove', e => {
    if (dragging && !mock.paused) mock.turns.push(['drag', e.movementX, e.movementY]);
  });
  const command = (...args) => {
    mock.calls.push(args);
    const [op, a, b] = args;
    if (op === 'pause') {
      mock.paused = Boolean(a);
      mock.pauseEdges.push(mock.paused);
      if (mock.paused) {
        mock.heldKeys = [];
        mock.move = [0, 0];
      }
    } else if (op === 'look') {
      mock.turns.push(args);
    } else if (op === 'move') {
      mock.move = [Number(a) || 0, Number(b) || 0];
      if (!mock.paused && (mock.move[0] || mock.move[1])) {
        mock.pos[0] += mock.move[0] * 0.5;
        mock.pos[1] += mock.move[1] * 0.5;
        window.placePlayer?.(mock.pos[0], mock.pos[1], mock.pos[2]);
      }
    } else if (op === 'jump') {
      mock.view = Number(a);
      window.syncTour?.(mock.period, mock.lit, mock.closed, mock.view);
    } else if (op === 'period') {
      mock.period = Number(a);
      window.syncTour?.(mock.period, mock.lit, mock.closed, mock.view);
    } else if (op === 'lights') {
      mock.lit = !mock.lit;
      window.syncTour?.(mock.period, mock.lit, mock.closed, mock.view);
    } else if (op === 'curtains') {
      mock.closed = !mock.closed;
      window.syncTour?.(mock.period, mock.lit, mock.closed, mock.view);
    } else if (op === 'map') {
      mock.map = Boolean(a);
      if (mock.map) window.placePlayer?.(mock.pos[0], mock.pos[1], mock.pos[2]);
    }
  };
  const boot = () => {
    mock.attached = true;
    window.attachTour(command, JSON.stringify(spec), location.search.includes('nativeLook'));
    window.placePlayer?.(mock.pos[0], mock.pos[1], mock.pos[2]);
  };
  const delay = ${Number(delayAttachMs) || 0};
  if (delay > 0) setTimeout(boot, delay);
  else boot();
})();
</script></body></html>`
  }

  let hostsMode = 'normal' // 'normal' | '404' | 'wildcard'
  let hostsFetches = 0
  let hostOrigin = ''
  let tourOrigin = ''

  const exported = process.env.MIRASA_HUD_EXPORT
  const tourServer = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://localhost')
    if (u.pathname === '/favicon.ico') {
      res.writeHead(204)
      res.end()
      return
    }
    if (exported && u.pathname.startsWith('/game/')) {
      const file = u.pathname.slice('/game/'.length)
      const types = { html:'text/html; charset=utf-8', js:'text/javascript', wasm:'application/wasm', pck:'application/octet-stream', png:'image/png', jpg:'image/jpeg' }
      if (!/^(?:index(?:\.[a-z0-9-]+)+|blueprint\.png|photos\/[a-f0-9]{64}\.jpg)$/.test(file)) {
        res.writeHead(404).end()
        return
      }
      try {
        let body = await readFile(join(exported, file))
        if (file === 'index.html' && !body.includes('id="enfilade"')) {
          body = body.toString()
            .replace(/\/\* Mirasa Godot Web HUD[^]*?(?=#tour\[hidden\])/, () => hudCss)
            .replace(/<div id="tour" hidden>[^]*?<\/script><\/body>/, () =>
              '<div id="tour" hidden>' + hudHtml + '</div><script>' + hudJs + '</script></body>')
        }
        res.writeHead(200, { 'content-type':types[file.split('.').at(-1)] || 'application/octet-stream' })
        res.end(body)
      } catch { res.writeHead(404).end() }
      return
    }
    if (u.pathname === '/hosts.json') {
      hostsFetches += 1
      if (hostsMode === '404') {
        res.writeHead(404, { 'content-type': 'text/plain' })
        res.end('Not found')
        return
      }
      const body = hostsMode === 'wildcard'
        ? JSON.stringify({ origins: ['*', 'null', 'javascript:alert(1)'] })
        : JSON.stringify({ origins: [hostOrigin] })
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(body)
      return
    }
    if (u.pathname === '/tour.html') {
      const delay = Number(u.searchParams.get('delayAttach') || 0)
      const noCurtains = u.searchParams.get('noCurtains') === '1'
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(buildTourHtml(delay, noCurtains))
      return
    }
    if (u.pathname === '/blueprint.png') {
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(TINY_PNG)
      return
    }
    if (photoFiles.has(u.pathname)) {
      res.writeHead(200, { 'content-type': 'image/jpeg' })
      res.end(photoFiles.get(u.pathname))
      return
    }
    res.writeHead(404)
    res.end('not found')
  })

  let fixture
  const icon = await readFile(join(root, 'app/public/brand/icon.svg'))
  const hostServer = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (u.pathname === '/favicon.ico') {
      res.writeHead(204)
      res.end()
      return
    }
    if (u.pathname === '/stage') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(fixture)
      return
    }
    if (u.pathname === '/brand/icon.svg') {
      res.writeHead(200, { 'content-type': 'image/svg+xml' })
      res.end(icon)
      return
    }
    if (u.pathname === '/sibling.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><body><script>
        window.addEventListener('message', e => {
          if (e.data && e.data.spoof) {
            window.parent.frames[0].postMessage(e.data.spoof, e.data.targetOrigin);
          }
        });
      </script></body></html>`)
      return
    }
    if (u.pathname === '/host.html') {
      const tourSrc = u.searchParams.get('tourSrc') || `${tourOrigin}/tour.html`
      const delayReady = Number(u.searchParams.get('delayReady') || 0)
      const locale = u.searchParams.get('locale') || 'vi'
      const mira = u.searchParams.get('mira') !== '0'
      const cta = u.searchParams.get('cta') === '1'
      const nonce = randomBytes(18).toString('base64url')
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>html,body{margin:0;height:100%;display:flex;flex-direction:column;background:#111}
#bar{display:flex;gap:8px;padding:4px 8px;background:#222;color:#fff}
#tour-frame{flex:1;width:100%;border:0}
#sibling-frame{display:none}</style></head><body>
<div id="bar"><input id="parent-chat" type="text" placeholder="Ask Mira..."></div>
<iframe id="tour-frame" referrerpolicy="no-referrer"></iframe>
<iframe id="sibling-frame" src="/sibling.html"></iframe>
<script>
(() => {
  const TOUR_ORIGIN = ${JSON.stringify(tourOrigin)};
  const NONCE = ${JSON.stringify(nonce)};
  const LOCALE = ${JSON.stringify(locale)};
  const FEATURES = ${JSON.stringify({ mira, cta })};
  const DELAY_READY = ${delayReady};
  const iframe = document.getElementById('tour-frame');
  const sibling = document.getElementById('sibling-frame');
  const state = {
    nonce: NONCE,
    tourOrigin: TOUR_ORIGIN,
    messages: [],
    hellos: 0,
    readySent: false,
    sendRaw(msg, targetOrigin = TOUR_ORIGIN) {
      iframe.contentWindow.postMessage(msg, targetOrigin);
    },
    sendCmd(t, payload = {}, id) {
      const cmdId = id || ('cmd_' + (++seq));
      iframe.contentWindow.postMessage({ p: 'mirasa.tour/1', t, n: NONCE, id: cmdId, ...payload }, TOUR_ORIGIN);
      return cmdId;
    },
    spoofFromSibling(msg) {
      sibling.contentWindow.postMessage({ spoof: msg, targetOrigin: TOUR_ORIGIN }, location.origin);
    },
  };
  let seq = 0;
  window.__host = state;
  window.addEventListener('message', e => {
    if (e.origin !== TOUR_ORIGIN || e.source !== iframe.contentWindow) return;
    state.messages.push(e.data);
    if (e.data && e.data.p === 'mirasa.tour/1' && e.data.t === 'tour.hello') {
      state.hellos += 1;
      const reply = () => {
        state.readySent = true;
        iframe.contentWindow.postMessage({
          p: 'mirasa.tour/1',
          t: 'host.ready',
          n: NONCE,
          locale: LOCALE,
          features: FEATURES,
        }, TOUR_ORIGIN);
      };
      if (DELAY_READY > 0 && !state.readySent) {
        if (state.hellos === 1) setTimeout(reply, DELAY_READY);
      } else {
        reply();
      }
    }
  });
  iframe.src = ${JSON.stringify(tourSrc)};
})();
</script></body></html>`)
      return
    }
    res.writeHead(404)
    res.end('not found')
  })

  const evilServer = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (u.pathname === '/favicon.ico') {
      res.writeHead(204)
      res.end()
      return
    }
    if (u.pathname === '/evil.html') {
      const tourSrc = `${tourOrigin}/tour.html`
      const nonce = randomBytes(18).toString('base64url')
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><body style="margin:0;height:100vh">
<iframe id="tour-frame" src="${tourSrc}" referrerpolicy="no-referrer" style="width:100%;height:100%;border:0"></iframe>
<script>
  const iframe = document.getElementById('tour-frame');
  const received = [];
  window.__evil = { received, sendSpoof() {
    iframe.contentWindow.postMessage({ p: 'mirasa.tour/1', t: 'host.ready', n: ${JSON.stringify(nonce)}, locale: 'en', features: { mira: true, cta: true } }, ${JSON.stringify(tourOrigin)});
    iframe.contentWindow.postMessage({ p: 'mirasa.tour/1', t: 'cmd.jump', n: ${JSON.stringify(nonce)}, id: 'evil_1', view_id: 'kitchen' }, ${JSON.stringify(tourOrigin)});
  }};
  window.addEventListener('message', e => received.push({ origin: e.origin, data: e.data }));
</script></body></html>`)
      return
    }
    res.writeHead(404)
    res.end('not found')
  })

  const [tourPort, hostPort, evilPort] = await Promise.all([
    listen(tourServer, 'localhost'),
    listen(hostServer, '127.0.0.1'),
    listen(evilServer, '127.0.0.1'),
  ])
  tourOrigin = `http://localhost:${tourPort}`
  hostOrigin = `http://127.0.0.1:${hostPort}`
  const evilOrigin = `http://127.0.0.1:${evilPort}`
  assert.notEqual(tourOrigin, hostOrigin)

  const browser = await launch()
  const errors = []
  const attachErrorHooks = page => {
    page.on('pageerror', e => errors.push(`pageerror: ${e.message}`))
    page.on('console', m => { if (m.type() === 'error') errors.push(`console.error: ${m.text()}`) })
  }

  try {
    // 1. Standalone mode (window.parent === window): mobile 390x844 + desktop 1280x800
    hostsFetches = 0
    {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
      attachErrorHooks(page)
      await page.goto(`${tourOrigin}/tour.html`)
      await page.waitForSelector('#dock-toggle')
      assert.equal(hostsFetches, 0, 'standalone mode must NOT fetch /hosts.json')
      assert.equal(await page.locator('#mira').evaluate(el => el.hidden), true, 'standalone must hide #mira')
      assert.equal(await page.locator('#guide-cta-wrap').evaluate(el => el.hidden), true, 'standalone must hide guide CTA')
      // Mobile swipe-to-look canvas hit-test & zero horizontal scroll
      const hit = await page.evaluate(() => ({
        tag: document.elementFromPoint(300, 470)?.id,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      }))
      assert.equal(hit.tag, 'canvas', 'standalone mobile swipe-to-look must hit canvas')
      assert.equal(hit.overflow, false, 'standalone mobile must have no horizontal scroll')
      // Map + touch stick drag + gallery + guide pause/unpause
      await page.tap('#map')
      const before = await page.locator('#player').getAttribute('style')
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 72, y: 762, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 72, y: 712, id: 1 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      assert.notEqual(await page.locator('#player').getAttribute('style'), before, 'touch stick should move player')
      await page.tap('#help')
      assert.equal(await page.evaluate(() => window.__mockGodot.paused), true)
      await page.tap('#guide-close')
      assert.equal(await page.evaluate(() => window.__mockGodot.paused), false)
      await page.tap('#more')
      await page.locator('.hud-shot').first().tap()
      assert.equal(await page.locator('#viewer').evaluate(el => el.hidden), false)
      await page.tap('#viewer-close')
      await page.tap('#close')
      await page.close()

      const desktop = await browser.newPage({ viewport: { width: 1280, height: 800 } })
      attachErrorHooks(desktop)
      await desktop.goto(`${tourOrigin}/tour.html`)
      await desktop.waitForSelector('#dock-toggle')
      assert.equal(hostsFetches, 0, 'standalone desktop must NOT fetch /hosts.json')
      assert.equal(await desktop.locator('#look-pad').isVisible(), false)
      assert(await desktop.locator('#legend').isVisible())
      await desktop.keyboard.press('m')
      await desktop.click('#dock-toggle')
      await desktop.keyboard.press('Escape')
      assert.equal(await desktop.locator('#dock-panel').isVisible(), false)
      assert(await desktop.locator('#plan').isVisible())
      await desktop.keyboard.press('p')
      await desktop.waitForSelector('#guide', { state: 'visible' })
      await desktop.keyboard.press('Escape')
      await desktop.waitForSelector('#guide', { state: 'hidden' })
      assert.equal(await desktop.evaluate(() => document.activeElement?.id), 'canvas', 'Esc returns focus to canvas')
      assert.equal(await desktop.locator('#plan').isVisible(), true)
      await desktop.keyboard.press('Escape')
      assert.equal(await desktop.locator('#plan').isVisible(), false)
      await desktop.close()
      console.log('[PASS] T1 Standalone mode (mobile 390x844 + desktop 1280x800, 0 /hosts.json, #mira & CTA hidden)')
    }

    // 2. Framed Order A: host.ready BEFORE attachTour (delayAttach=350), vi + mira + cta
    {
      hostsFetches = 0
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
      attachErrorHooks(page)
      const q = new URLSearchParams({
        tourSrc: `${tourOrigin}/tour.html?delayAttach=350`,
        locale: 'vi',
        mira: '1',
        cta: '1',
      })
      await page.goto(`${hostOrigin}/host.html?${q}`)
      await page.waitForFunction(() => window.__host.readySent === true)
      const frame = page.frameLocator('#tour-frame')
      // Early command before attachTour must return not_ready ack.
      const earlyId = await page.evaluate(() => window.__host.sendCmd('cmd.jump', { view_id: 'kitchen' }, 'early_1'))
      await page.waitForFunction(id => window.__host.messages.some(m => m.t === 'tour.ack' && m.id === id), earlyId)
      const earlyAck = await page.evaluate(id => window.__host.messages.find(m => m.t === 'tour.ack' && m.id === id), earlyId)
      assert.deepEqual({ ok: earlyAck.ok, error: earlyAck.error }, { ok: false, error: 'not_ready' })
      // Wait for attachTour -> buffered tour.ready + initial tour.state flush.
      await page.waitForFunction(() => window.__host.messages.some(m => m.t === 'tour.ready') && window.__host.messages.some(m => m.t === 'tour.state'))
      assert.equal(hostsFetches, 1, 'framed tour must fetch /hosts.json once')
      const readyMsg = await page.evaluate(() => window.__host.messages.find(m => m.t === 'tour.ready'))
      assert.equal(readyMsg.views[0].id, 'living')
      assert.equal(readyMsg.photos[0].id, sha1)
      assert.equal(await frame.locator('#current-room').textContent(), 'Phòng khách')
      assert.equal(await frame.locator('#help .hud-lbl').textContent(), 'Hướng dẫn')
      // Check localized VI #mira and #guide-cta controls
      assert.equal(await frame.locator('#mira').isVisible(), true)
      assert.equal(await frame.locator('#mira .hud-lbl').textContent(), 'Hỏi Mira')
      await frame.locator('#mira').click()
      await page.waitForFunction(() => window.__host.messages.some(m => m.t === 'tour.ui' && m.event === 'mira_button'))
      await frame.locator('#help').click()
      assert.equal(await frame.locator('#guide-cta').isVisible(), true)
      assert.equal(await frame.locator('#guide-cta').textContent(), 'Tour 3D đầu tiên miễn phí — đăng căn của bạn')
      await frame.locator('#guide-cta').click()
      await page.waitForFunction(() => window.__host.messages.some(m => m.t === 'tour.ui' && m.event === 'cta_click'))
      const allA = await page.evaluate(() => window.__host.messages)
      for (const m of allA) assertValidTourMessage(m)
      await page.close()
      console.log('[PASS] T2 Handshake Order A (host.ready before attachTour, early not_ready ack, VI #mira & CTA)')
    }

    // 3. Framed Order B: attachTour BEFORE host.ready (delayReady=350 -> hello retry), en + mira + no cta
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
      attachErrorHooks(page)
      const q = new URLSearchParams({
        tourSrc: `${tourOrigin}/tour.html?lang=vi`,
        delayReady: '350',
        locale: 'en',
        mira: '1',
        cta: '0',
      })
      await page.goto(`${hostOrigin}/host.html?${q}`)
      await page.waitForFunction(() => window.__host.messages.some(m => m.t === 'tour.ready') && window.__host.messages.some(m => m.t === 'tour.state'))
      const hellos = await page.evaluate(() => window.__host.hellos)
      assert(hellos >= 2, `expected hello retries while host.ready delayed, got ${hellos}`)
      const frame = page.frameLocator('#tour-frame')
      assert.equal(await frame.locator('#mira').isVisible(), true)
      assert.equal(await frame.locator('#dock-toggle .hud-cap').textContent(), 'Controls')
      assert.equal(await frame.locator('#map .hud-lbl').textContent(), 'Map')
      assert.equal(await frame.locator('#mira .hud-lbl').textContent(), 'Ask Mira')
      assert.equal(await frame.locator('#guide-cta-wrap').evaluate(el => el.hidden), true, 'CTA must stay hidden when features.cta=false')
      const allB = await page.evaluate(() => window.__host.messages)
      for (const m of allB) assertValidTourMessage(m)
      await page.close()
      console.log('[PASS] T3 Handshake Order B (attachTour before host.ready, hello retry, EN #mira, CTA hidden)')
    }

    // 4. Security & Spoofing: wrong origin, wrong source, wrong nonce, duplicate host.ready, >16 KiB, unknown keys, fail-closed /hosts.json
    {
      // 4a. Wrong origin framing
      const evilPage = await browser.newPage({ viewport: { width: 1024, height: 640 } })
      attachErrorHooks(evilPage)
      await evilPage.goto(`${evilOrigin}/evil.html`)
      await evilPage.waitForTimeout(450)
      await evilPage.evaluate(() => window.__evil.sendSpoof())
      await evilPage.waitForTimeout(200)
      const evilState = await evilPage.evaluate(() => ({
        received: window.__evil.received.length,
      }))
      const evilFrame = evilPage.frames().find(f => f.url().startsWith(tourOrigin))
      assert.equal(evilState.received, 0, 'tour must NOT post to non-allowlisted parent origin')
      assert.equal(await evilFrame.evaluate(() => window.__mockGodot.view), 0, 'evil origin cmd.jump must be ignored')
      assert.equal(await evilFrame.locator('#mira').evaluate(el => el.hidden), true, 'evil origin must not enable #mira')
      await evilPage.close()

      // 4b. Wrong source, wrong nonce, duplicate host.ready, >16 KiB, unknown key on valid parent
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
      attachErrorHooks(page)
      await page.goto(`${hostOrigin}/host.html?locale=en&mira=1&cta=0`)
      await page.waitForFunction(() => window.__host.messages.some(m => m.t === 'tour.ready'))
      const tourFrame = page.frames().find(f => f.url().startsWith(tourOrigin))

      await page.evaluate(() => {
        // Wrong source (same host origin sibling iframe, valid nonce)
        window.__host.spoofFromSibling({ p: 'mirasa.tour/1', t: 'cmd.jump', n: window.__host.nonce, id: 'spoof_src', view_id: 'kitchen' })
        // Wrong nonce (real parent)
        window.__host.sendRaw({ p: 'mirasa.tour/1', t: 'cmd.jump', n: 'Z'.repeat(24), id: 'spoof_nonce', view_id: 'kitchen' })
        // Duplicate host.ready attempting to replace nonce
        window.__host.sendRaw({ p: 'mirasa.tour/1', t: 'host.ready', n: 'Y'.repeat(24), locale: 'vi', features: { mira: false, cta: true } })
        // Oversized (>16 KiB)
        window.__host.sendRaw({ p: 'mirasa.tour/1', t: 'cmd.jump', n: window.__host.nonce, id: 'spoof_big', view_id: 'kitchen', pad: 'x'.repeat(17000) })
        // Unknown key on valid command
        window.__host.sendRaw({ p: 'mirasa.tour/1', t: 'cmd.jump', n: window.__host.nonce, id: 'bad_key', view_id: 'kitchen', extra: 1 })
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
      // Confirm original nonce still works after duplicate host.ready attempt
      const okId = await page.evaluate(() => window.__host.sendCmd('cmd.jump', { view_id: 'balcony' }, 'after_dup_ready'))
      await page.waitForFunction(id => window.__host.messages.some(m => m.t === 'tour.ack' && m.id === id && m.ok === true), okId)
      await page.close()

      // 4c. Fail-closed /hosts.json (404 and wildcard)
      for (const mode of ['404', 'wildcard']) {
        hostsMode = mode
        const fc = await browser.newPage({ viewport: { width: 1024, height: 640 } })
        fc.on('pageerror', e => errors.push(`pageerror: ${e.message}`))
        fc.on('console', m => {
          if (m.type() === 'error' && !(mode === '404' && m.text().includes('404'))) {
            errors.push(`console.error: ${m.text()}`)
          }
        })
        await fc.goto(`${hostOrigin}/host.html`)
        await fc.waitForTimeout(450)
        assert.equal(await fc.evaluate(() => window.__host.messages.length), 0, `hosts.json ${mode} must fail closed`)
        await fc.close()
      }
      hostsMode = 'normal'
      console.log('[PASS] T4 Security & spoofing (wrong origin/source/nonce, dup ready, >16 KiB, extra key, fail-closed /hosts.json)')
    }

    // 5. Nested pause-reason set, focus suppression, joystick release & stuck-key clear
    {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
      attachErrorHooks(page)
      await page.goto(`${hostOrigin}/host.html?locale=en&mira=1&cta=0`)
      await page.waitForFunction(() => window.__host.messages.some(m => m.t === 'tour.ready'))
      const tourFrame = page.frames().find(f => f.url().startsWith(tourOrigin))
      const frame = page.frameLocator('#tour-frame')

      // Start joystick drag, then pause from host -> joystick must release cleanly
      const padBox = await frame.locator('#pad').boundingBox()
      const cx = padBox.x + padBox.width / 2
      const cy = padBox.y + padBox.height / 2
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: cx, y: cy, id: 7 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: cx, y: cy - 30, id: 7 }] })
      const moving = await tourFrame.evaluate(() => ({
        move: window.__mockGodot.move,
        transform: document.getElementById('stick').style.transform,
      }))
      assert(moving.move[1] < -0.1 && moving.transform.includes('translate'), 'touch stick should be active before pause')

      assert.equal(padBox.width, 112)
      const right = await frame.locator('#look-pad').boundingBox()
      assert.equal(right.width, 88)
      const leftTouch = { x: cx, y: cy - 30, id: 7 }
      const rightTouch = { x: right.x + 44, y: right.y + 44, id: 8 }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [leftTouch, rightTouch] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [leftTouch, { ...rightTouch, x: rightTouch.x + 20, y: rightTouch.y - 16 }] })
      await tourFrame.waitForFunction(() => window.__mockGodot.turns.length >= 4)
      assert(await tourFrame.evaluate(() => window.__mockGodot.turns.some(([type,x,y]) => type === 'drag' && x > 0 && y < 0)))
      assert.deepEqual(await tourFrame.evaluate(() => window.__mockGodot.move), moving.move)
      const p1 = await page.evaluate(() => window.__host.sendCmd('cmd.pause', { reason: 'chat-input', on: true }))
      await page.waitForFunction(id => window.__host.messages.some(m => m.t === 'tour.ack' && m.id === id && m.ok), p1)
      const afterPause = await tourFrame.evaluate(() => ({
        paused: window.__mockGodot.paused,
        move: window.__mockGodot.move,
        transform: document.getElementById('stick').style.transform,
      }))
      assert.equal(afterPause.paused, true)
      assert.deepEqual(afterPause.move, [0, 0], 'joystick move must reset to 0,0 on pause')
      assert.equal(afterPause.transform, '', 'joystick visual transform must reset on pause')

      const turnCount = await tourFrame.evaluate(() => window.__mockGodot.turns.length)
      assert.equal(await tourFrame.locator('#look-stick').evaluate(el => el.style.transform), '')
      // Drag while paused must produce no movement
      const callsBefore = await tourFrame.evaluate(() => window.__mockGodot.calls.filter(c => c[0] === 'move' && (c[1] !== 0 || c[2] !== 0)).length)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: cx, y: cy - 40, id: 7 }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      const callsAfter = await tourFrame.evaluate(() => window.__mockGodot.calls.filter(c => c[0] === 'move' && (c[1] !== 0 || c[2] !== 0)).length)
      assert.equal(callsAfter, callsBefore, 'touch stick must ignore movement while paused')

      // Unpause to start nested pause test
      const p0 = await page.evaluate(() => window.__host.sendCmd('cmd.pause', { reason: 'chat-input', on: false }))
      await page.waitForFunction(id => window.__host.messages.some(m => m.t === 'tour.ack' && m.id === id && m.ok), p0)
      assert.equal(await tourFrame.evaluate(() => window.__mockGodot.paused), false)

      await tourFrame.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
      assert.equal(await tourFrame.evaluate(() => window.__mockGodot.turns.length), turnCount)
      // Stuck-key check: hold W, pause via host -> heldKeys cleared, stays stationary on resume
      await tourFrame.evaluate(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyW', key: 'w', bubbles: true }))
      })
      assert.deepEqual(await tourFrame.evaluate(() => window.__mockGodot.heldKeys), ['KeyW'])
      const ph1 = await page.evaluate(() => window.__host.sendCmd('cmd.pause', { reason: 'host', on: true }))
      await page.waitForFunction(id => window.__host.messages.some(m => m.t === 'tour.ack' && m.id === id && m.ok), ph1)
      assert.deepEqual(await tourFrame.evaluate(() => window.__mockGodot.heldKeys), [], 'pause must clear held keys')
      const ph0 = await page.evaluate(() => window.__host.sendCmd('cmd.pause', { reason: 'host', on: false }))
      await page.waitForFunction(id => window.__host.messages.some(m => m.t === 'tour.ack' && m.id === id && m.ok), ph0)

      // Nested pause: modal open + cmd.pause('chat-input', true) + modal close -> STAYS PAUSED until cmd.pause('chat-input', false)
      await tourFrame.evaluate(() => { window.__mockGodot.pauseEdges = [] })
      await frame.locator('#help').tap()
      assert.deepEqual(await tourFrame.evaluate(() => window.__mockGodot.pauseEdges), [true], 'modal open triggers 0->1 pause edge')

      const chatOn = await page.evaluate(() => {
        document.getElementById('parent-chat').focus()
        return window.__host.sendCmd('cmd.pause', { reason: 'chat-input', on: true })
      })
      await page.waitForFunction(id => window.__host.messages.some(m => m.t === 'tour.ack' && m.id === id && m.ok), chatOn)
      assert.deepEqual(await tourFrame.evaluate(() => window.__mockGodot.pauseEdges), [true], 'adding second reason must not emit duplicate pause edge')

      // Close modal via cmd.close_overlays (keeps parent chat focused!) -> MUST STAY PAUSED and NOT steal focus!
      const closeCmd = await page.evaluate(() => window.__host.sendCmd('cmd.close_overlays'))
      await page.waitForFunction(id => window.__host.messages.some(m => m.t === 'tour.ack' && m.id === id && m.ok), closeCmd)
      assert.equal(await tourFrame.evaluate(() => window.__mockGodot.paused), true, 'closing modal while chat-input active MUST stay paused')
      assert.deepEqual(await tourFrame.evaluate(() => window.__mockGodot.pauseEdges), [true], 'must not unpause while chat-input active')
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'parent-chat', 'focusGame must be suppressed while host focus is active')

      // Clear chat-input + return focus to tour iframe -> unpauses cleanly on 1->0 edge
      const chatOff = await page.evaluate(() => {
        document.getElementById('tour-frame').focus()
        return window.__host.sendCmd('cmd.pause', { reason: 'chat-input', on: false })
      })
      await page.waitForFunction(id => window.__host.messages.some(m => m.t === 'tour.ack' && m.id === id && m.ok), chatOff)
      assert.equal(await tourFrame.evaluate(() => window.__mockGodot.paused), false, 'clearing last pause reason must resume tour')
      assert.deepEqual(await tourFrame.evaluate(() => window.__mockGodot.pauseEdges), [true, false])
      await page.waitForFunction(() => {
        const states = window.__host.messages.filter(m => m.t === 'tour.state')
        const last = states.at(-1)
        return last && last.paused === false && last.pause_reasons.length === 0
      })
      const all5 = await page.evaluate(() => window.__host.messages)
      for (const m of all5) assertValidTourMessage(m)
      await page.close()
      console.log('[PASS] T5 Nested pause-reason set, focus suppression, joystick release & stuck-key clear')
    }

    // 6. Commands (jump, open_photo, close_overlays, extended set_period/lights/curtains), dedupe, edge events & webgl_lost
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
      attachErrorHooks(page)
      await page.goto(`${hostOrigin}/host.html?locale=en&mira=1&cta=0`)
      await page.waitForFunction(() => window.__host.messages.some(m => m.t === 'tour.ready'))
      const tourFrame = page.frames().find(f => f.url().startsWith(tourOrigin))
      const frame = page.frameLocator('#tour-frame')

      const sendAndAwaitAck = async (t, payload = {}, id) => {
        const cid = await page.evaluate(([type, pl, explicitId]) => window.__host.sendCmd(type, pl, explicitId), [t, payload, id])
        await page.waitForFunction(k => window.__host.messages.some(m => m.t === 'tour.ack' && m.id === k), cid)
        return page.evaluate(k => window.__host.messages.find(m => m.t === 'tour.ack' && m.id === k), cid)
      }

      // Pause host, then jump to valid view -> works while paused and emits tour.room
      assert.equal((await sendAndAwaitAck('cmd.pause', { reason: 'host', on: true })).ok, true)
      assert.equal((await sendAndAwaitAck('cmd.jump', { view_id: 'kitchen' })).ok, true)
      assert.equal(await tourFrame.evaluate(() => window.__mockGodot.view), 2)
      assert.equal(await tourFrame.evaluate(() => window.__mockGodot.paused), true)
      await page.waitForFunction(() => window.__host.messages.some(m => m.t === 'tour.room' && m.view_id === 'kitchen' && m.previous_view_id === 'living' && m.index === 2))

      // Unknown view -> refused cleanly without moving
      const badView = await sendAndAwaitAck('cmd.jump', { view_id: 'garage' })
      assert.deepEqual({ ok: badView.ok, error: badView.error }, { ok: false, error: 'unknown_view' })
      assert.equal(await tourFrame.evaluate(() => window.__mockGodot.view), 2)

      // Open valid photo -> opens gallery + lightbox at exact photo, emits tour.ui photo_opened
      const openPh = await sendAndAwaitAck('cmd.open_photo', { photo_id: sha2 })
      assert.equal(openPh.ok, true)
      assert.equal(await frame.locator('#viewer').isVisible(), true)
      assert.equal(await frame.locator('#viewer-img').getAttribute('src'), `photos/${sha2}.jpg`)
      await page.waitForFunction(id => window.__host.messages.some(m => m.t === 'tour.ui' && m.event === 'photo_opened' && m.photo_id === id), sha2)

      // Jump while modal is open -> busy
      const busyJump = await sendAndAwaitAck('cmd.jump', { view_id: 'master' })
      assert.deepEqual({ ok: busyJump.ok, error: busyJump.error }, { ok: false, error: 'busy' })

      // Unknown photo -> unknown_photo
      const badPh = await sendAndAwaitAck('cmd.open_photo', { photo_id: '0'.repeat(64) })
      assert.deepEqual({ ok: badPh.ok, error: badPh.error }, { ok: false, error: 'unknown_photo' })

      // Open map + cmd.close_overlays -> closes viewer, gallery, and map in order
      await frame.locator('#map').click({ force: true })
      assert.equal((await sendAndAwaitAck('cmd.close_overlays')).ok, true)
      assert.equal(await frame.locator('#viewer').evaluate(el => el.hidden), true)
      assert.equal(await frame.locator('#gallery').evaluate(el => el.hidden), true)
      assert.equal(await frame.locator('#plan').evaluate(el => el.hidden), true)

      // Extended commands + deduplication
      assert.equal((await sendAndAwaitAck('cmd.set_period', { period: 3 })).ok, true)
      assert.equal(await tourFrame.evaluate(() => window.__mockGodot.period), 3)
      const badPeriod = await sendAndAwaitAck('cmd.set_period', { period: 9 })
      assert.deepEqual({ ok: badPeriod.ok, error: badPeriod.error }, { ok: false, error: 'invalid_period' })

      const beforeLights = await tourFrame.evaluate(() => window.__mockGodot.lit)
      assert.equal((await sendAndAwaitAck('cmd.toggle_lights', {}, 'dedupe_light_1')).ok, true)
      const afterLights1 = await tourFrame.evaluate(() => window.__mockGodot.lit)
      assert.equal(afterLights1, !beforeLights)
      // Replay exact same command ID -> cached ack, MUST NOT toggle again!
      const ackCountBefore = await page.evaluate(() => window.__host.messages.filter(m => m.t === 'tour.ack' && m.id === 'dedupe_light_1').length)
      await page.evaluate(() => window.__host.sendCmd('cmd.toggle_lights', {}, 'dedupe_light_1'))
      await page.waitForFunction(n => window.__host.messages.filter(m => m.t === 'tour.ack' && m.id === 'dedupe_light_1').length > n, ackCountBefore)
      assert.equal(await tourFrame.evaluate(() => window.__mockGodot.lit), afterLights1, 'duplicate command id must not re-execute toggle')

      assert.equal((await sendAndAwaitAck('cmd.toggle_curtains')).ok, true)
      assert.equal(await tourFrame.evaluate(() => window.__mockGodot.closed), true)

      // Action edge event + WebGL context lost error
      await tourFrame.evaluate(() => {
        window.showAction('Start tap')
        window.showAction('')
        document.getElementById('canvas').dispatchEvent(new Event('webglcontextlost'))
      })
      await page.waitForFunction(() =>
        window.__host.messages.some(m => m.t === 'tour.action' && m.text === 'Start tap' && m.visible === true) &&
        window.__host.messages.some(m => m.t === 'tour.action' && m.text === null && m.visible === false) &&
        window.__host.messages.some(m => m.t === 'tour.error' && m.code === 'webgl_lost'),
      )

      const all6 = await page.evaluate(() => window.__host.messages)
      for (const m of all6) assertValidTourMessage(m)
      await page.close()

      // Unit without curtains -> cmd.toggle_curtains returns unsupported_command
      const noCurtainPage = await browser.newPage({ viewport: { width: 1024, height: 640 } })
      attachErrorHooks(noCurtainPage)
      const nq = new URLSearchParams({ tourSrc: `${tourOrigin}/tour.html?noCurtains=1`, locale: 'en', mira: '1', cta: '0' })
      await noCurtainPage.goto(`${hostOrigin}/host.html?${nq}`)
      await noCurtainPage.waitForFunction(() => window.__host.messages.some(m => m.t === 'tour.ready'))
      const ncId = await noCurtainPage.evaluate(() => window.__host.sendCmd('cmd.toggle_curtains'))
      await noCurtainPage.waitForFunction(k => window.__host.messages.some(m => m.t === 'tour.ack' && m.id === k), ncId)
      const ncAck = await noCurtainPage.evaluate(k => window.__host.messages.find(m => m.t === 'tour.ack' && m.id === k), ncId)
      assert.deepEqual({ ok: ncAck.ok, error: ncAck.error }, { ok: false, error: 'unsupported_command' })
      await noCurtainPage.close()
      console.log('[PASS] T6 Commands (jump/open_photo/close_overlays/extended), dedupe, tour.room, tour.action & webgl_lost')
    }

    // 7. Mobile 390x844 framed swipe-to-look canvas hit-test & layout integrity
    {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
      attachErrorHooks(page)
      await page.goto(`${hostOrigin}/host.html?locale=vi&mira=1&cta=1`)
      await page.waitForFunction(() => window.__host.messages.some(m => m.t === 'tour.ready'))
      const tourFrame = page.frames().find(f => f.url().startsWith(tourOrigin))
      const layout = await tourFrame.evaluate(() => {
        const hit = document.elementFromPoint(300, 470)?.id
        const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth
        const ids = ['map', 'more', 'help', 'mira', 'pad', 'dock-toggle', 'look-pad']
        const rects = ids.map(id => {
          const r = document.getElementById(id).getBoundingClientRect()
          return { id, left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
        })
        return { hit, overflow, rects, innerWidth: window.innerWidth }
      })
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

    // 8. Real React drawer, stage, and host. Optionally replay a local Godot
    // export with only its inlined HUD replaced (never modify the artifact).
    if (!existsSync(join(root, 'app/node_modules'))) throw new Error('T8 needs the packages of app/: run npm ci in app/')
    for (const live of exported ? [false, true] : [false]) {
      const src = tourOrigin + (live ? '/game/index.html' : '/tour.html?nativeLook')
      fixture = await stageFixture(root, tourOrigin, src)
      for (const mobile of [true, false]) {
        const page = await browser.newPage({
          viewport: mobile ? { width:390, height:844 } : { width:1280, height:800 },
          hasTouch: mobile, isMobile: mobile,
        })
        attachErrorHooks(page)
        await page.addInitScript(() => {
          localStorage.setItem('mirasa.hud.hinted', '1')
          window.addEventListener('message', e => {
            if (e.data?.t === 'tour.state') window.lastState = e.data
          })
        })
        await page.route(hostOrigin + '/api/account/summary', route => route.fulfill({ json:{authenticated:false} }))
        await page.goto(hostOrigin + '/stage')
        const enter = page.getByTestId('tour-enter')
        if (mobile) await enter.tap()
        else await enter.click()
        const frame = await page.getByTestId('tour-iframe').elementHandle().then(el => el.contentFrame())
        await testStage(page, frame, mobile, exported && !live ? null : process.env.MIRASA_HUD_SHOTS)
        await page.close()
        console.log('[PASS] T8 React stage, controls, Mira pause and canvas return', mobile ? 'mobile' : 'desktop', live ? 'local export' : 'mock engine')
      }
    }

    // 9. No error hooks: one request is meant to fail.
    {
      const page = await browser.newPage({ viewport:{ width:1280, height:1400 } })
      await page.addInitScript(() => {
        localStorage.setItem('mirasa.hud.hinted', '1')
        window.addEventListener('message', e => { if (e.data?.t === 'tour.state') window.lastState = e.data })
      })
      fixture = await stageFixture(root, tourOrigin, tourOrigin + '/tour.html?nativeLook')
      await testChatBox(page, hostOrigin)
      await page.close()
      console.log('[PASS] T9 Chat window: behind the tour, newest room wins, one question at a time, retry and expired sign-in')
    }

    assert.deepEqual(errors, [], `Unexpected browser errors: ${errors.join('; ')}`)
    console.log('Mirasa mirasa.tour/1 framed cross-origin + standalone HUD bridge suite PASSED (0 errors)')
  } finally {
    await browser.close()
    tourServer.close()
    hostServer.close()
    evilServer.close()
  }
}

await runBridgeSuite()
