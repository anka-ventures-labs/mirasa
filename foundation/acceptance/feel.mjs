// Real-browser checks of walking, tapping, sound and measuring on an exported player.
//
//   node foundation/acceptance/feel.mjs <build> [--only=<part>,<part>]
//
// BUILD/godot is served from here on 127.0.0.1,
// and a second origin plays the listing page. Check numbers (W2-W9) follow
// docs/TURNKEY_ENGINE_PLAN.md section 3.7. Pictures go to BUILD/feel-shots. Parts are listed
// at the end of this file. Each takes half a minute or less and needs one browser.
import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DESKTOP, floorAt as roomAt, launch, MOBILE, serve, touchSession, watchErrors } from './chrome.mjs'

const args = process.argv.slice(2)
const build = resolve(args.find(a => !a.startsWith('--')) || '.')
const only = args.find(a => a.startsWith('--only='))?.slice(7).split(',')
const frame = JSON.parse(await readFile(join(build, 'web/unit_frame.json'), 'utf8'))
const shots = join(build, 'feel-shots')
await mkdir(shots, { recursive: true })

const NONCE = 't4_nonce_0123456789abcdef'
const page = `<!doctype html><title>Listing</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}iframe{border:0;width:100vw;height:100vh;display:block}</style>
<script>window.log=[];addEventListener('message',e=>log.push(e.data))</script>`
const say = (response, type, body) => { response.setHeader('content-type', type); response.end(body); return true }
const hostServer = await serve(build, { answer: (_, response) => say(response, 'text/html', page) })
const hostOrigin = hostServer.origin
const tourServer = await serve(join(build, 'godot'), {
  cache: 'max-age=600',
  answer: (url, response) => url.pathname === '/hosts.json' && say(response, 'application/json', JSON.stringify({ origins: [hostOrigin] })),
})
const tourOrigin = tourServer.origin

// Watches the calls between Godot and the page, and what reaches the speakers.
function spy(options) {
  const t4 = window.t4 = { at: null, ticks: 0, mix: null, sent: [], events: [], loops: [], notices: [], measure: { active: false }, contexts: [], errors: [], deny: Boolean(options.deny) }
  const wrap = (name, before) => {
    let fn
    Object.defineProperty(window, name, { configurable: true, get: () => fn && ((...a) => { before(...a); return fn(...a) }), set: f => { fn = f } })
  }
  wrap('soundTick', (x, y, z, yaw, room, bath, breeze, open) => { t4.ticks++; t4.at = { x, y, z, yaw }; t4.mix = { room, bath, breeze, open } })
  wrap('soundEvent', name => t4.events.push(name))
  wrap('soundLoop', (node, kind, on) => t4.loops.push([kind, on]))
  wrap('showNotice', text => t4.notices.push(text))
  wrap('measureState', raw => { t4.measure = JSON.parse(raw) })
  if (options.wav) HTMLMediaElement.prototype.canPlayType = () => ''
  let attach
  Object.defineProperty(window, 'attachTour', {
    get: () => attach && ((command, raw, ...rest) => {
      t4.command = command
      return attach((...a) => { t4.sent.push(a); return command(...a) }, JSON.stringify({ ...JSON.parse(raw), ...options.frame }), ...rest)
    }),
    set: fn => { attach = fn },
  })
  const Real = window.AudioContext
  window.AudioContext = class extends Real {
    constructor(o) {
      super(o)
      // The engine opens a context of its own, which stays silent. Follow the HUD's.
      if (o?.latencyHint !== 'interactive') return
      t4.contexts.push(this)
      this.meter = this.createAnalyser()
      this.meter.fftSize = 32768
      // What a phone's small speaker leaves of it: little below 400 Hz.
      this.small = this.createAnalyser()
      this.small.fftSize = 32768
      const [first, second] = [-5.4, 2.3].map(q => {
        const f = this.createBiquadFilter()
        f.type = 'highpass'; f.frequency.value = 400; f.Q.value = q
        return f
      })
      this.toSmall = first
      connect.call(first, second)
      connect.call(second, this.small)
      if (t4.deny) super.suspend()
    }
    resume() {
      if (this.meter && t4.deny) return Promise.reject(new DOMException('denied', 'NotAllowedError'))
      return super.resume()
    }
  }
  const connect = AudioNode.prototype.connect
  AudioNode.prototype.connect = function (to, ...rest) {
    if (to instanceof AudioDestinationNode && this.context.meter) { connect.call(this, this.context.meter); connect.call(this, this.context.toSmall) }
    return connect.call(this, to, ...rest)
  }
  // Peak level over the last two thirds of a second. A context that is not running is silent.
  t4.peak = () => {
    const c = t4.contexts.at(-1)
    if (!c || c.state !== 'running') return 0
    const data = new Float32Array(c.meter.fftSize)
    c.meter.getFloatTimeDomainData(data)
    return data.reduce((a, v) => Math.max(a, Math.abs(v)), 0)
  }
}

// The same stretch from a phone's speaker, in dBFS: all of it, and its loudest 50 ms.
function small() {
  const c = window.t4.contexts.at(-1), data = new Float32Array(c.small.fftSize), n = Math.round(c.sampleRate * .05)
  c.small.getFloatTimeDomainData(data)
  const power = part => part.reduce((a, v) => a + v * v, 0) / part.length, db = p => 10 * Math.log10(p + 1e-12)
  let top = 0
  for (let i = 0; i + n <= data.length; i += n >> 2) top = Math.max(top, power(data.subarray(i, i + n)))
  return { all: db(power(data)), top: db(top) }
}

const browser = await launch('--autoplay-policy=document-user-activation-required')
const passed = []
const pass = (id, text) => { passed.push(id); console.log(`PASS ${id} ${text}`) }

class Tour {
  constructor(page, view, touch) { Object.assign(this, { page, view, touch, pitch: 0 }) }

  static async open(options, { lang = 'en', framed = false, ...spying } = {}) {
    const page = await browser.newPage(options)
    const errors = []
    watchErrors(page, errors)
    await page.addInitScript(() => localStorage.setItem('mirasa.hud.hinted', '1'))
    await page.addInitScript(spy, spying)
    let view = page.mainFrame()
    if (framed) {
      await page.goto(hostOrigin)
      await page.evaluate(src => { const f = document.createElement('iframe'); f.src = src; document.body.append(f) }, `${tourOrigin}/?lang=${lang}`)
      await page.waitForFunction(() => window.log.some(m => m.t === 'tour.hello'))
      view = page.frames().find(f => f.url().startsWith(tourOrigin))
    } else await page.goto(`${tourOrigin}/?lang=${lang}`)
    const tour = new Tour(page, view, Boolean(options.hasTouch))
    tour.errors = errors
    await view.waitForFunction(() => window.t4?.at, null, { timeout: 90000 })
    await view.waitForSelector('#status', { state: 'detached' })
    await tour.jump(0)
    return tour
  }
  async close() {
    assert.deepEqual(this.errors, [])
    await this.page.close()
  }
  // Options sit in the open panel, and a touch in the room folds it.
  async unfold() { if (await this.view.evaluate(() => document.querySelector('#ruler').classList.contains('is-folded'))) await this.press('#ruler-fold') }
  command(...a) { return this.view.evaluate(a => window.t4.command(...a), a) }
  read(key) { return this.view.evaluate(k => window.t4[k], key) }
  // Two sound ticks, so the reported pose is newer than whatever was just done.
  async fresh() {
    const n = await this.read('ticks')
    await this.view.waitForFunction(n => window.t4.ticks >= n + 2, n, { polling: 16 })
  }
  async jump(i) {
    const [, eye, target] = frame.views[i]
    await this.command('jump', i)
    await this.page.waitForTimeout(200)
    const y = floorAt(eye[0], eye[2]).floor_y + 1.57
    this.pitch = Math.atan2(target[1] - y, Math.hypot(target[0] - eye[0], target[2] - eye[2]))
  }
  async aim(to) {
    const at = await this.read('at')
    const yaw = Math.atan2(at.x - to[0], at.z - to[2])
    const pitch = Math.max(-1.4, Math.min(1.4, Math.atan2(to[1] - at.y, Math.hypot(to[0] - at.x, to[2] - at.z))))
    await this.command('look', at.yaw - yaw, this.pitch - pitch)
    this.pitch = pitch
    await this.fresh()
  }
  async pixel(to) {
    const at = await this.read('at'), { width, height } = this.page.viewportSize()
    const d = [to[0] - at.x, to[1] - at.y, to[2] - at.z]
    const x = d[0] * Math.cos(at.yaw) - d[2] * Math.sin(at.yaw), z = d[0] * Math.sin(at.yaw) + d[2] * Math.cos(at.yaw)
    const y = d[1] * Math.cos(this.pitch) + z * Math.sin(this.pitch), depth = d[1] * Math.sin(this.pitch) - z * Math.cos(this.pitch)
    const focal = height / 2 / Math.tan(40 * Math.PI / 180)
    return [width / 2 + focal * x / depth, height / 2 - focal * y / depth]
  }
  async tapAt([x, y]) {
    if (this.touch) await this.page.touchscreen.tap(x, y)
    else await this.page.mouse.click(x, y)
  }
  async tap(to) { await this.aim(to); await this.tapAt(await this.pixel(to)) }
  async press(selector) {
    if (this.touch) await this.view.tap(selector)
    else await this.view.click(selector)
  }
  async dock(selector) { await this.press('#dock-toggle'); await this.press(selector) }
  async room() { const at = await this.read('at'); return floorAt(at.x, at.z)?.id }
  // How far the body gets. A page that hangs draws a still picture, which is not a still body, so
  // three newer poses must have come in as well.
  async moved(ms = 700) {
    const n = await this.read('ticks'), a = await this.read('at')
    await this.page.waitForTimeout(ms)
    await this.view.waitForFunction(n => window.t4.ticks >= n, n + 3, { polling: 16 })
    const b = await this.read('at')
    return Math.hypot(a.x - b.x, a.z - b.z)
  }
  async touches() {
    const send = await touchSession(this.page)
    return (type, points) => send(type, points.map(([x, y], id) => ({ x, y, id })))
  }
  async shot(name) { await this.page.waitForTimeout(260); return this.page.screenshot({ path: join(shots, name + '.png') }) }
}

const floorAt = (x, z) => roomAt(frame, x, z)
const blocked = (x, z) => !floorAt(x, z) || frame.colliders.some(c => Math.abs(x - c.at[0]) < c.size[0] / 2 + .2 && Math.abs(z - c.at[2]) < c.size[2] / 2 + .2)

// ---------- W3: a floor point in another room ----------
async function startWalk(tour) {
  if (tour.goal) {
    const { index, home, p } = tour.goal
    await tour.jump(index)
    await tour.tap(p)
    const began = Date.now()
    assert(await tour.moved(500) > .15, 'The same tap no longer walks')
    return { home, goal: floorAt(p[0], p[2]).id, began }
  }
  // A same-room walk cannot prove a crossing in a home with several rooms.
  const elsewhere = new Set(frame.rooms.map(r => r.id)).size > 1
  const tried = {}
  for (const [index, [, eye]] of frame.views.entries()) {
    const home = floorAt(eye[0], eye[2]).id, points = []
    for (const r of frame.rooms) for (const u of [.5, .3, .7]) for (const v of [.5, .3, .7]) {
      const p = [r.min[0] + (r.max[0] - r.min[0]) * u, r.floor_y, r.min[1] + (r.max[1] - r.min[1]) * v]
      const far = Math.hypot(p[0] - eye[0], p[2] - eye[2])
      if ((r.id !== home) === elsewhere && !blocked(p[0], p[2]) && far > (elsewhere ? 2.5 : 1.5) && far < 7) points.push([far, p])
    }
    points.sort((a, b) => a[0] - b[0])
    for (const [, p] of points.slice(0, index ? 5 : 40)) {
      if (tour.short?.some(s => s.index === index && s.p.join() === p.join())) continue
      const from = `${frame.views[index][0]} (${home})`, there = `${floorAt(p[0], p[2]).id} [${p[0].toFixed(1)}, ${p[2].toFixed(1)}]`
      ;(tried[from] ??= []).push(there)
      await tour.jump(index)
      const before = (await tour.read('notices')).length
      await tour.tap(p)
      const began = Date.now()
      if (await tour.moved(500) > .15) {
        tour.goal = { index, home, p, before }
        return { home, goal: floorAt(p[0], p[2]).id, began }
      }
    }
  }
  const list = Object.entries(tried).map(([from, to]) => `from ${from}: ${to.slice(0, 6).join(', ')}`).join('; ')
  const short = (tour.short ?? []).map(s => s.text).join('; ')
  throw new Error(`No tap on a floor led anywhere. ${short ? `Stopped short: ${short}. ` : ''}Tapped ${list || 'nothing: every floor point is under furniture'}. `
    + 'Give the first view a metre of free floor and a look through an open door')
}

async function walking(tour) {
  // A tap on a seat can move the eye too. Retry only a recognised obstruction,
  // never a walk that stalls or times out in an open doorway.
  tour.short = []
  let home, goal, began, there
  do {
    ({ home, goal, began } = await startWalk(tour))
    const { index, p, before } = tour.goal
    while (!(there = await tour.room() === goal)) {
      assert(Date.now() - began < 20000, 'Did not reach the room in 20 s')
      if (await tour.moved(400) < .01) break
    }
    there ||= await tour.room() === goal
    while (await tour.moved(300) > .01) assert(Date.now() - began < 25000, 'Never stopped')
    // The finger can meet a chair in that room. Whoever sits down there has not walked to the floor behind it.
    const at = await tour.read('at')
    const seated = frame.interactions.some(a => ['sit', 'lie'].includes(a.kind) && a.eye && Math.hypot(at.x - a.eye[0], at.y - a.eye[1], at.z - a.eye[2]) < .1)
    if (!there || seated) {
      there = false
      const text = `${frame.views[index][0]} to ${goal} [${p[0].toFixed(1)}, ${p[2].toFixed(1)}] ended ${seated ? 'on a seat ' : ''}in ${await tour.room()} at [${at.x.toFixed(1)}, ${at.z.toFixed(1)}]`
      assert(seated || (await tour.read('notices')).slice(before).includes('Open door first'), text)
      tour.short.push({ index, p, text })
      tour.goal = null
      assert(tour.short.length < 5, `Never reached the room that was tapped. ${tour.short.map(s => s.text).join('; ')}`)
    }
  } while (!there)
  const seconds = (Date.now() - began) / 1000
  const at = await tour.read('at'), start = frame.views[tour.goal.index][1]
  const metres = Math.hypot(at.x - start[0], at.z - start[2])
  assert(Math.hypot(at.x - tour.goal.p[0], at.z - tour.goal.p[2]) < .45,
    `Stopped ${Math.hypot(at.x - tour.goal.p[0], at.z - tour.goal.p[2]).toFixed(2)} m from the tap: at [${at.x.toFixed(2)}, ${at.z.toFixed(2)}] for [${tour.goal.p[0].toFixed(2)}, ${tour.goal.p[2].toFixed(2)}] in ${goal}, from ${frame.views[tour.goal.index][0]}`)

  // A stick or a key takes over, and letting go leaves the body where it is.
  await startWalk(tour)
  if (tour.touch) {
    const send = await tour.touches(), pad = await tour.view.locator('#pad').boundingBox()
    const c = [pad.x + pad.width / 2, pad.y + pad.height / 2]
    await send('touchStart', [c])
    await send('touchMove', [[c[0], c[1] + 30]])
    await tour.page.waitForTimeout(150)
    await send('touchEnd', [])
  } else { await tour.page.keyboard.down('s'); await tour.page.waitForTimeout(150); await tour.page.keyboard.up('s') }
  await tour.page.waitForTimeout(400)
  assert(await tour.moved(600) < .01, 'Walked on after the stick took over')

  // Any pause ends the walk for good.
  await startWalk(tour)
  await tour.press('#help')
  await tour.page.waitForTimeout(100)
  await tour.press('#guide-close')
  await tour.page.waitForTimeout(400)
  assert(await tour.moved(600) < .01, 'Walked on after a pause')

  // Drag away and back, a second finger, and a cancelled touch are not taps.
  await tour.jump(tour.goal.index)
  await tour.aim(tour.goal.p)
  const [x, y] = await tour.pixel(tour.goal.p)
  if (tour.touch) {
    const send = await tour.touches()
    for (const run of [
      [['touchStart', [[x, y]]], ['touchMove', [[x + 14, y]]], ['touchMove', [[x, y]]], ['touchEnd', []]],
      [['touchStart', [[x, y]]], ['touchStart', [[x, y], [x + 60, y - 120]]], ['touchEnd', [[x, y]]], ['touchEnd', []]],
      [['touchStart', [[x, y]]], ['touchCancel', []]],
    ]) {
      for (const [type, points] of run) await send(type, points)
      assert(await tour.moved(500) < .02, `${run[1][0]} started a walk`)
    }
  } else {
    await tour.page.mouse.move(x, y)
    await tour.page.mouse.down()
    await tour.page.mouse.move(x + 14, y)
    await tour.page.mouse.move(x, y)
    await tour.page.mouse.up()
    assert(await tour.moved(500) < .02, 'Dragging back started a walk')
    await tour.page.mouse.click(x, y, { button: 'right' })
    assert(await tour.moved(400) < .02, 'The right button started a walk')
  }

  // Things in front of the floor: furniture and a shut door.
  const seen = frame.views.flatMap(([, eye], index) => frame.interactions.filter(a => a.kind === 'sit' && floorAt(a.at[0], a.at[2])?.id === floorAt(eye[0], eye[2]).id)
    .map(seat => ({ index, seat, away: Math.hypot(seat.at[0] - eye[0], seat.at[2] - eye[2]) }))).filter(s => s.away < 5).sort((a, b) => a.index - b.index)
  if (seen.length) {
    const { index, seat } = seen[0]
    await tour.jump(index)
    const from = await tour.read('at')
    await tour.tap(seat.at)
    // Sitting down takes a moment, and longer where frames are slow. A walk to the floor would take longer still.
    for (let i = 0; i < 10 && await tour.moved(900) > .01; i++);
    const sat = await tour.read('at')
    assert(Math.hypot(sat.x - from.x, sat.z - from.z) < .02 || Math.hypot(sat.x - seat.eye[0], sat.z - seat.eye[2]) < .1, 'A tap on a seat started a walk')
  }
  pass('W3', `${home} to ${goal}, ${metres.toFixed(1)} m in ${seconds.toFixed(1)} s, stick and pause cancel, near-taps ignored${tour.short.length ? `. Stopped short: ${tour.short.map(s => s.text).join('; ')}` : ''}`)
}

// ---------- W2: both thumbs ----------
async function sticks(tour) {
  await tour.jump(0)
  await tour.press('#map')
  if (await tour.view.locator('#plan-2d').isVisible()) await tour.press('#plan-2d')
  const marker = () => tour.view.locator('#player').evaluate(n => [n.style.left, n.style.top, n.style.transform].join())
  await tour.page.waitForTimeout(150)
  const before = await marker(), from = await tour.read('at'), picture = await tour.page.screenshot()
  const send = await tour.touches()
  const middle = async id => { const b = await tour.view.locator(id).boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2] }
  const a = await middle('#pad'), b = await middle('#look-pad')
  await send('touchStart', [a])
  await send('touchStart', [a, b])
  await send('touchMove', [[a[0], a[1] + 32], [b[0] + 24, b[1]]])
  await tour.page.waitForTimeout(700)
  await send('touchEnd', [])
  await tour.page.waitForTimeout(200)
  const to = await tour.read('at')
  assert(Math.hypot(to.x - from.x, to.z - from.z) > .2 && Math.abs(to.yaw - from.yaw) > .3, 'Walking and looking together failed')
  assert.notEqual(await marker(), before)
  assert(!picture.equals(await tour.page.screenshot()))
  await tour.press('#map')
  pass('W2', 'both sticks at once move the body, the marker and the picture')
}

// ---------- W5: sound ----------
async function hearing(tour, framed) {
  const peak = () => tour.view.evaluate(() => window.t4.peak())
  const until = async (test, what) => {
    for (let i = 0; i < 40; i++) { if (test(await peak())) return; await tour.page.waitForTimeout(100) }
    throw new Error(`${what}: peak ${await peak()}, ${await tour.view.evaluate(() => window.t4.contexts.map(c => c.state).join())}`)
  }
  const audible = what => until(p => p > .0005, what), silent = async what => assert.equal(await peak(), 0, what)
  assert.equal(await tour.view.evaluate(() => window.t4.contexts.length), 0, 'A context before any gesture')
  await tour.view.evaluate(() => document.querySelector('#canvas').dispatchEvent(new PointerEvent('pointerup', { bubbles: true })))
  assert.equal(await tour.view.evaluate(() => window.t4.contexts.length), 0, 'A script gesture unlocked sound')
  const { width, height } = tour.page.viewportSize()
  const gesture = () => tour.tapAt([width / 2, height * .3])
  await gesture()
  // The browser refuses the first gesture. The next one works.
  assert.equal(await tour.view.evaluate(() => window.t4.contexts.length), 1)
  await tour.page.waitForTimeout(150)
  await silent('Sound although the browser refused')
  await tour.view.evaluate(() => { window.t4.deny = false })
  await gesture()
  await audible('No sound after the second gesture')
  const kind = await tour.view.evaluate(() => new Audio().canPlayType('audio/ogg; codecs="vorbis"') ? 'ogg' : 'wav')

  // Nested pauses: silent at once, back only when all of them are gone.
  await tour.press('#help')
  await silent('Sound behind a dialog')
  await tour.view.evaluate(() => dispatchEvent(new Event('blur')))
  await tour.press('#guide-close')
  await tour.view.evaluate(() => dispatchEvent(new Event('focus')))
  await audible('No sound after all pauses ended')
  await tour.view.evaluate(() => dispatchEvent(new Event('pagehide')))
  await tour.view.waitForFunction(() => window.t4.contexts.at(-1).state === 'suspended')
  await silent('Sound after pagehide')
  await tour.view.evaluate(() => dispatchEvent(new Event('pageshow')))
  await audible('No sound after pageshow')
  if (framed) {
    await framed.send({ t: 'cmd.pause', reason: 'host', on: true })
    await framed.send({ t: 'cmd.pause', reason: 'chat-input', on: true })
    await silent('Sound while the host paused')
    await framed.send({ t: 'cmd.pause', reason: 'host', on: false })
    await tour.page.waitForTimeout(300)
    await silent('Sound with one of two host pauses left')
    await framed.send({ t: 'cmd.pause', reason: 'chat-input', on: false })
    await audible('No sound after the host pause')
  }
  // Safari takes the output away for a call. The page gets it back on its own or by gesture.
  await tour.view.evaluate(() => window.t4.contexts.at(-1).suspend())
  await tour.page.waitForTimeout(100)
  await gesture()
  await audible('No sound after an interruption')

  // An explicit mute stays, through pauses and gestures.
  await tour.dock('#sound')
  await silent('Muted but audible')
  assert.equal(await tour.view.getAttribute('#sound', 'aria-pressed'), 'false')
  await tour.page.keyboard.press('Escape')
  await tour.press('#help')
  await tour.press('#guide-close')
  await gesture()
  await tour.page.waitForTimeout(300)
  await silent('A gesture undid the mute')
  await tour.page.keyboard.press('n')
  await audible('N did not bring sound back')
  await tour.page.keyboard.press('n')
  await tour.page.waitForTimeout(50)
  await silent('N did not mute')
  await tour.page.keyboard.press('n')
  await audible('N did not bring sound back again')

  // Steps, by distance. A shut home is nearly silent, as the owner asked, but not dead: the room bed alone
  // is near -57 on a phone, the street through shut glass lifts it to -50. The steps stand well above it.
  const count = (await tour.read('events')).length
  await tour.jump(0)
  await tour.page.waitForTimeout(1500)
  const still = (await tour.view.evaluate(small)).all
  await tour.page.keyboard.down('w')
  // The meter holds two thirds of a second, and the takes of a step differ by 7 dB. So listen to the whole walk.
  let step = -Infinity
  for (let i = 0; i < 5; i++) {
    await tour.page.waitForTimeout(300)
    step = Math.max(step, (await tour.view.evaluate(small)).top)
  }
  await tour.page.keyboard.up('w')
  assert(still > -62 && still < -46, `The still room is at ${still.toFixed(1)} dBFS on a phone`)
  assert(step > -38 && step < -20, `A step is at ${step.toFixed(1)} dBFS on a phone`)
  assert(step - still > 12, `A step is only ${(step - still).toFixed(1)} dB above the still room`)
  const steps = (await tour.read('events')).slice(count).filter(n => n.startsWith('step_'))
  assert(steps.length >= 1 && steps.length <= 4, `${steps.length} steps in 1.5 s. The first view needs a metre of free floor ahead: ` + steps)
  const inside = await tour.read('mix')
  const outdoors = frame.views.findIndex(([, eye]) => floorAt(eye[0], eye[2])?.indoors === false)
  if (outdoors >= 0) {
    await tour.jump(outdoors)
    const outside = await tour.read('mix')
    assert(outside.breeze === 1 && outside.room === 0 && inside.room === 1, JSON.stringify({ inside, outside }))
  }
  pass('W5', `${framed ? 'framed' : 'standalone'} ${kind}: refused once then heard, nested pauses, interruption and mute, ${steps.length} steps. On a phone's speaker: room ${still.toFixed(1)}, step ${step.toFixed(1)} dBFS`)
}

// ---------- W4: measuring ----------
// A tape does not stick to glass, wherever a fixed pane can be seen from a listed view.
async function panes(tour) {
  const found = frame.measure.volumes.filter(v => v.kind === 'fixed glass').map(v => [0, 1, 2].map(i => i === 1 ? 1.5 : (v.min[i] + v.max[i]) / 2))
  if (!found.length) return 'no fixed glass here'
  const tries = found.flatMap(p => frame.views.map(([, eye], index) => ({ p, index, away: Math.hypot(p[0] - eye[0], p[2] - eye[2]) }))).sort((a, b) => a.away - b.away)
  const lang = await tour.view.evaluate(() => document.documentElement.lang)
  const seen = []
  for (const { p, index } of tries.slice(0, 24)) {
    await tour.jump(index)
    await tour.command('measure', true)
    const count = (await tour.read('notices')).length
    await tour.tap(p)
    await tour.page.waitForTimeout(100)
    const said = (await tour.read('notices')).slice(count)
    seen.push(...said)
    if (said.includes('Glass cannot be measured')) return `glass refused (${lang})`
  }
  throw new Error('No pane refused the tape: ' + [...new Set(seen)])
}

async function measuring(tour, shot) {
  await tour.jump(0)
  await tour.dock('#measure')
  await tour.view.waitForSelector('#ruler:not([hidden])')
  assert.equal((await tour.read('measure')).active, true)
  // Bare walls, and whatever is fixed flat to them: a tape stops at the cladding.
  const walls = frame.colliders.filter(c => c.kind === 'wall').concat(frame.measure.volumes
    .filter(v => v.kind === 'fixture' && v.min[1] < 2.1 && v.max[1] > 2.3)
    .map(v => ({ at: v.min.map((a, i) => (a + v.max[i]) / 2), size: v.min.map((a, i) => v.max[i] - a) })))
  // A tap can land on a door frame or a pelmet just before the wall. That is another
  // distance and a fair one, so such a pair is passed over. A tape that is wrong finds none.
  let read = null, tape = null
  const others = []
  // Opposite walls where nothing stands in front of them, from the first listed view that has some.
  for (const index of frame.views.keys()) {
    if (index) { await tour.jump(index); await tour.command('measure', true) }
    const at = await tour.read('at'), here = floorAt(at.x, at.z)
    const face = (z, sign) => walls.filter(c => Math.abs(z - c.at[2]) < c.size[2] / 2 && (c.at[0] - at.x) * sign > 0)
      .reduce((best, c) => Math.min(best, Math.abs(c.at[0] - at.x) - c.size[0] / 2), Infinity)
    for (const z of [at.z, at.z - .5, at.z + .5, at.z - 1, at.z + 1]) {
      const [left, right] = [face(z, -1), face(z, 1)]
      if (floorAt(at.x, z)?.id !== here.id || left + right > 9) continue
      await tour.unfold()
      await tour.press('#ruler-tape')
      await tour.press('#ruler-clear')
      await tour.tap([at.x - left, 2.2, z])
      await tour.page.waitForTimeout(100)
      if (!(await tour.read('measure')).pending) continue
      await shot('measure-point')
      await tour.tap([at.x + right, 2.2, z])
      await tour.page.waitForTimeout(100)
      const m = await tour.read('measure')
      if (!m.count) continue
      const [a, b] = m.points
      const actual = Math.hypot(...a.map((v, i) => v - b[i]))
      assert(Math.abs(m.metres - actual) < .02, `Tape reads ${m.metres} between points ${actual} m apart`)
      others.push(`${m.metres.toFixed(3)} for ${(left + right).toFixed(3)} m in ${here.id}`)
      // A nearer face can intercept either ray. Once both hits are on the
      // intended faces, a bad distance is a failure, never a reason to retry.
      if (a[0] > at.x - left + .02 || b[0] < at.x + right - .02) continue
      assert(Math.abs(m.metres - left - right) < .02, others.join(', '))
      read = { m, expected: left + right }
      tape = { x: at.x + (right - left) / 2, z }
      break
    }
    if (read) break
  }
  assert(read, `No opposite walls could be measured to 2 cm. Read ${others.join(', ') || 'nothing: no listed view sees two bare opposite walls'}`)
  const lang = await tour.view.evaluate(() => document.documentElement.lang)
  assert.match(read.m.text, lang === 'vi' ? /^\d+,\d\d m · \d+ cm$/ : /^\d+\.\d\d m · \d+ cm$/)
  assert.equal(await tour.view.textContent('#ruler-value'), read.m.text)
  // Step back in pitch to show the tape, then a glass refusal.
  await tour.aim([tape.x, 1.9, tape.z])
  await shot('measure-tape')
  const glass = await panes(tour)
  await tour.jump(0)
  await tour.command('measure', true)
  const at = await tour.read('at'), home = floorAt(at.x, at.z)

  // Touching the room folds the panel to one line. The button brings it back and folds it too.
  const lines = () => tour.view.evaluate(() => ({ folded: document.querySelector('#ruler').classList.contains('is-folded'), height: document.querySelector('#ruler').offsetHeight }))
  await tour.press('#ruler-fit')
  const open = await lines()
  assert.equal(open.folded, false)
  await tour.press('#ruler-fold')
  const shut = await lines()
  assert.equal(await tour.view.getAttribute('#ruler-fold', 'aria-expanded'), 'false')
  assert.equal(await tour.view.getAttribute('#ruler-fold', 'aria-label'), lang === 'vi' ? 'Mở bảng tuỳ chọn' : 'Show options')
  assert(shut.folded && shut.height <= 64 && shut.height < open.height / 2, JSON.stringify({ open, shut }))
  assert.equal((await tour.read('measure')).active, true, 'Folding ended the measuring')
  for (const id of ['#ruler-value', '#ruler-rotate', '#ruler-fold', '#ruler-close']) assert(await tour.view.locator(id).isVisible(), id)
  await layout(tour, 'measure-folded')
  await shot('measure-folded')
  if (tour.touch) await tour.press('#ruler-fold')
  else {
    assert.equal(await tour.view.evaluate(() => document.activeElement.id), 'ruler-fold')
    await tour.page.keyboard.press('Enter')
  }
  assert.equal((await lines()).folded, false)
  assert.equal(await tour.view.getAttribute('#ruler-fold', 'aria-expanded'), 'true')
  if (tour.touch) {
    await tour.tapAt([tour.page.viewportSize().width / 2, tour.page.viewportSize().height * .35])
    assert.equal((await lines()).folded, true, 'A touch in the room left the panel open')
  }

  // Furniture: every size has a free spot once the loose pieces are hidden, and a blocked one.
  await tour.unfold()
  await tour.press('#ruler-hide')
  assert.equal((await tour.read('measure')).hidden, true)
  if (tour.touch) assert(await walkStick(tour) < .02, 'Walked while furniture was hidden')
  const spots = []
  // An L-shaped room is several rectangles of one name.
  for (const part of frame.rooms.filter(r => r.id === home.id)) for (let u = .1; u < 1; u += .2) for (let v = .1; v < 1; v += .1) {
    const p = [part.min[0] + (part.max[0] - part.min[0]) * u, home.floor_y, part.min[1] + (part.max[1] - part.min[1]) * v]
    if (Math.hypot(p[0] - at.x, p[2] - at.z) > .5) spots.push([Math.hypot(u - .5, v - .5), p])
  }
  // The middle of the room is likely free and its edge likely not, so take turns.
  spots.sort((a, b) => a[0] - b[0])
  const order = []
  while (spots.length) { order.push(spots.shift()[1]); if (spots.length) order.push(spots.pop()[1]) }
  const found = {}
  const shown = new Set()
  for (const [i, preset] of ['queen', 'king', 'sofa', 'desk'].entries()) {
    await tour.unfold()
    await tour.press(`#ruler-presets button:nth-child(${i + 1})`)
    const seen = found[preset] = new Set()
    for (const spin of [0, 1]) {
      if (spin) await tour.press('#ruler-rotate')
      for (const p of order) {
        if (seen.has('fits') && seen.has('no')) break
        await tour.aim(p)
        const px = await tour.pixel(p)
        // Only where the picture is not covered by the panel or the top bar.
        if (!await tour.view.evaluate(([x, y]) => document.elementFromPoint(x, y)?.id === 'canvas', px)) continue
        await tour.tapAt(px)
        await tour.page.waitForTimeout(40)
        const m = await tour.read('measure')
        seen.add(m.state)
        if (m.state !== 'fits' && m.state !== 'no' || shown.has(m.state)) continue
        shown.add(m.state)
        await shot(`measure-${m.state}`)
      }
    }
    assert(seen.has('fits') && seen.has('no'), `${preset}: ${[...seen]}`)
  }
  // The same furniture shown again blocks, and the panel says why.
  await tour.unfold()
  await tour.press('#ruler-hide')
  const sofa = frame.measure.volumes.find(v => v.loose && floorAt((v.min[0] + v.max[0]) / 2, (v.min[2] + v.max[2]) / 2)?.id === home.id && v.max[1] - v.min[1] > .3)
  if (sofa) await tour.aim([(sofa.min[0] + sofa.max[0]) / 2, 0, (sofa.min[2] + sofa.max[2]) / 2])
  const m = await tour.read('measure')
  assert(['no', 'tight', 'fits'].includes(m.state))
  if (sofa) assert.equal(m.furniture, true)
  await layout(tour, 'measure')
  // Esc leaves, and every hidden thing is back. So does a jump.
  await tour.page.keyboard.press('Escape')
  assert.equal((await tour.read('measure')).active, false)
  await tour.page.keyboard.press('t')
  assert.equal((await tour.read('measure')).active, true)
  await tour.jump(1)
  assert.equal((await tour.read('measure')).active, false)
  assert(await tour.view.locator('#ruler').isHidden())
  pass('W4', `${read.m.text} (model ${read.expected.toFixed(3)} m), ${glass}, four sizes fit and do not fit`)
}

async function walkStick(tour) {
  const send = await tour.touches(), pad = await tour.view.locator('#pad').boundingBox()
  const c = [pad.x + pad.width / 2, pad.y + pad.height / 2], a = await tour.read('at')
  await send('touchStart', [c])
  await send('touchMove', [[c[0], c[1] + 30]])
  await tour.page.waitForTimeout(400)
  await send('touchEnd', [])
  const b = await tour.read('at')
  return Math.hypot(a.x - b.x, a.z - b.z)
}

// ---------- W9: words ----------
const ENGLISH = /(?<!\p{L})(Sound|Measure|Tape|Furniture|Fit|Fits|Tight|Snap|Clear|Rotate|Hide|Show|Verified|Estimated|Pick|floor|there|faster|Walk|Tap|Click|Illustrative|On|Off|Open|Stop|less|wall|door)(?!\p{L})/iu
async function layout(tour, name) {
  const bad = await tour.view.evaluate(() => {
    const out = [], seen = []
    for (const n of document.querySelectorAll('#tour button,#tour select,#tour .hud-badge,#tour .hud-val,#tour .hud-name,#tour .hud-cap,#tour .hud-lbl,#ruler-value,#ruler-tip,#view-note,#title')) {
      const r = n.getBoundingClientRect(), style = getComputedStyle(n)
      if (!r.width || style.visibility === 'hidden' || n.closest('.hud-modal')) continue
      const what = n.id || n.textContent.trim()
      if (n.scrollWidth > n.clientWidth + 1 && style.display !== 'inline' && n.id !== 'title' && n.id !== 'current-room') out.push(['clipped', what])
      if (r.left < -1 || r.top < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1) out.push(['outside', what])
      if (n.tagName === 'BUTTON') {
        if (r.height < 40) out.push(['small', what, r.height])
        for (const [other, o] of seen) if (r.left < o.right - 1 && o.left < r.right - 1 && r.top < o.bottom - 1 && o.top < r.bottom - 1) out.push(['overlap', what, other])
        seen.push([what, r])
      }
    }
    return out
  })
  assert.deepEqual(bad, [], name)
  if (await tour.view.evaluate(() => document.documentElement.lang) === 'vi') {
    const text = await tour.view.evaluate(() => [...document.querySelectorAll('#tour, #tour [aria-label]')].map(n => n.id === 'tour' ? n.textContent : n.getAttribute('aria-label')).join(' | '))
    assert.doesNotMatch(text, ENGLISH)
  }
}

async function words(tour, name) {
  await tour.jump(0)
  assert.equal(await tour.view.textContent('#title'), frame.titles[name.endsWith('vi') ? 'vi' : 'en'])
  await layout(tour, name)
  await tour.press('#dock-toggle')
  await layout(tour, name + ' dock')
  assert(await tour.view.locator('#sound').isVisible() && await tour.view.locator('#measure').isVisible())
  await tour.shot(name + '-dock')
  await tour.page.keyboard.press('Escape')
  await tour.press('#help')
  await tour.shot(name + '-guide')
  await tour.press('#guide-close')
  await tour.view.evaluate(() => window.showNotice('Open door first'))
  assert.equal(await tour.view.textContent('#nudge'), name.endsWith('vi') ? 'Mở cửa trước' : 'Open door first')
  pass('W9', `${name}: no clipped, small, covered or untranslated text`)
}

// ---------- the listing page ----------
async function framed() {
  // The page opens in English, the host asks for Vietnamese late, while measuring.
  const tour = await Tour.open(MOBILE, { lang: 'en', framed: true, deny: true })
  let id = 0
  const post = m => tour.page.evaluate(([m, to]) => document.querySelector('iframe').contentWindow.postMessage(m, to), [{ p: 'mirasa.tour/1', n: NONCE, ...m }, tourOrigin])
  const host = {
    async send(m) {
      const key = `t4-${++id}`
      await post({ ...m, id: key })
      await tour.page.waitForFunction(k => window.log.some(x => x.t === 'tour.ack' && x.id === k), key)
      return tour.page.evaluate(k => window.log.find(x => x.t === 'tour.ack' && x.id === k), key)
    },
  }
  await tour.command('measure', true)
  assert.equal(await tour.view.textContent('#ruler-fit'), 'Furniture fit')
  await post({ t: 'host.ready', locale: 'vi', features: { mira: true, cta: true } })
  await tour.page.waitForFunction(() => window.log.some(m => m.t === 'tour.ready'))
  assert.equal(await tour.view.textContent('#ruler-fit'), 'Ướm nội thất')
  assert.equal(await tour.view.textContent('#ruler-plan'), frame.plan.status === 'verified' ? 'Mặt bằng đã đối chiếu' : 'Ước tính · chỉ để tham khảo')
  await tour.page.waitForTimeout(100)
  await layout(tour, 'framed measure')
  await tour.shot('framed-measure-vi')
  // A pause keeps the mode, a jump from the host ends it.
  assert.equal((await host.send({ t: 'cmd.pause', reason: 'host', on: true })).ok, true)
  assert.equal((await host.send({ t: 'cmd.pause', reason: 'host', on: false })).ok, true)
  assert.equal((await tour.read('measure')).active, true)
  const target = frame.views.at(-1)[0]
  assert.equal((await host.send({ t: 'cmd.jump', view_id: target })).ok, true)
  assert.equal((await tour.read('measure')).active, false)
  await tour.page.waitForTimeout(300)

  await hearing(tour, host)
  // The host's pause ends a walk.
  await startWalk(tour)
  await host.send({ t: 'cmd.pause', reason: 'host', on: true })
  await host.send({ t: 'cmd.pause', reason: 'host', on: false })
  await tour.page.waitForTimeout(400)
  assert(await tour.moved(600) < .01, 'Walked on after cmd.pause')
  // Nothing new on the wire.
  const log = await tour.page.evaluate(() => window.log)
  const known = { 'tour.hello': ['v', 'engine'], 'tour.ready': ['views', 'photos'], 'tour.state': ['view_id', 'period', 'lights', 'curtains', 'paused', 'pause_reasons', 'map_open'],
    'tour.ui': ['event', 'photo_id', 'modal'], 'tour.room': ['view_id', 'previous_view_id', 'index'], 'tour.action': ['text', 'visible'], 'tour.ack': ['id', 'ok', 'error'] }
  for (const m of log) {
    assert(Object.hasOwn(known, m.t), m.t)
    for (const k of Object.keys(m)) assert(['p', 't', 'n', ...known[m.t]].includes(k), `${m.t}.${k}`)
  }
  // Mounted again, it starts clean.
  await tour.page.evaluate(() => { window.log.length = 0; const f = document.querySelector('iframe'); const src = f.src; f.remove(); const n = document.createElement('iframe'); n.src = src; document.body.append(n) })
  await tour.page.waitForFunction(() => window.log.some(m => m.t === 'tour.hello'))
  tour.view = tour.page.frames().find(f => f.url().startsWith(tourOrigin))
  await tour.view.waitForFunction(() => window.t4?.at, null, { timeout: 90000 })
  await post({ t: 'host.ready', locale: 'vi', features: { mira: true, cta: true } })
  await tour.page.waitForFunction(() => window.log.some(m => m.t === 'tour.ready'))
  assert.equal(await tour.view.evaluate(() => window.t4.contexts.length), 0)
  await tour.close()
  pass('W8', `framed: ${log.length} messages, all in mirasa.tour/1, late locale, pause, jump and remount`)
}

async function bare() {
  // A unit with no curtains, no photos, an estimated plan and a generic city.
  const tour = await Tour.open(MOBILE, { lang: 'vi', frame: { curtains: [], photos: [], plan: { status: 'estimated' }, exterior: { mode: 'generic' } } })
  assert.equal(await tour.view.textContent('#view-note'), 'Khung cảnh minh hoạ')
  assert(await tour.view.locator('#more').isHidden())
  await tour.press('#dock-toggle')
  assert(await tour.view.locator('#drape').isHidden() && await tour.view.locator('#measure').isVisible())
  await tour.press('#measure')
  assert.equal(await tour.view.textContent('#ruler-plan'), 'Ước tính · chỉ để tham khảo')
  await layout(tour, 'bare')
  await tour.shot('bare-vi')
  await tour.page.keyboard.press('Escape')
  await tour.close()
  // Another with its own city caption, in a browser that cannot play Vorbis.
  const named = await Tour.open(DESKTOP, { lang: 'en', wav: true, frame: { exterior: { illustrative: true, caption: { vi: 'Dựng từ bản đồ', en: 'Drawn from map data' } } } })
  assert.equal(await named.view.textContent('#view-note'), 'Drawn from map data')
  await named.tapAt([640, 60])
  await named.view.waitForFunction(() => window.t4.peak() > .0005)
  assert.deepEqual((await named.read('sent')).filter(a => a[0] === 'clips'), [['clips', 'wav']])
  await named.page.emulateMedia({ reducedMotion: 'reduce' })
  await named.page.waitForTimeout(100)
  assert.deepEqual((await named.read('sent')).filter(a => a[0] === 'env').at(-1), ['env', 'en', true])
  await named.close()
  pass('W8', 'standalone: no curtains, no photos, estimated plan, city caption, WAV sound, reduced motion')
}

async function moving(options, lang) {
  const tour = await Tour.open(options, { lang, deny: true })
  await hearing(tour)
  if (tour.touch) await sticks(tour)
  await walking(tour)
  await tour.close()
}

async function utility(name, options, lang) {
  const tour = await Tour.open(options, { lang })
  await words(tour, `${name}-${lang}`)
  await measuring(tour, part => tour.shot(`${name}-${lang}-${part}`))
  await tour.close()
}

const parts = {
  'mobile-feel': () => moving(MOBILE, 'vi'),
  'desktop-feel': () => moving(DESKTOP, 'en'),
  'mobile-vi': () => utility('mobile', MOBILE, 'vi'),
  'mobile-en': () => utility('mobile', MOBILE, 'en'),
  'desktop-vi': () => utility('desktop', DESKTOP, 'vi'),
  'desktop-en': () => utility('desktop', DESKTOP, 'en'),
  framed,
  bare,
}
const began = Date.now()
try {
  for (const [name, run] of Object.entries(parts)) {
    if (only && !only.includes(name)) continue
    const start = Date.now()
    await run()
    console.log(`${name}: ${((Date.now() - start) / 1000).toFixed(0)} s`)
  }
  console.log(`FEEL_PASS ${passed.length} in ${((Date.now() - began) / 1000).toFixed(0)} s`)
} finally {
  await browser.close()
  tourServer.close()
  hostServer.close()
}
