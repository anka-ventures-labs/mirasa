// What every browser check shares: the pinned driver, a static server for one export, and
// a way to call the player from the test.
//
// Playwright is pinned in foundation/package.json. Run `npm ci` in foundation/ once. It
// drives the installed Google Chrome, so no browser is downloaded.
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join, normalize } from 'node:path'
import { chromium } from 'playwright'

export { chromium }
// MIRASA_CHROME is another Chromium, for a machine in the cloud that has no Google Chrome and no graphics card.
const other = process.env.MIRASA_CHROME
const choice = other ? { executablePath: other } : { channel: 'chrome' }
export const launch = (...args) => chromium.launch({ ...choice, args: ['--enable-unsafe-swiftshader', ...(other ? ['--no-sandbox', '--use-angle=swiftshader'] : []), ...args] })
export const MOBILE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }
// Without a graphics card a full window takes seconds a frame. What is checked there does not depend on its size.
export const DESKTOP = { viewport: other ? { width: 480, height: 300 } : { width: 1280, height: 800 } }

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.wasm': 'application/wasm',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.pck': 'application/octet-stream',
}

// Serve one folder from 127.0.0.1, below `base`. `answer(url, response)` may take a request first.
export async function serve(root, { base = '/', cache = 'no-store', answer } = {}) {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://x')
    if (answer?.(url, response)) return
    const file = normalize(join(root, decodeURIComponent(url.pathname.slice(base.length)) || 'index.html'))
    try {
      if (!url.pathname.startsWith(base) || !file.startsWith(root)) throw new Error('outside')
      const found = await stat(file)
      if (!found.isFile()) throw new Error('not a file')
      response.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'content-length': found.size, 'cache-control': cache })
      createReadStream(file).pipe(response)
    } catch {
      response.writeHead(404).end()
    }
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  return { origin: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close() } }
}

// Keep the player's own command function in window.tourCommand, for exact poses.
export const keepCommand = () => {
  let attach
  Object.defineProperty(window, 'attachTour', {
    get: () => attach && ((command, ...rest) => { window.tourCommand = command; return attach(command, ...rest) }),
    set: fn => { attach = fn },
  })
}
