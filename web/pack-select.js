// Picks one scene pack before the engine starts, from what this browser can really draw.
//
// Every compressed format a pack uses is uploaded to a disposable WebGL2 context, sampled
// and read back. An extension's name alone is not trusted. Anything unclear gets the
// portable pack, which holds ordinary images. foundation/verify.py checks that the formats
// below are the ones in the exported packs.
(function () {
  'use strict'

  const PORTABLE = 'index.pck'
  // Each block decodes to one known colour.
  const solid = [0, 0, 0, 0, 0, 0]
  const RED565 = [0x00, 0xf8, 0, 0, 0, 0, 0, 0]
  const ETC_RED = [0xff, 0, 0, 0, 0, 0, 0, 0]
  const PACKS = {
    desktop: {
      file: 'unit.desktop.pck',
      extensions: ['WEBGL_compressed_texture_s3tc', 'EXT_texture_compression_rgtc'],
      formats: {
        DXT1: [0x83f0, RED565, [255, 0, 0, 255]],
        DXT5: [0x83f3, [128, 0, ...solid, ...RED565], [255, 0, 0, 128]],
        RGTC_RG: [0x8dbd, [255, 0, ...solid, 128, 0, ...solid], [255, 128, 0, 255]],
      },
    },
    mobile: {
      file: 'unit.mobile.pck',
      extensions: ['WEBGL_compressed_texture_etc'],
      formats: {
        ETC2_RGB8: [0x9274, ETC_RED, [255, 2, 2, 255]],
        ETC2_RGBA8: [0x9278, [128, 0, ...solid, ...ETC_RED], [255, 2, 2, 128]],
        ETC2_RG11: [0x9272, [255, 0, ...solid, 128, 0, ...solid], [255, 128, 0, 255]],
      },
    },
  }

  function painter(gl) {
    const program = gl.createProgram()
    for (const [kind, source] of [
      [gl.VERTEX_SHADER, '#version 300 es\nvoid main(){gl_Position=vec4(vec2(gl_VertexID&1,gl_VertexID>>1)*4.-1.,0,1);}'],
      [gl.FRAGMENT_SHADER, '#version 300 es\nprecision highp float;uniform sampler2D t;out vec4 c;void main(){c=textureLod(t,vec2(.5),0.);}'],
    ]) {
      const shader = gl.createShader(kind)
      gl.shaderSource(shader, source)
      gl.compileShader(shader)
      gl.attachShader(program, shader)
    }
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null
    gl.useProgram(program)
    return function draws([format, block, want]) {
      gl.bindTexture(gl.TEXTURE_2D, gl.createTexture())
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
      gl.compressedTexImage2D(gl.TEXTURE_2D, 0, format, 4, 4, 0, new Uint8Array(block))
      gl.drawArrays(gl.TRIANGLES, 0, 3)
      const seen = new Uint8Array(4)
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, seen)
      return gl.getError() === gl.NO_ERROR && want.every((v, i) => Math.abs(v - seen[i]) <= 8)
    }
  }

  // The packs this browser proved it can sample.
  function supported() {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    let gl = null
    try {
      gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: false, antialias: false })
      if (!gl || gl.isContextLost()) return []
      if (gl.getParameter(gl.MAX_TEXTURE_SIZE) < 4096 || gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) < 16) return []
      const draws = painter(gl)
      if (!draws) return []
      const known = gl.getSupportedExtensions() || []
      return Object.keys(PACKS).filter(name => {
        const pack = PACKS[name]
        if (!pack.extensions.every(e => known.includes(e) && gl.getExtension(e))) return false
        const enums = Array.from(gl.getParameter(gl.COMPRESSED_TEXTURE_FORMATS) || [])
        return Object.values(pack.formats).every(f => enums.includes(f[0]) && draws(f))
      })
    } catch {
      return []
    } finally {
      // Phones allow few live contexts, and the engine needs the next one.
      gl?.getExtension('WEBGL_lose_context')?.loseContext()
      canvas.width = canvas.height = 0
    }
  }

  // A phone or tablet never gets the larger pack, whatever its GPU can decode.
  function handheld() {
    return Boolean(navigator.userAgentData?.mobile || matchMedia('(pointer: coarse)').matches)
  }

  function asked() {
    return /[#&]pack=(portable|mobile|desktop)\b/.exec(location.hash)?.[1]
  }

  function choose() {
    const wanted = asked()
    if (wanted === 'portable') return PORTABLE
    const can = supported()
    const order = wanted ? [wanted] : handheld() ? ['mobile'] : ['desktop', 'mobile']
    const name = order.find(n => can.includes(n))
    return name ? PACKS[name].file : PORTABLE
  }

  let chosen = PORTABLE
  let restarting = false
  window.tourPack = {
    formats: Object.fromEntries(Object.values(PACKS).map(p => [p.file, Object.keys(p.formats)])),
    pick() {
      chosen = choose()
      window.tourPack.file = chosen
      return chosen
    },
    // A pack that will not start is replaced once, by a clean page on the same address.
    // The portable pack has no replacement, so its failure reaches the normal error text.
    failed() {
      if (restarting) return true
      if (chosen === PORTABLE) return false
      restarting = true
      const rest = location.hash.replace(/^#/, '').split('&').filter(p => p && !p.startsWith('pack='))
      history.replaceState(history.state, '', '#' + [...rest, 'pack=portable'].join('&'))
      location.reload()
      return true
    },
  }
})()
