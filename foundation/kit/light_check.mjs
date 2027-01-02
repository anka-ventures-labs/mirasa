// L6: watch the baked light answer the switch and the time of day in the running export.
//
//   node foundation/kit/light_check.mjs <build> [--view <id>]
//
// Serves BUILD/godot from this process to Chrome. A second page reports the least texture
// units a WebGL2 device may have, and counts. Writes BUILD/light-check.json, which foundation/kit/light.py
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

// Atum World's renderer.js counts the texture units that each program uses, on a device that has 16 of them. Its five
// repairs of this renderer are not in the tour, so they stay off here (`mend: false`). It gets a page of its own, and
// the light is measured on the plain one.
const counter = 'window.atumWeb={checkUnits:true,maxTextureUnits:16,mend:false};\n'
  + await readFile(new URL('../atum/web/renderer.js', import.meta.url), 'utf8')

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
  const enter = async script => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    page.on('pageerror', e => problems.push('page: ' + e.message))
    page.on('console', m => /error|warning.*(texture|shader|webgl)/i.test(m.type() + ' ' + m.text()) && problems.push('console: ' + m.text().split('\n')[0]))
    if (script) await page.addInitScript(script)
    await page.addInitScript(keepCommand)
    await page.goto(`${server.origin}/index.html`)
    await page.waitForFunction(() => window.tourCommand, null, { timeout: 90000 })
    const command = (...a) => page.evaluate(a => window.tourCommand(...a), a)
    const settle = (n = 20) => page.evaluate(n => new Promise(done => { const step = () => (n-- ? requestAnimationFrame(step) : done()); step() }), n)
    return { page, command, settle }
  }
  const { page, command, settle } = await enter()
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
  const file = await page.evaluate(() => window.atumPack.file)
  await page.close()
  const small = await enter(counter)
  await small.command('jump', index)
  for (const period of [1, 3]) {
    await small.command('period', period)
    await small.settle()
  }
  // Pack selection uses a disposable WebGL context. Count only the player's programs
  // and never attribute a fallback pack's measurements to the pack we photographed.
  const { counted, units } = await small.page.evaluate(() => ({
    counted: window.atumPack.file,
    units: window.atumRenderer.checkUnits(document.getElementById('canvas').getContext('webgl2')),
  }))
  if (counted !== file) problems.push(`counted ${counted} but measured light in ${file}`)
  if (units.error) problems.push(`WebGL error ${units.error}`)
  if (units.limit !== 16 || !units.programs) problems.push(`${units.programs} programs counted on a device with ${units.limit} texture units`)
  problems.push(...units.clashes, ...units.overLimit)
  const ratio = seen.night.light / Math.max(off.light, 1e-6)
  if (ratio < 20) problems.push(`the lamps make the middle of the view "${name}" only ${ratio.toFixed(1)} times lighter at night, floor 20. `
    + `Compare light-shots/${name}-night.png with ${name}-night-off.png: look for a room without downlights, or a view that faces a window`)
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
