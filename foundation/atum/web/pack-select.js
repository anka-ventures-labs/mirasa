// Picks one scene pack before the engine starts from what this browser can really draw.
// Every compressed texture format a pack uses is uploaded as a 4x4 block to a disposable
// WebGL2 context, sampled in a draw call, and read back to verify actual decode output.
// Configure pack filenames or routes via window.atumWeb.packs or atumPack.pick(options).
(() => {
  'use strict'

  const DEFAULT_PORTABLE = 'index.pck'
  const solid = [0, 0, 0, 0, 0, 0]
  const RED565 = [0x00, 0xf8, 0, 0, 0, 0, 0, 0]
  const ETC_RED = [0xff, 0, 0, 0, 0, 0, 0, 0]
  const BASE_PACKS = {
    desktop: {
      file: 'desktop.pck',
      extensions: ['WEBGL_compressed_texture_s3tc', 'EXT_texture_compression_rgtc'],
      formats: {
        DXT1: [0x83f0, RED565, [255, 0, 0, 255]],
        DXT5: [0x83f3, [128, 0, ...solid, ...RED565], [255, 0, 0, 128]],
        RGTC_RG: [0x8dbd, [255, 0, ...solid, 128, 0, ...solid], [255, 128, 0, 255]],
      },
    },
    mobile: {
      file: 'mobile.pck',
      extensions: ['WEBGL_compressed_texture_etc'],
      formats: {
        ETC2_RGB8: [0x9274, ETC_RED, [255, 2, 2, 255]],
        ETC2_RGBA8: [0x9278, [128, 0, ...solid, ...ETC_RED], [255, 2, 2, 128]],
        ETC2_RG11: [0x9272, [255, 0, ...solid, 128, 0, ...solid], [255, 128, 0, 255]],
      },
    },
  }

  function resolveConfig(options = {}) {
    const cfg = { ...(window.atumWeb?.packs || {}), ...(options || {}) }
    const portable = cfg.portable || DEFAULT_PORTABLE
    const packs = {}
    for (const [family, base] of Object.entries(BASE_PACKS)) {
      const override = cfg[family]
      packs[family] = typeof override === 'string'
        ? { ...base, file: override }
        : override && typeof override === 'object'
        ? { ...base, ...override }
        : base
    }
    return { portable, packs, order: cfg.order }
  }

  function painter(gl) {
    const program = gl.createProgram()
    for (const [kind, src] of [
      [gl.VERTEX_SHADER, '#version 300 es\nvoid main(){gl_Position=vec4(vec2(gl_VertexID&1,gl_VertexID>>1)*4.-1.,0,1);}'],
      [gl.FRAGMENT_SHADER, '#version 300 es\nprecision highp float;uniform sampler2D t;out vec4 c;void main(){c=textureLod(t,vec2(.5),0.);}'],
    ]) {
      const sh = gl.createShader(kind)
      gl.shaderSource(sh, src)
      gl.compileShader(sh)
      gl.attachShader(program, sh)
      gl.deleteShader(sh)
    }
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null
    gl.useProgram(program)
    const tex = gl.createTexture(), seen = new Uint8Array(4)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    return ([format, block, want]) => {
      gl.compressedTexImage2D(gl.TEXTURE_2D, 0, format, 4, 4, 0, new Uint8Array(block))
      gl.drawArrays(gl.TRIANGLES, 0, 3)
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, seen)
      return gl.getError() === gl.NO_ERROR && want.every((v, i) => Math.abs(v - seen[i]) <= 8)
    }
  }

  // Probe candidate packs in preference order and stop at the first family that decodes cleanly.
  function probe(order, packs = BASE_PACKS) {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    let gl = null
    try {
      gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: false, antialias: false })
      if (!gl || gl.isContextLost()) return null
      if (gl.getParameter(gl.MAX_TEXTURE_SIZE) < 4096 || gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) < 16) return null
      const draws = painter(gl)
      if (!draws) return null
      const known = gl.getSupportedExtensions() || []
      for (const name of order) {
        const pack = packs[name]
        if (!pack) continue
        if (!pack.extensions.every((e) => known.includes(e) && gl.getExtension(e))) continue
        const enums = Array.from(gl.getParameter(gl.COMPRESSED_TEXTURE_FORMATS) || [])
        if (Object.values(pack.formats).every((f) => enums.includes(f[0]) && draws(f))) {
          return { family: name, file: pack.file }
        }
      }
      return null
    } catch {
      return null
    } finally {
      gl?.getExtension('WEBGL_lose_context')?.loseContext()
      canvas.width = canvas.height = 0
    }
  }

  function choose(options) {
    const { portable, packs, order: customOrder } = resolveConfig(options)
    const hash = typeof location !== 'undefined' ? location.hash : ''
    const wanted = /[#&]pack=(portable|mobile|desktop)\b/.exec(hash)?.[1]
    if (wanted === 'portable') return { family: 'portable', file: portable, portable }
    const handheld = Boolean(
      (typeof navigator !== 'undefined' && navigator.userAgentData?.mobile) ||
      (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches)
    )
    const order = wanted ? [wanted] : customOrder || (handheld ? ['mobile'] : ['desktop', 'mobile'])
    const found = probe(order, packs)
    return found ? { ...found, portable } : { family: 'portable', file: portable, portable }
  }

  let chosen = DEFAULT_PORTABLE, portableFile = DEFAULT_PORTABLE, restarting = false
  window.atumPack = {
    formats: Object.fromEntries(Object.entries(BASE_PACKS).map(([family, p]) => [family, Object.keys(p.formats)])),
    probe,
    pick(options) {
      const result = choose(options)
      chosen = result.file
      portableFile = result.portable
      window.atumPack.file = result.file
      window.atumPack.family = result.family
      return result.file
    },
    failed() {
      if (restarting) return true
      if (chosen === portableFile) return false
      restarting = true
      const rest = location.hash.replace(/^#/, '').split('&').filter((p) => p && !p.startsWith('pack='))
      history.replaceState(history.state, '', '#' + [...rest, 'pack=portable'].join('&'))
      location.reload()
      return true
    },
  }
})()
