// Start an export in Chrome once per pack and per failure, and measure what it uses.
//
//   node foundation/exterior/web_check.mjs <build> [--only a,b]
//
// Serves BUILD/godot below a subpath from this process. Writes BUILD/web-check.json, which
// gates G1, G3, W1 and W7 of foundation/verify.py read, and screenshots to BUILD/web-shots.
// One desktop GPU ran this: it says nothing about the memory or decoders of a real phone.
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DESKTOP, MOBILE, keepCommand, launch, serve } from '../acceptance/chrome.mjs'

const build = resolve(process.argv[2])
const root = join(build, 'godot')
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1].split(',') : null
const frame = JSON.parse(await readFile(join(build, 'web/unit_frame.json'), 'utf8'))
const PACKS = ['index.pck', 'unit.mobile.pck', 'unit.desktop.pck']
const BASE = '/tours/check/'

const server = await serve(root, { base: BASE })
const { origin } = server

// Hides extensions from every context of the page, as an older GPU would.
const hide = names => {
  const list = WebGL2RenderingContext.prototype.getSupportedExtensions
  const get = WebGL2RenderingContext.prototype.getExtension
  WebGL2RenderingContext.prototype.getSupportedExtensions = function () {
    return list.call(this).filter(n => !names.includes(n))
  }
  WebGL2RenderingContext.prototype.getExtension = function (n) {
    return names.includes(n) ? null : get.call(this, n)
  }
}
const COMPRESSED = [
  'WEBGL_compressed_texture_s3tc', 'WEBGL_compressed_texture_s3tc_srgb', 'WEBGL_compressed_texture_etc',
  'WEBGL_compressed_texture_etc1', 'WEBGL_compressed_texture_astc', 'EXT_texture_compression_rgtc', 'EXT_texture_compression_bptc',
]
const CASES = {
  desktop: { ...DESKTOP, want: 'unit.desktop.pck', full: true },
  phone: { ...MOBILE, want: 'unit.mobile.pck' },
  mobile_pack: { ...DESKTOP, hash: '#pack=mobile', want: 'unit.mobile.pck', full: true },
  portable_pack: { ...DESKTOP, hash: '#pack=portable', want: 'index.pck', full: true },
  no_extensions: { ...MOBILE, hide: COMPRESSED, want: 'index.pck' },
  no_rgtc: { ...DESKTOP, hide: ['EXT_texture_compression_rgtc', 'WEBGL_compressed_texture_etc'], want: 'index.pck' },
  missing_pack: { ...DESKTOP, block: 'unit.desktop.pck', want: 'index.pck', restarts: true },
}

const browser = await launch()
const cases = {}
const shots = join(build, 'web-shots')
await mkdir(shots, { recursive: true })

async function light(page) {
  // Mean linear luminance of the canvas as shown, from a screenshot decoded in the page.
  const png = await page.locator('#canvas').screenshot()
  return page.evaluate(async src => {
    const img = new Image()
    img.src = src
    await img.decode()
    const c = Object.assign(document.createElement('canvas'), { width: 96, height: 60 })
    const g = c.getContext('2d')
    g.drawImage(img, 0, 0, 96, 60)
    const d = g.getImageData(0, 0, 96, 60).data
    let sum = 0
    for (let i = 0; i < d.length; i += 4) sum += 0.2126 * (d[i] / 255) ** 2.2 + 0.7152 * (d[i + 1] / 255) ** 2.2 + 0.0722 * (d[i + 2] / 255) ** 2.2
    return sum / (d.length / 4)
  }, 'data:image/png;base64,' + png.toString('base64'))
}

async function run(name, spec) {
  const context = await browser.newContext({ viewport: spec.viewport, hasTouch: spec.hasTouch, isMobile: spec.isMobile })
  const page = await context.newPage()
  const errors = [], requests = [], problems = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', m => m.type() === 'error' && errors.push(m.text()))
  page.on('request', r => r.url().startsWith(origin) && requests.push(r.url().slice(origin.length + BASE.length) || 'index.html'))
  if (spec.hide) await page.addInitScript(hide, spec.hide)
  if (spec.block) await page.route('**/' + spec.block, r => r.fulfill({ status: 404, body: '' }))
  await page.addInitScript(keepCommand)
  const began = Date.now()
  await page.goto(origin + BASE + 'index.html' + (spec.hash ?? ''))
  const command = (...a) => page.evaluate(a => window.tourCommand(...a), a)
  const settle = (n = 8) => page.evaluate(n => new Promise(done => { const step = () => (n-- ? requestAnimationFrame(step) : done()); step() }), n)
  await page.waitForFunction(() => window.tourCommand, null, { timeout: 90000 })
  await settle(20)
  const stats = async () => {
    await command('stats')
    return JSON.parse(await page.evaluate(() => window.tourStats))
  }
  const found = { file: await page.evaluate(() => window.tourPack.file), boot_ms: Date.now() - began, stats: await stats() }
  // The engine's loader asks for a missing file four times before it gives up.
  const packs = requests.filter(r => PACKS.includes(r)).filter((r, i, all) => r !== all[i - 1])
  if (found.file !== spec.want) problems.push(`loaded ${found.file}, expected ${spec.want}`)
  const expected = spec.restarts ? [spec.block, spec.want] : [spec.want]
  if (JSON.stringify(packs) !== JSON.stringify(expected)) problems.push(`pack requests ${packs}`)
  // The one missing file is expected to be reported by the browser itself.
  const real = spec.block ? errors.filter(e => !/404|Failed loading file/.test(e)) : errors
  if (real.length) problems.push(...real.map(e => 'console: ' + e))
  if (found.stats.lost) problems.push(`${found.stats.lost} textures did not load`)
  const bare = found.stats.without.filter(n => !frame.open_air.includes(n))
  if (bare.length) problems.push(`no reflection box: ${bare}`)
  if (spec.full) {
    await page.addStyleTag({ content: '#tour,#status{visibility:hidden!important}' })
    found.views = {}
    const mirrors = new Set()
    for (const [i, view] of frame.views.entries()) {
      await command('jump', i)
      await settle()
      const s = await stats()
      found.views[view[0]] = { draws: s.draws, triangles: s.triangles, mirror: s.live }
      if (s.live >= 0) mirrors.add(s.live)
      await page.locator('#canvas').screenshot({ path: join(shots, `${name}-${view[0]}.png`) })
    }
    found.mirrors = [...mirrors].sort()
    await command('jump', 0)
    await command('period', 3)
    await settle(12)
    const on = await light(page)
    await command('lights')
    await settle(12)
    const off = await light(page)
    await command('lights')
    await settle(12)
    const back = await light(page)
    found.lamps = { on, off, back }
    if (!(on > off * 3) || Math.abs(back - on) > on * 0.05) problems.push('the lamp switch does not change the room')
  } else {
    await page.screenshot({ path: join(shots, `${name}.png`) })
  }
  await context.close()
  return { ...found, requests, problems }
}

try {
  for (const [name, spec] of Object.entries(CASES)) {
    if (only && !only.includes(name)) continue
    cases[name] = await run(name, spec).catch(e => ({ problems: [String(e.message).split('\n')[0]] }))
    console.log(name, cases[name].file, cases[name].boot_ms, 'ms', JSON.stringify(cases[name].stats ?? {}), cases[name].problems.join(' | ') || 'ok')
  }
} finally {
  await browser.close()
  server.close()
}
const packs = {}
for (const name of PACKS) packs[name] = createHash('sha256').update(await readFile(join(root, name))).digest('hex')
const path = join(build, 'web-check.json')
let kept = {}
if (only) kept = JSON.parse(await readFile(path, 'utf8').catch(() => '{}'))
const same = JSON.stringify(kept.packs) === JSON.stringify(packs)
await writeFile(path, JSON.stringify({ schema: 'mirasa.web-check/1', packs, cases: { ...(same ? kept.cases : {}), ...cases } }, null, 1) + '\n')
process.exitCode = Object.values(cases).some(c => c.problems.length) ? 1 : 0
