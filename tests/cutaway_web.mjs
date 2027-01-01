// The cutaway plan of a real export in a real browser, alone and framed by a listing page.
//
//   node tests/cutaway_web.mjs <build> [desktop|mobile|framed|calm ...]
//
// Needs BUILD/godot (foundation/export_web.py) and BUILD/web/unit_frame.json, and `npm ci` in foundation/.
// Pictures go to BUILD/cutaway-shots. Without names all four parts run, one after the other.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { keepCommand, launch, serve as serveBuild, settleFrames, touchSession, waitReady, watchErrors } from '../foundation/acceptance/chrome.mjs'

const build = resolve(process.argv[2])
const wanted = process.argv.slice(3)
const shots = join(build, 'cutaway-shots')
const frame = JSON.parse(await readFile(join(build, 'web/unit_frame.json'), 'utf8'))
const nameOf = (id, locale) => frame.rooms.find(r => r.id === id).names[locale]
await mkdir(shots, { recursive: true })

const errors = []
const servers = []
async function serve(...args) {
  const server = await serveBuild(...args)
  servers.push(server)
  return server
}
const browser = await launch()
const pass = (part, text) => console.log('PASS', part, text)

// Counts what the player calls in the page, from the moment it is asked to.
const spy = target => target.evaluate(() => {
  window.calls = {}
  window.pointed = ''
  for (const name of ['placePlayer', 'syncTour', 'planRoom', 'planState', 'showAction', 'soundTick', 'soundEvent', 'soundLoop', 'measureState', 'showNotice']) {
    const real = window[name]
    window[name] = (...a) => {
      calls[name] = (calls[name] || 0) + 1
      if (name === 'planRoom') pointed = a[0]
      return real(...a)
    }
  }
})
const counted = async (page, target, ms = 1500) => {
  await target.evaluate(() => { calls = {} })
  await page.waitForTimeout(ms)
  return target.evaluate(() => calls)
}
const wait = (target, fn, arg, timeout = 15000) => target.waitForFunction(fn, arg, { timeout })
const camera = target => target.evaluate(() => { tourCommand('stats'); return JSON.parse(tourStats).plan })
const atHeight = (target, share) => wait(target, share => {
  tourCommand('stats')
  return JSON.parse(tourStats).plan.share === share
}, share)
async function watchRenderer(page) {
  page.on('console', m => {
    if (/SHADER ERROR|SCRIPT ERROR|shader.*(failed|warning)|WebGL.*CONTEXT_LOST/i.test(m.text())) errors.push(m.text())
  })
  await page.addInitScript(keepCommand)
  await page.addInitScript(() => addEventListener('webglcontextlost', () => console.error('WebGL context lost'), true))
}

// Moves the pointer over the picture until the player names a room, and answers where each one was found.
async function findRooms(page, target, area, step = 44) {
  const found = {}
  for (let y = area.y + step; y < area.y + area.height - step; y += step) {
    for (let x = area.x + step; x < area.x + area.width - step; x += step) {
      await page.mouse.move(x, y)
      await settleFrames(target, 2)
      const id = await target.evaluate(() => pointed)
      if (id) (found[id] ??= []).push([x, y])
    }
  }
  return found
}
// The point of a room that has the most of it around: the middle one of the points that hit it.
const middle = points => {
  const c = [0, 1].map(k => points.reduce((s, p) => s + p[k], 0) / points.length)
  return points.reduce((a, b) => Math.hypot(a[0] - c[0], a[1] - c[1]) <= Math.hypot(b[0] - c[0], b[1] - c[1]) ? a : b)
}
// The camera has arrived when the player answers to the pointer.
async function arrive(page, target, [x, y]) {
  const from = Date.now()
  for (let i = 0; Date.now() - from < 15000; i++) {
    await page.mouse.move(x + i % 2, y)
    await settleFrames(target, 2)
    if (await target.evaluate(() => pointed)) return Date.now() - from
  }
  throw new Error('the camera did not arrive above the home')
}
const isPicture = async page => {
  // A frame of one colour would mean that nothing was drawn.
  const png = await page.screenshot()
  assert(png.length > 60000, `an empty picture of ${png.length} bytes`)
  return png
}

async function open(part, options, path = '/') {
  const context = await browser.newContext({ deviceScaleFactor: 1, locale: 'en-US', ...options })
  const site = await serve(join(build, 'godot'))
  const page = await context.newPage()
  await watchRenderer(page)
  page.on('request', r => { if (new URL(r.url()).pathname === '/hosts.json') errors.push('standalone requested hosts') })
  watchErrors(page, errors, part + ': ')
  const ready = waitReady(page)
  await page.goto(site.origin + path)
  await ready
  await page.waitForSelector('#status', { state: 'detached', timeout: 60000 })
  await page.waitForSelector('#map')
  await settleFrames(page, 30)
  await spy(page)
  const close = async () => { await context.close(); site.close() }
  return { page, site, close }
}
const setRoom = (page, i) => page.locator('#room').evaluate((s, i) => { s.value = String(i); s.dispatchEvent(new Event('change')) }, i)
const hereIs = page => page.locator('#room').evaluate(s => Number(s.value))
const roomOfView = i => {
  const [x, , z] = frame.views[i][1]
  return frame.rooms.find(r => x >= r.min[0] && x <= r.max[0] && z >= r.min[1] && z <= r.max[1])?.id
}

const parts = {
  async desktop() {
    const view = { width: 1280, height: 800 }
    const { page, close } = await open('desktop', { viewport: view })
    const walking = await counted(page, page)
    assert((walking.soundTick ?? 0) <= 4 && Object.keys(walking).every(k => k === 'soundTick'), JSON.stringify(walking))
    pass('D0', `1.5 s idle in the room: ${JSON.stringify(walking)}`)
    await page.screenshot({ path: join(shots, 'desktop-before.png') })
    const pressed = id => page.locator(id).getAttribute('aria-pressed')
    await page.click('#map')
    assert.equal(await pressed('#map'), 'true')
    assert.equal(await pressed('#plan-3d'), 'true')
    assert(await page.locator('#plan-tip').isVisible() && !await page.locator('#plan img').isVisible(), 'the bar of the 3D plan')
    const took = await arrive(page, page, [view.width / 2, view.height / 2])
    assert(took > 900, `no way up, only ${took} ms`)
    await page.mouse.move(4, view.height / 2)
    await page.waitForTimeout(600)
    await isPicture(page)
    await page.screenshot({ path: join(shots, 'desktop-3d.png') })
    pass('D1', `Map lifts the camera, over the home after ${took} ms`)

    const idle = await counted(page, page)
    assert.deepEqual(idle, {})
    pass('D2', `1.5 s above without a hand on it: ${JSON.stringify(idle)}`)

    const found = await findRooms(page, page, { x: 200, y: 60, width: 880, height: 680 })
    assert(Object.keys(found).length >= Math.min(5, new Set(frame.rooms.map(r => r.id)).size), `only ${Object.keys(found)} can be pointed at`)
    const biggest = Object.keys(found).sort((a, b) => found[b].length - found[a].length)
    const target = biggest.find(id => id !== roomOfView(0)) ?? biggest[0]
    const at = middle(found[target])
    await page.mouse.move(...at)
    await wait(page, id => pointed === id, target)
    assert.equal(await page.locator('#plan-room').textContent(), nameOf(target, 'en'))
    await page.waitForTimeout(300)
    await page.screenshot({ path: join(shots, 'desktop-3d-room.png') })
    pass('D3', `names under the pointer: ${Object.keys(found).join(', ')}`)

    // Turning is no click, and the pill goes away with the turn.
    const before = await camera(page)
    await page.mouse.down()
    for (let i = 1; i <= 8; i++) await page.mouse.move(at[0] + i * 22, at[1] + i * 24)
    await page.mouse.up()
    await page.waitForTimeout(700)
    assert(Math.abs((await camera(page)).turn - before.turn) > .1, 'a drag does not turn the home')
    assert.equal(await pressed('#plan-3d'), 'true', 'a drag went down into a room')
    for (let i = 0; i < 14; i++) await page.mouse.wheel(0, -120)
    await page.waitForTimeout(700)
    assert((await camera(page)).zoom < .9, 'wheel did not zoom')
    await page.screenshot({ path: join(shots, 'desktop-3d-close.png') })
    for (let i = 0; i < 20; i++) await page.mouse.wheel(0, 120)
    for (let k = 0; k < 2; k++) await page.keyboard.press('l')
    await page.mouse.move(4, view.height / 2)
    await page.waitForTimeout(900)
    await page.screenshot({ path: join(shots, 'desktop-3d-night.png') })
    for (let k = 0; k < 2; k++) await page.keyboard.press('l')
    for (const key of ['e', 'e', 'c', 'c']) { await page.keyboard.press(key); await page.waitForTimeout(150) }
    assert.equal(await pressed('#plan-3d'), 'true', 'light and curtains leave the plan alone')
    pass('D4', 'turn, zoom, time of day, lights and curtains')

    await page.click('#plan-2d')
    assert(await page.locator('#plan img').isVisible() && await pressed('#map') === 'true')
    await wait(page, () => document.querySelector('#player').style.left || document.querySelector('#player').style.transform)
    await atHeight(page, 0)
    await page.screenshot({ path: join(shots, 'desktop-2d.png') })
    const dot = () => page.locator('#player').getAttribute('style')
    const stood = await dot()
    await page.keyboard.down('ArrowLeft'); await page.waitForTimeout(400); await page.keyboard.up('ArrowLeft')
    assert.notEqual(await dot(), stood, 'the dot of the sheet does not follow')
    await page.click('#plan-3d')
    await arrive(page, page, [view.width / 2, view.height / 2])
    pass('D5', '3D to 2D with the living dot, and back')

    await atHeight(page, 1)
    await page.mouse.move(...at)
    await wait(page, id => pointed === id, target)
    await page.mouse.click(...at)
    await wait(page, () => document.querySelector('#plan').hidden)
    assert.equal(await pressed('#map'), 'false')
    await atHeight(page, 0)
    assert.equal(roomOfView(await hereIs(page)), target, 'the click ended in another room')
    await page.mouse.move(4, 400)
    await page.screenshot({ path: join(shots, 'desktop-after-click.png') })
    pass('D6', `a click on ${target} goes down into it`)

    if (await page.locator('#measure').evaluate(e => !e.hidden)) {
      await page.keyboard.press('m'); await page.waitForTimeout(400)
      await page.keyboard.press('t'); await page.waitForTimeout(300)
      assert(!await page.locator('#plan').isVisible() && await page.locator('#ruler').isVisible(), 'Measure closes Map')
      await page.keyboard.press('m'); await page.waitForTimeout(300)
      assert(await page.locator('#plan').isVisible() && !await page.locator('#ruler').isVisible(), 'Map closes Measure')
    } else await page.keyboard.press('m')
    await atHeight(page, 1)
    await page.keyboard.press('Escape')
    assert(!await page.locator('#plan').isVisible())
    pass('D7', 'Map and Measure leave room for each other')

    // Walking belongs to somebody in the room: down at once, and the sheet shows the walk.
    await atHeight(page, 0)
    await page.keyboard.press('m'); await atHeight(page, 1)
    await page.keyboard.down('w'); await page.waitForTimeout(250); await page.keyboard.up('w')
    await wait(page, () => document.querySelector('#plan').dataset.mode === '2d' && !document.querySelector('#plan').hidden)
    await page.keyboard.press('m')
    await page.waitForTimeout(900)
    await setRoom(page, 0)
    await page.waitForTimeout(500)
    await page.screenshot({ path: join(shots, 'desktop-after.png') })
    pass('D8', 'a walking key goes down and keeps the sheet')
    await close()
  },

  async mobile() {
    const { page, close } = await open('mobile', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }, '/?lang=vi')
    const send = await touchSession(page)
    const pads = ['#pad', '#look-pad']
    const centres = await Promise.all(pads.map(async id => {
      const b = await page.locator(id).boundingBox()
      return [b.x + b.width / 2, b.y + b.height / 2]
    }))
    async function checkPads(visible) {
      for (const [i, id] of pads.entries()) {
        assert.equal(await page.locator(id).isVisible(), visible, id)
        assert.equal(await page.evaluate(([x, y]) => document.elementFromPoint(x, y).id, centres[i]), visible ? id.slice(1) : 'canvas')
      }
    }
    const finger = (x, y, id = 0) => ({ x, y, id })
    const tap = async (x, y) => { await send('touchStart', [finger(x, y)]); await page.waitForTimeout(60); await send('touchEnd') }
    const dragTo = async (from, to, n = 8) => {
      await send('touchStart', from)
      for (let i = 1; i <= n; i++) {
        await send('touchMove', from.map((p, k) => finger(p.x + (to[k].x - p.x) * i / n, p.y + (to[k].y - p.y) * i / n, p.id)))
        await settleFrames(page, 2)
      }
      await send('touchEnd')
    }
    await page.tap('#map')
    await atHeight(page, 1)
    await checkPads(false)
    const model = await camera(page)
    assert(390 * 844 * 4 * model.scale ** 2 <= 1600001, 'phone pixel budget exceeded')
    await isPicture(page)
    const vi = await page.evaluate(() => document.documentElement.lang)
    assert.equal(vi, 'vi')
    assert.match(await page.locator('#plan-tip').textContent(), /Chạm vào phòng/)
    await page.screenshot({ path: join(shots, 'mobile-3d.png') })
    const small = await page.evaluate(() => {
      const wide = document.documentElement.scrollWidth > innerWidth
      const at = id => document.querySelector(id).getBoundingClientRect()
      const [a, b, plan] = [at('#plan-3d'), at('#plan-2d'), at('#plan')]
      return { wide, apart: b.left - a.right >= 0, inside: plan.left >= 0 && plan.right <= innerWidth }
    })
    assert.deepEqual(small, { wide: false, apart: true, inside: true })
    pass('M1', 'the home stands up on a phone, in Vietnamese')

    // Lose the release events in Godot, then resume with just one finger.
    await send('touchStart', [finger(170, 400), finger(220, 440, 1)])
    await settleFrames(page, 2)
    await page.evaluate(() => dispatchEvent(new Event('blur')))
    await send('touchEnd')
    await settleFrames(page, 2)
    await page.evaluate(() => dispatchEvent(new Event('focus')))
    await dragTo([finger(180, 420)], [finger(290, 500)])
    await page.waitForTimeout(600)
    const turned = await camera(page)
    assert(Math.abs(model.turn - turned.turn) > .1, 'one finger does not turn the home')
    await dragTo([finger(170, 400, 0), finger(220, 440, 1)], [finger(60, 290, 0), finger(330, 560, 1)], 12)
    await page.waitForTimeout(700)
    assert((await camera(page)).zoom < turned.zoom * .9, 'two fingers do not zoom')
    await page.screenshot({ path: join(shots, 'mobile-3d-close.png') })
    await dragTo([finger(60, 290, 0), finger(330, 560, 1)], [finger(175, 405, 0), finger(215, 435, 1)], 12)
    await page.waitForTimeout(700)
    assert(!await page.evaluate(() => document.querySelector('#plan').hidden), 'a gesture went down into a room')
    pass('M2', 'one finger turns, two zoom')

    await page.tap('#plan-2d')
    await atHeight(page, 0)
    await checkPads(true)
    assert(await page.locator('#plan img').isVisible())
    await page.screenshot({ path: join(shots, 'mobile-2d.png') })
    await page.tap('#plan-3d')
    await atHeight(page, 1)
    await checkPads(false)
    for (let i = 0; i < 2; i++) await page.evaluate(() => document.querySelector('#time').click())
    await page.waitForTimeout(700)
    await page.screenshot({ path: join(shots, 'mobile-3d-night.png') })
    for (let i = 0; i < 2; i++) await page.evaluate(() => document.querySelector('#time').click())
    // Somewhere in the middle there is a room.
    let down = false
    for (const [x, y] of [[195, 420], [170, 470], [220, 380], [195, 520]]) {
      await tap(x, y)
      await page.waitForTimeout(300)
      if (down = await page.evaluate(() => document.querySelector('#plan').hidden)) break
    }
    assert(down, 'a tap does not go down')
    await atHeight(page, 0)
    await page.screenshot({ path: join(shots, 'mobile-after-tap.png') })
    await checkPads(true)
    assert.equal((await camera(page)).finest, 1)
    pass('M3', 'sheet, night, and a tap down into ' + roomOfView(await hereIs(page)))
    await close()
  },

  async framed() {
    const nonce = randomBytes(18).toString('base64url')
    let origins = []
    const answer = (url, response) => {
      if (url.pathname !== '/hosts.json') return false
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ origins }))
      return true
    }
    const tour = await serve(join(build, 'godot'), { answer })
    const host = await serve('/nowhere', { answer: (url, response) => {
      if (url.pathname !== '/') { response.writeHead(204).end(); return true }
      response.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><style>html,body,iframe{margin:0;width:100%;height:100%;border:0;display:block}</style>
<iframe src="${tour.origin}/"></iframe><script>const f=document.querySelector('iframe'),n=${JSON.stringify(nonce)};window.got=[];let c=0
window.say=(t,more={})=>{const id='c'+ ++c;f.contentWindow.postMessage({p:'mirasa.tour/1',t,n,id,...more},'${tour.origin}');return id}
addEventListener('message',e=>{if(e.source!==f.contentWindow)return;got.push(e.data)
if(e.data.t==='tour.hello')f.contentWindow.postMessage({p:'mirasa.tour/1',t:'host.ready',n,locale:'vi',features:{mira:true,cta:true}},'${tour.origin}')})</script>`)
      return true
    } })
    origins = [host.origin]
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const page = await context.newPage()
    await watchRenderer(page)
    page.on('pageerror', e => errors.push('framed: ' + e.message))
    page.on('console', m => { if (m.type() === 'error') errors.push('framed: ' + m.text()) })
    const ready = waitReady(page)
    await page.goto(host.origin + '/')
    await ready
    await wait(page, () => got.some(m => m.t === 'tour.ready'), null, 60000)
    const inner = page.frames().find(f => f.url().startsWith(tour.origin))
    await spy(inner)
    const say = async (t, more) => {
      const id = await page.evaluate(([t, more]) => say(t, more), [t, more ?? {}])
      await wait(page, id => got.some(m => m.t === 'tour.ack' && m.id === id), id)
      const ack = await page.evaluate(id => got.find(m => m.t === 'tour.ack' && m.id === id), id)
      assert(ack.ok, JSON.stringify(ack))
    }
    const last = () => page.evaluate(() => got.filter(m => m.t === 'tour.state').at(-1))
    const mapIs = on => wait(page, on => got.filter(m => m.t === 'tour.state').at(-1)?.map_open === on, on)
    const lift = async () => {
      await inner.click('#map')
      await mapIs(true)
      await arrive(page, inner, [640, 420])
    }
    await lift()
    await page.screenshot({ path: join(shots, 'framed-3d-vi.png') })
    const keys = Object.keys(await last()).sort()
    assert.deepEqual(keys, ['curtains', 'lights', 'map_open', 'n', 'p', 'pause_reasons', 'paused', 'period', 't', 'view_id'])
    await say('cmd.close_overlays')
    await mapIs(false)
    assert(await inner.evaluate(() => document.querySelector('#plan').hidden && document.querySelector('#plan-room').hidden))
    await page.waitForTimeout(2000)
    pass('F1', 'cmd.close_overlays goes down, map_open is a plain false')

    const other = frame.views.findIndex((v, i) => roomOfView(i) && roomOfView(i) !== roomOfView(0))
    await lift()
    await say('cmd.jump', { view_id: frame.views[other][0] })
    await mapIs(false)
    await wait(page, id => got.filter(m => m.t === 'tour.state').at(-1)?.view_id === id, frame.views[other][0])
    await page.waitForTimeout(2000)
    assert.equal((await last()).view_id, frame.views[other][0])
    await page.screenshot({ path: join(shots, 'framed-after-jump.png') })
    pass('F2', `cmd.jump from above ends in ${frame.views[other][0]}`)

    // While the page's own dialog holds the tour nothing moves, and afterwards the plan is still there.
    await lift()
    await say('cmd.pause', { reason: 'host', on: true })
    await page.waitForTimeout(300)
    await say('cmd.pause', { reason: 'host', on: false })
    assert.equal((await last()).map_open, true)
    await say('cmd.set_period', { period: 3 })
    await page.waitForTimeout(500)
    assert.equal((await last()).map_open, true)
    await inner.click('#map')
    await mapIs(false)
    pass('F3', 'pause, resume and time of day leave it open')
    await atHeight(inner, 0)
    await inner.click('#map')
    await mapIs(true)
    await wait(inner, () => { tourCommand('stats'); return JSON.parse(tourStats).plan.share > 0 })
    await say('cmd.pause', { reason: 'host', on: true })
    const paused = await camera(inner)
    assert(paused.share > 0 && paused.share < 1)
    await settleFrames(inner, 8)
    assert.equal((await camera(inner)).share, paused.share)
    await say('cmd.jump', { view_id: frame.views[0][0] })
    await mapIs(false)
    await atHeight(inner, 0)
    await say('cmd.pause', { reason: 'host', on: false })
    await inner.click('#map')
    await mapIs(true)
    await say('cmd.close_overlays')
    await say('cmd.jump', { view_id: frame.views[other][0] })
    await mapIs(false)
    await atHeight(inner, 0)
    await wait(page, id => got.filter(m => m.t === 'tour.state').at(-1)?.view_id === id, frame.views[other][0])
    pass('F4', 'pause and jump during lift, close and jump while descending')
    await context.close(); tour.close(); host.close()
  },

  async calm() {
    const { page, close } = await open('calm', { viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' })
    await page.mouse.move(600, 400)
    await page.keyboard.press('m')
    assert.equal((await camera(page)).share, 1, 'reduced motion still animates the lift')
    const took = await arrive(page, page, [640, 420])
    const first = await page.screenshot({ path: join(shots, 'calm-3d.png') })
    await isPicture(page)
    await page.keyboard.press('m')
    assert.equal((await camera(page)).share, 0, 'reduced motion still animates the return')
    await settleFrames(page, 20)
    await page.mouse.move(4, 400)
    await page.waitForTimeout(200)
    const down = await page.screenshot({ path: join(shots, 'calm-after.png') })
    assert(!first.equals(down) && await page.evaluate(() => document.querySelector('#plan').hidden))
    pass('C1', `without motion it is there in ${took} ms, and gone at once`)
    await close()
  },
}

try {
  for (const name of wanted.length ? wanted : Object.keys(parts)) await parts[name]()
  assert.deepEqual(errors, [], 'errors in the browser')
  console.log('Cutaway in the browser PASSED', (wanted.length ? wanted : Object.keys(parts)).join(' '))
} finally {
  await browser.close()
  for (const server of servers) server.close()
}
