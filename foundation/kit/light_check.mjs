// L6: watch the baked light answer the switch and the time of day in the running export.
//
//   node foundation/kit/light_check.mjs <build> [--view <id>]
//
// Serves BUILD/godot from this process to a Chrome that reports the least texture units a
// WebGL2 device may have. Writes BUILD/light-check.json, which foundation/kit/light.py
// judges, and screenshots to BUILD/light-shots.
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { keepCommand, launch, serve } from '../acceptance/chrome.mjs'

const build = resolve(process.argv[2])
const root = join(build, 'godot')
const frame = JSON.parse(await readFile(join(build, 'web/unit_frame.json'), 'utf8'))
const PERIODS = ['morning', 'day', 'sunset', 'night']

// The patch to watch: the middle of the kitchen view, or of the first room with lamps.
const asked = process.argv.includes('--view') ? process.argv[process.argv.indexOf('--view') + 1] : null
const room = eye => frame.rooms.find(r => eye[0] >= r.min[0] && eye[0] <= r.max[0] && eye[2] >= r.min[1] && eye[2] <= r.max[1])
const inside = v => frame.spots.some(p => { const r = room(v[1]); return r && r === room(p) })
let index = frame.views.findIndex(v => (asked ? v[0] === asked : room(v[1])?.kind === 'kitchen' && inside(v)))
if (index < 0) index = frame.views.findIndex(inside)
if (index < 0 || (asked && frame.views[index][0] !== asked)) throw new Error('No view of a room with lamps')
const name = frame.views[index][0]

const server = await serve(root)

// A device with 16 fragment units: the engine places its own textures below that number.
const small = () => {
  const P = WebGL2RenderingContext.prototype
  const get = P.getParameter, use = P.useProgram, context = HTMLCanvasElement.prototype.getContext
  const used = new Set()
  P.getParameter = function (n) {
    const v = get.call(this, n)
    return n === 0x8872 ? Math.min(v, 16) : n === 0x8b4d ? Math.min(v, 32) : v
  }
  P.useProgram = function (p) {
    if (p) used.add(p)
    return use.call(this, p)
  }
  HTMLCanvasElement.prototype.getContext = function (kind, options) {
    const gl = context.call(this, kind, options)
    if (gl && kind === 'webgl2' && this.id === 'canvas') window.tourGl = gl
    return gl
  }
  const SAMPLERS = { 0x8b5e: '2D', 0x8b5f: '3D', 0x8b60: 'Cube', 0x8b62: '2DShadow', 0x8dc1: '2DArray', 0x8dc4: '2DArrayShadow', 0x8dc5: 'CubeShadow' }
  window.tourUnits = () => {
    const gl = window.tourGl
    const found = { programs: 0, fragment: 0, highest: 0, program: '', clashes: [], error: gl.getError(), limit: gl.getParameter(0x8872) }
    for (const p of used) {
      if (!gl.isProgram(p) || !gl.getProgramParameter(p, gl.LINK_STATUS)) continue
      found.programs++
      const at = new Map(), names = []
      const source = gl.getAttachedShaders(p)?.map(s => [gl.getShaderParameter(s, gl.SHADER_TYPE), gl.getShaderSource(s) ?? '']) ?? []
      const fragment = source.find(([t]) => t === gl.FRAGMENT_SHADER)?.[1]
      for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
        const u = gl.getActiveUniform(p, i)
        if (!SAMPLERS[u.type]) continue
        // Without its source a sampler counts for the fragment stage.
        if (fragment && !fragment.includes(u.name.replace(/\[0\]$/, ''))) continue
        const unit = gl.getUniform(p, gl.getUniformLocation(p, u.name))
        names.push(`${u.name}:${unit}`)
        found.highest = Math.max(found.highest, unit + u.size - 1)
        // Two kinds of sampler on one unit is a draw error in WebGL.
        if (at.has(unit) && at.get(unit) !== u.type) found.clashes.push(`${names[0]} ${u.name} on unit ${unit}`)
        at.set(unit, u.type)
      }
      if (names.length > found.fragment) Object.assign(found, { fragment: names.length, program: names.join(' ') })
    }
    return found
  }
}

const measure = (page, png, region) => page.evaluate(async ([src, [x0, y0, x1, y1]]) => {
  const img = new Image()
  img.src = src
  await img.decode()
  const c = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height })
  const g = c.getContext('2d')
  g.drawImage(img, 0, 0)
  const linear = v => (v <= 10 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)
  const bins = new Array(96).fill(0)
  const whole = g.getImageData(0, 0, img.width, img.height).data
  for (let i = 0; i < whole.length; i += 4) for (let k = 0; k < 3; k++) bins[k * 32 + (whole[i + k] >> 3)] += 4 / whole.length / 3
  const [x, y] = [Math.round(x0 * img.width), Math.round(y0 * img.height)]
  const w = Math.round(x1 * img.width) - x, h = Math.round(y1 * img.height) - y, d = g.getImageData(x, y, w, h).data
  // The middle one of 48 tiles. A television or a lit sign in the patch shines whether the
  // lamps are on or not, and fills a few tiles only.
  const sums = new Float64Array(48), n = new Float64Array(48)
  for (let i = 0; i < w * h; i++) {
    const tile = Math.floor(Math.floor(i / w) * 6 / h) * 8 + Math.floor(i % w * 8 / w)
    sums[tile] += 0.2126 * linear(d[i * 4]) + 0.7152 * linear(d[i * 4 + 1]) + 0.0722 * linear(d[i * 4 + 2])
    n[tile]++
  }
  const tiles = [...sums].map((v, i) => v / n[i]).sort((a, b) => a - b)
  return { light: (tiles[23] + tiles[24]) / 2, bins }
}, ['data:image/png;base64,' + png.toString('base64'), region])

const browser = await launch()
const problems = []
let result
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  page.on('pageerror', e => problems.push('page: ' + e.message))
  page.on('console', m => /error|warning.*(texture|shader|webgl)/i.test(m.type() + ' ' + m.text()) && problems.push('console: ' + m.text().split('\n')[0]))
  await page.addInitScript(small)
  await page.addInitScript(keepCommand)
  await page.goto(`${server.origin}/index.html`)
  const command = (...a) => page.evaluate(a => window.tourCommand(...a), a)
  const settle = (n = 20) => page.evaluate(n => new Promise(done => { const step = () => (n-- ? requestAnimationFrame(step) : done()); step() }), n)
  await page.waitForFunction(() => window.tourCommand, null, { timeout: 90000 })
  await page.addStyleTag({ content: '#tour,#status{visibility:hidden!important}' })
  const shots = join(build, 'light-shots')
  await mkdir(shots, { recursive: true })
  const region = [1 / 3, 0.4, 2 / 3, 0.8]
  const look = async label => {
    await settle()
    return measure(page, await page.locator('#canvas').screenshot({ path: join(shots, `${name}-${label}.png`) }), region)
  }
  await command('jump', index)
  const seen = {}
  for (const [i, period] of PERIODS.entries()) {
    await command('period', i)
    seen[period] = await look(period)
  }
  await command('lights')
  const off = await look('night-off')
  await command('lights')
  const back = await look('night-restored')
  // By lamplight a deep room hardly changes with the hour. With the lamps out only the
  // baked daylight is left, and that has to follow it.
  await command('lights')
  const plain = { night: off }
  for (const [i, period] of PERIODS.entries()) {
    if (period === 'night') continue
    await command('period', i)
    plain[period] = await look(`${period}-off`)
  }
  await command('lights')
  const distance = (a, b) => a.bins.reduce((sum, v, i) => sum + Math.abs(v - b.bins[i]), 0) / 2
  const compare = set => Object.fromEntries(PERIODS.flatMap((a, i) => PERIODS.slice(i + 1).map(b => [`${a}-${b}`, distance(set[a], set[b])])))
  const lit = compare(seen), daylight = compare(plain)
  const units = await page.evaluate(() => window.tourUnits())
  if (units.error) problems.push(`WebGL error ${units.error}`)
  if (units.limit !== 16 || units.highest > 15) problems.push(`textures on unit ${units.highest} of ${units.limit}`)
  problems.push(...units.clashes)
  const ratio = seen.night.light / Math.max(off.light, 1e-6)
  if (ratio < 20) problems.push(`the lamps make the middle of the view "${name}" only ${ratio.toFixed(1)} times lighter at night, floor 20. `
    + `Compare light-shots/${name}-night.png with ${name}-night-off.png: look for a room without downlights, or a view that faces a window`)
  const file = await page.evaluate(() => window.tourPack.file)
  result = {
    schema: 'mirasa.light-check/1', file, pack: createHash('sha256').update(await readFile(join(root, file))).digest('hex'),
    view: name, region, night_on: seen.night.light, night_off: off.light,
    night_ratio: ratio, restored: seen.night.light ? back.light / seen.night.light : 0,
    periods: Object.fromEntries(PERIODS.map(p => [p, seen[p].light])), distances: { lit, daylight, repeat: distance(seen.night, back) },
    units, problems,
  }
} finally {
  await browser.close()
  server.close()
}
await writeFile(join(build, 'light-check.json'), JSON.stringify(result, null, 1) + '\n')
console.log('LIGHT_CHECK', JSON.stringify(result))
for (const text of problems) console.log('FAIL L6', text)
process.exitCode = problems.length ? 1 : 0
