// Five mistakes of Godot's simple renderer (4.7), put right on the way to the graphics card, plus two opt-in WebGL 2 phone speedups (state deduplication / sync IPC query cache and honest KHR_parallel_shader_compile deferred verification). The page changes the words of the renderer's own shader; Godot stays as it was released.
//
// Light: it turns the light of a shadowed sun into a screen colour by itself and then adds two screen colours. Two halves of a light add up to far more than the light that way, and
// whatever the sun shines on comes out white. The same draw call holds both, so here they are added as light first. A second shadowed lamp on the same thing is still added the old way.
//
// Colour: many things of one kind that bring numbers of their own (use_custom_data) and no colours are drawn as if each had brought the colour black.
//
// Corners: of the four numbers that a corner may bring in bytes or halves (CUSTOM0 to CUSTOM3) only a quarter or half arrive, since it counts them by four bytes each. Far cars were all white
// that way, for the part that says "this is paint" was lost.
//
// Shade: before it asks what lies in the shadow, it goes a little way along the direction of the surface, so that nothing shades itself. A surface that is stored the wrong way round and drawn from
// both sides is turned only later, so there it went the wrong way: a road drew rings on itself when the sun was low, and wooden poles stood dark in the sun. Here it always goes toward the eye.
//
// Bright: on a dense screen the world is drawn smaller, kept, and enlarged with the tone curve. What keeps it holds nothing brighter than white, so a sky near the sun was one flat grey and
// everything in the sun was dull. Such a store gets halves, which hold it. Only stores that are smaller than the page's picture: drawn at full size, the tone curve comes before the store.
//
// Opt-in speedups (all OFF unless asked for in window.atumWeb or URL query; measured only in slowed Chrome, not yet on a real iPhone):
//   glCache: true | 'mobile'          Zero-allocation WebGL 2 state deduplicator and sync IPC query cache (getParameter, checkFramebufferStatus).
//   parallelShaders: true | 'mobile'  Uses KHR_parallel_shader_compile to avoid serial COMPILE_STATUS/LINK_STATUS stalls, then polls COMPLETION_STATUS_KHR and checks the real status asynchronously, reporting any broken shader loudly in console.error and on the page.
//   strictShaders: true               Forces the old synchronous COMPILE_STATUS/LINK_STATUS checks even if parallelShaders is set (also ?strictShaders=1).
//
// atumRenderer in the console tells how many shaders were changed, how many looked strange, how many redundant calls were skipped, and any broken shaders caught asynchronously.
(() => {
  if (!window.WebGL2RenderingContext) return
  const opts = window.atumWeb || {}
  const search = (typeof location !== 'undefined' && typeof URLSearchParams === 'function')
    ? new URLSearchParams(location.search) : null
  const flag = (val, key) => {
    if (search?.has(key)) {
      const q = search.get(key)
      return q !== '0' && q !== 'false'
    }
    if (val === 'mobile') return !!window.atumMobile
    return !!val
  }
  const strict = flag(opts.strictShaders, 'strictShaders')
  const useCache = flag(opts.glCache, 'glCache')
  const useParallel = !strict && flag(opts.parallelShaders, 'parallelShaders')
  const useUnitCheck = flag(opts.checkUnits, 'checkUnits')
  // mend: false counts on the picture that Godot draws by itself, for a game that ships without these repairs.
  const useMend = flag(opts.mend ?? true, 'mend')
  const unitCapRaw = search?.has('maxTextureUnits') ? Number(search.get('maxTextureUnits')) : Number(opts.maxTextureUnits || 0)
  const maxTextureUnits = Number.isFinite(unitCapRaw) && unitCapRaw > 0 ? unitCapRaw : 0

  const base = 'frag_color.rgb *= exposure;'
  const sun = 'additive_light_color *= exposure;'
  const last = 'frag_color.rgb += additive_light_color;'
  const main = 'void main() {'
  const own = 'instance_color.zw = unpackHalf2x16(instance_color_custom_data_input.y);'
  const ask = 'vec3 base_normal_bias = normalize(normal_interp) * (1.0 - max(0.0, dot(directional_shadows[directional_shadow_index].direction, -normalize(normal_interp))));'
  const seen = window.atumRenderer = {
    light: 0, colour: 0, shade: 0, corners: 0, bright: 0, strange: 0,
    cache: useCache, parallel: false, strict: !useParallel,
    skipped: 0, shaderSkips: 0, brokenShaders: 0, shaderErrors: [],
    unitCheck: useUnitCheck, unitClashes: [],
  }
  const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())
  const once = (text, ...parts) => parts.every((part) => text.split(part).length === 2) || (seen.strange++, false)
  const mend = (text) => {
    if (typeof text !== 'string') return text
    if (text.includes(own) && once(text, own)) {
      seen.colour++
      text = text.replace(own, `${own}\nif (instance_color_custom_data_input.x == 0u && instance_color_custom_data_input.y == 0u) instance_color = vec4(1.0);`)
    }
    if (text.includes(last) && once(text, base, sun, last, main)) {
      seen.light++
      text = text
        .replace(base, `atum_base = frag_color.rgb;\n${base}`)
        .replace(sun, `#ifdef BASE_PASS\nadditive_light_color += atum_base;\n#endif\n${sun}`)
        .replace(last, `#ifdef BASE_PASS\nfrag_color.rgb = additive_light_color;\n#else\n${last}\n#endif`)
        .replace(main, `vec3 atum_base = vec3(0.0);\n${main}`)
    }
    if (text.includes(ask) && once(text, ask)) {
      seen.shade++
      text = text.replace(ask, `vec3 atum_way = dot(normal_interp, vertex_interp) > 0.0 ? -normal_interp : normal_interp;\n${ask.replaceAll('normal_interp', 'atum_way')}`)
    }
    return text
  }
  const gl = WebGL2RenderingContext.prototype
  const send = gl.shaderSource
  if (useMend) gl.shaderSource = function (shader, text) { return send.call(this, shader, mend(text)) }
  // CUSTOM0 to CUSTOM3 are the places 6 to 9 of a corner, and 16 further on for where it was a frame ago.
  const BYTE = 5120, UNSIGNED_BYTE = 5121, HALF_FLOAT = 5131
  const point = gl.vertexAttribPointer
  gl.vertexAttribPointer = function (at, size, type, ...more) {
    const place = at % 16
    if (useMend && place > 5 && place < 10 && size < 3 && (type === UNSIGNED_BYTE || type === BYTE || type === HALF_FLOAT)) {
      seen.corners++
      size = type === HALF_FLOAT ? size * 2 : 4
    }
    return point.call(this, at, size, type, ...more)
  }
  // Both the store and its many-sampled copy have to change, or one cannot be poured into the other.
  const TEXTURE_2D = 3553, RGBA = 6408, RGB10_A2 = 0x8059, RGBA16F = 0x881a, RENDERBUFFER = 0x8d41, SAMPLES = 0x80a9
  const wider = (it, wide, high) => {
    if (!useMend || !wide || wide > it.canvas.width * 0.75 || (globalThis.devicePixelRatio ?? 1) <= 1) return false
    // As smooth as the store that Godot asked for, or not at all. Asked each time, which is seldom: after a lost picture the answer may be another.
    const most = (kind) => Math.max(0, ...(it.getInternalformatParameter(RENDERBUFFER, kind, SAMPLES) ?? []))
    const fine = !!it.getExtension('EXT_color_buffer_float') && most(RGBA16F) >= most(RGB10_A2)
    if (fine) seen.bright++
    return fine
  }

  const texSlot = (target) => {
    switch (target) {
      case 0x0DE1: return 0
      case 0x8513: return 1
      case 0x806F: return 2
      case 0x8C1A: return 3
      default: return -1
    }
  }
  const invalidateTexFbo = (st, target) => {
    if (!st || st.fboTex.size === 0) return
    const norm = target >= 0x8515 && target <= 0x851A ? 0x8513 : target
    const slot = texSlot(norm)
    const u = st.unit - 0x84C0
    if (slot >= 0 && u >= 0 && u < 32) {
      const cur = st.tex[(u << 2) + slot]
      if (cur && st.fboTex.has(cur)) st.fboStatus.clear()
    }
  }

  const picture = gl.texImage2D
  gl.texImage2D = function (...a) {
    if (useCache) invalidateTexFbo(this._ac, a[0])
    if (a.length === 9 && a[0] === TEXTURE_2D && a[2] === RGB10_A2 && !a[8] && wider(this, a[3], a[4])) { a[2] = RGBA16F; a[6] = RGBA; a[7] = HALF_FLOAT }
    return picture.apply(this, a)
  }
  const samples = gl.renderbufferStorageMultisample
  gl.renderbufferStorageMultisample = function (target, many, kind, wide, high) {
    if (useCache) {
      const st = this._ac
      if (st && st.rb && st.fboRb.has(st.rb)) st.fboStatus.clear()
    }
    return samples.call(this, target, many, kind === RGB10_A2 && wider(this, wide, high) ? RGBA16F : kind, wide, high)
  }

  if (!useCache && !useParallel && !useUnitCheck && !(maxTextureUnits > 0)) return

  const watched = new WeakSet()
  const dropState = (ctx) => {
    const st = ctx?._ac
    if (!st) return
    if (st.pollTimer && typeof clearTimeout === 'function') { clearTimeout(st.pollTimer); st.pollTimer = 0 }
    st.pendingShaders.length = 0
    st.pendingPrograms.length = 0
    ctx._ac = null
  }
  seen.reset = dropState

  const newVao = () => ({ enabled: 0, div: new Int32Array(16), ebo: null })
  const initState = (ctx) => {
    if (ctx.isContextLost && ctx.isContextLost()) return null
    if (ctx.canvas?.addEventListener && !watched.has(ctx)) {
      watched.add(ctx)
      ctx.canvas.addEventListener('webglcontextlost', () => dropState(ctx))
      ctx.canvas.addEventListener('webglcontextrestored', () => dropState(ctx))
    }
    const def = newVao()
    let parallelExt = null
    if (useParallel) {
      try { parallelExt = ctx.getExtension?.('KHR_parallel_shader_compile') || null } catch {}
      if (parallelExt) seen.parallel = true
    }
    return ctx._ac = {
      parallelExt,
      pendingShaders: [],
      pendingPrograms: [],
      pollTimer: 0,
      vao: null, vaoObj: def, defVao: def, vaos: new WeakMap(),
      prog: null, unit: 0x84C0,
      tex: new Array(128).fill(null),
      arrayBuf: null, uboBuf: null,
      uboBase: new Array(32).fill(null), uboFull: new Uint8Array(32),
      fboDraw: null, fboRead: null,
      fboStatus: new Map(), fboTex: new Set(), fboRb: new Set(),
      rb: null,
      // Tracked GL enable caps: [BLEND, CULL_FACE, DEPTH_TEST, SCISSOR_TEST, STENCIL_TEST, RASTERIZER_DISCARD, POLYGON_OFFSET_FILL, DITHER]
      // -1 = unknown, 0 = false, 1 = true. SCISSOR_TEST defaults false, DITHER defaults true.
      caps: new Int8Array([-1, -1, -1, 0, -1, -1, -1, 1]),
      depthMask: -1, cullFace: -1, frontFace: -1,
      vp0: 0, vp1: 0, vp2: -1, vp3: -1,
      sc0: 0, sc1: 0, sc2: -1, sc3: -1,
      beq0: -1, beq1: -1,
      bf0: -1, bf1: -1, bf2: -1, bf3: -1,
    }
  }

  const wrap = (name, fn) => {
    const orig = gl[name]
    if (typeof orig === 'function') gl[name] = fn(orig)
  }

  // Honest parallel shader compilation: submit compileShader/linkProgram without blocking,
  // then poll KHR_parallel_shader_compile COMPLETION_STATUS_KHR asynchronously, read the real
  // COMPILE_STATUS/LINK_STATUS, and report any broken shader loudly in console and page.
  if (useParallel) {
    const origCompileShader = gl.compileShader
    const origGetShaderParameter = gl.getShaderParameter
    const origGetShaderInfoLog = gl.getShaderInfoLog
    const origDeleteShader = gl.deleteShader
    const origAttachShader = gl.attachShader
    const origDetachShader = gl.detachShader
    const origLinkProgram = gl.linkProgram
    const origGetProgramParameter = gl.getProgramParameter
    const origGetProgramInfoLog = gl.getProgramInfoLog
    const origDeleteProgram = gl.deleteProgram

    const reportShaderError = (kind, log) => {
      const detail = { kind, log: String(log || `${kind} failed`), time: nowMs() }
      seen.brokenShaders++
      if (seen.shaderErrors.length < 64) seen.shaderErrors.push(detail)
      console.error(`[atumRenderer] WebGL ${kind} failed:\n${detail.log}`)
      try { opts.onShaderError?.(detail) } catch {}
      try {
        if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent('atum-shader-error', { detail }))
        }
      } catch {}
      try {
        if (typeof document !== 'undefined' && document.body && typeof document.createElement === 'function') {
          let box = document.getElementById?.('atum-shader-error')
          if (!box) {
            box = document.createElement('div')
            box.id = 'atum-shader-error'
            box.setAttribute?.('role', 'alert')
            if (box.style) box.style.cssText = 'position:fixed;left:1rem;bottom:1rem;z-index:9999;max-width:min(36rem,92vw);padding:.6rem .9rem;background:#3a1010ee;color:#ffe6e6;border:1px solid #ff6b6b;font:13px/1.4 monospace;white-space:pre-wrap;pointer-events:auto'
            document.body.append(box)
          }
          box.textContent = `Shader error (${seen.brokenShaders}): ${detail.log.slice(0, 240)}`
        }
      } catch {}
    }

    const checkPending = (ctx, force = false) => {
      const st = ctx?._ac
      if (!st || !st.parallelExt) return 0
      if (ctx.isContextLost && ctx.isContextLost()) { dropState(ctx); return 0 }
      const compEnum = st.parallelExt.COMPLETION_STATUS_KHR
      const now = nowMs()
      for (let i = 0; i < st.pendingShaders.length; ) {
        const item = st.pendingShaders[i]
        const s = item.obj
        const done = force || origGetShaderParameter.call(ctx, s, compEnum) || (now - item.at > 60000)
        if (!done) { i++; continue }
        st.pendingShaders.splice(i, 1)
        s._atumPending = false
        const ok = !!origGetShaderParameter.call(ctx, s, 0x8B81)
        s._atumOk = ok
        if (!ok) {
          const log = (origGetShaderInfoLog ? origGetShaderInfoLog.call(ctx, s) : '') || 'Shader compilation failed'
          s._atumLog = log
          reportShaderError('shader', log)
        }
        if (s._atumDel) { s._atumDel = false; origDeleteShader?.call(ctx, s) }
      }
      for (let i = 0; i < st.pendingPrograms.length; ) {
        const item = st.pendingPrograms[i]
        const p = item.obj
        const done = force || origGetProgramParameter.call(ctx, p, compEnum) || (now - item.at > 60000)
        if (!done) { i++; continue }
        st.pendingPrograms.splice(i, 1)
        p._atumPending = false
        const ok = !!origGetProgramParameter.call(ctx, p, 0x8B82)
        p._atumOk = ok
        if (!ok) {
          const parts = []
          const plog = origGetProgramInfoLog ? origGetProgramInfoLog.call(ctx, p) : ''
          if (plog) parts.push(plog)
          for (const s of p._atumShaders || []) if (s._atumLog) parts.push(s._atumLog)
          reportShaderError('program', parts.join('\n') || 'Program link failed')
        }
        if (p._atumDel) { p._atumDel = false; origDeleteProgram?.call(ctx, p) }
      }
      const left = st.pendingShaders.length + st.pendingPrograms.length
      if (left > 0 && !force && !st.pollTimer && typeof setTimeout === 'function') {
        st.pollTimer = setTimeout(() => { st.pollTimer = 0; checkPending(ctx, false) }, 32)
      }
      return left
    }
    const schedulePoll = (ctx, st) => {
      if (!st.pollTimer && typeof setTimeout === 'function') {
        st.pollTimer = setTimeout(() => { st.pollTimer = 0; checkPending(ctx, false) }, 32)
      }
    }
    seen.verify = (ctx, force = false) => checkPending(ctx, force)

    if (typeof origAttachShader === 'function') {
      gl.attachShader = function (prog, shader) {
        if (prog && shader) {
          const list = prog._atumShaders || (prog._atumShaders = [])
          if (!list.includes(shader)) list.push(shader)
        }
        return origAttachShader.call(this, prog, shader)
      }
    }
    if (typeof origDetachShader === 'function') {
      gl.detachShader = function (prog, shader) {
        if (prog?._atumShaders) {
          const idx = prog._atumShaders.indexOf(shader)
          if (idx >= 0) prog._atumShaders.splice(idx, 1)
        }
        return origDetachShader.call(this, prog, shader)
      }
    }
    if (typeof origCompileShader === 'function') {
      gl.compileShader = function (shader) {
        if (this.isContextLost && this.isContextLost()) { dropState(this); return origCompileShader.call(this, shader) }
        const res = origCompileShader.call(this, shader)
        const st = this._ac || initState(this)
        if (st && st.parallelExt && shader && !shader.late) {
          if (!shader._atumPending) st.pendingShaders.push({ obj: shader, at: nowMs() })
          shader._atumPending = true
          shader._atumOk = null
          shader._atumLog = ''
          schedulePoll(this, st)
        }
        return res
      }
    }
    if (typeof origGetShaderParameter === 'function') {
      gl.getShaderParameter = function (shader, pname) {
        if (this.isContextLost && this.isContextLost()) { dropState(this); return origGetShaderParameter.call(this, shader, pname) }
        const st = this._ac || initState(this)
        if (st && st.parallelExt && pname === 0x8B81 && shader) {
          if (shader._atumPending) { seen.shaderSkips++; return true }
          if (shader._atumOk === false) return false
        }
        return origGetShaderParameter.call(this, shader, pname)
      }
    }
    if (typeof origDeleteShader === 'function') {
      gl.deleteShader = function (shader) {
        if (shader && shader._atumPending) { shader._atumDel = true; return }
        return origDeleteShader.call(this, shader)
      }
    }
    if (typeof origLinkProgram === 'function') {
      gl.linkProgram = function (prog) {
        if (this.isContextLost && this.isContextLost()) { dropState(this); return origLinkProgram.call(this, prog) }
        if (prog) { prog._g = (prog._g || 0) + 1; prog._uMap?.clear() }
        const res = origLinkProgram.call(this, prog)
        const st = this._ac || initState(this)
        if (st && st.parallelExt && prog && !prog.ahead) {
          if (!prog._atumPending) st.pendingPrograms.push({ obj: prog, at: nowMs() })
          prog._atumPending = true
          prog._atumOk = null
          schedulePoll(this, st)
        }
        return res
      }
    }
    if (typeof origGetProgramParameter === 'function') {
      gl.getProgramParameter = function (prog, pname) {
        if (this.isContextLost && this.isContextLost()) { dropState(this); return origGetProgramParameter.call(this, prog, pname) }
        const st = this._ac || initState(this)
        if (st && st.parallelExt && pname === 0x8B82 && prog) {
          if (prog._atumPending) { seen.shaderSkips++; return true }
          if (prog._atumOk === false) return false
        }
        return origGetProgramParameter.call(this, prog, pname)
      }
    }
    if (typeof origDeleteProgram === 'function') {
      gl.deleteProgram = function (prog) {
        const st = this._ac
        if (st && prog && st.prog === prog) st.prog = null
        if (prog && prog._atumPending) { prog._atumDel = true; return }
        return origDeleteProgram.call(this, prog)
      }
    }
  }

  // Opt-in WebGL 2 sampler-unit clash and texture-unit ceiling checker.
  // Off unless `window.atumWeb.checkUnits` / `?checkUnits=1` or `maxTextureUnits` is set.
  if (useUnitCheck || maxTextureUnits > 0) {
    const SAMPLERS = {
      0x8B5E: '2D', 0x8B5F: '3D', 0x8B60: 'Cube', 0x8B62: '2DShadow',
      0x8DC1: '2DArray', 0x8DC4: '2DArrayShadow', 0x8DC5: 'CubeShadow',
      0x8DCA: 'Int2D', 0x8DCB: 'Int3D', 0x8DCC: 'IntCube', 0x8DCF: 'Int2DArray',
      0x8DD2: 'UInt2D', 0x8DD3: 'UInt3D', 0x8DD4: 'UIntCube', 0x8DD7: 'UInt2DArray',
    }
    const usedPrograms = new Set()
    let lastCtx = null
    if (maxTextureUnits > 0) {
      const origGetParam = gl.getParameter
      gl.getParameter = function (n) {
        const v = origGetParam.call(this, n)
        if (n === 0x8872) return Math.min(v, maxTextureUnits)
        if (n === 0x8B4D) return Math.min(v, maxTextureUnits * 2)
        return v
      }
    }
    if (useUnitCheck) {
      const origUse = gl.useProgram
      gl.useProgram = function (p) {
        lastCtx = this
        if (p) usedPrograms.add(p)
        return origUse.call(this, p)
      }
    }
    const inspectUnits = (ctx = lastCtx) => {
      if (!ctx) return { ok: true, programs: 0, fragment: 0, highest: -1, limit: 0, clashes: [], overLimit: [], error: 0 }
      const limit = ctx.getParameter(0x8872)
      const found = { ok: true, programs: 0, fragment: 0, highest: -1, limit, clashes: [], overLimit: [], error: ctx.getError ? ctx.getError() : 0 }
      for (const p of usedPrograms) {
        if ((ctx.isProgram && !ctx.isProgram(p)) || !ctx.getProgramParameter(p, ctx.LINK_STATUS)) continue
        found.programs++
        const at = new Map(), names = []
        const attached = ctx.getAttachedShaders ? (ctx.getAttachedShaders(p) || []) : []
        const fragShader = attached.find((s) => ctx.getShaderParameter(s, ctx.SHADER_TYPE) === ctx.FRAGMENT_SHADER)
        const fragment = fragShader && ctx.getShaderSource ? (ctx.getShaderSource(fragShader) || '') : ''
        const active = ctx.getProgramParameter(p, ctx.ACTIVE_UNIFORMS) || 0
        for (let i = 0; i < active; i++) {
          const u = ctx.getActiveUniform(p, i)
          if (!u || !SAMPLERS[u.type]) continue
          const baseName = u.name.replace(/\[0\]$/, '')
          if (fragment && !fragment.includes(baseName)) continue
          const loc = ctx.getUniformLocation(p, u.name)
          const unitVal = ctx.getUniform(p, loc)
          const unit = Array.isArray(unitVal) || ArrayBuffer.isView(unitVal) ? Number(unitVal[0]) : Number(unitVal)
          const count = Math.max(1, Number(u.size) || 1)
          names.push(`${u.name}:${unit}`)
          found.highest = Math.max(found.highest, unit + count - 1)
          for (let k = 0; k < count; k++) {
            const slot = unit + k
            if (limit > 0 && slot >= limit) found.overLimit.push(`${u.name} on unit ${slot} >= limit ${limit}`)
            const prev = at.get(slot)
            if (prev && prev.type !== u.type) {
              const msg = `${prev.name} (${SAMPLERS[prev.type]}) and ${u.name} (${SAMPLERS[u.type]}) share WebGL2 texture unit ${slot}`
              found.clashes.push(msg)
            } else {
              at.set(slot, { type: u.type, name: u.name })
            }
          }
        }
        if (names.length > found.fragment) Object.assign(found, { fragment: names.length, program: names.join(' ') })
      }
      found.ok = found.clashes.length === 0 && found.overLimit.length === 0 && found.error === 0
      seen.unitClashes = found.clashes.slice()
      if (!found.ok) {
        const allIssues = [...found.clashes, ...found.overLimit]
        if (typeof console !== 'undefined' && console.error) console.error('[atumRenderer] WebGL2 texture unit clash:', allIssues.join('; '))
        if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent('atum-unit-clash', { detail: found }))
        }
      }
      return found
    }
    seen.checkUnits = inspectUnits
  }

  if (!useCache) return

  const capSlot = (cap) => {
    switch (cap) {
      case 0x0BE2: return 0
      case 0x0B44: return 1
      case 0x0B71: return 2
      case 0x0C11: return 3
      case 0x0B90: return 4
      case 0x8C89: return 5
      case 0x8037: return 6
      case 0x0BD0: return 7
      default: return -1
    }
  }

  wrap('bindVertexArray', (orig) => function (vao) {
    const st = this._ac || initState(this)
    if (!st) return orig.call(this, vao)
    const v = vao || null
    if (v === st.vao) { seen.skipped++; return }
    st.vao = v
    if (!v) st.vaoObj = st.defVao
    else {
      let o = st.vaos.get(v)
      if (!o) st.vaos.set(v, o = newVao())
      st.vaoObj = o
    }
    return orig.call(this, vao)
  })
  wrap('deleteVertexArray', (orig) => function (vao) {
    const st = this._ac || initState(this)
    if (st && vao) {
      st.vaos.delete(vao)
      if (st.vao === vao) { st.vao = null; st.vaoObj = st.defVao }
    }
    return orig.call(this, vao)
  })
  wrap('enableVertexAttribArray', (orig) => function (i) {
    const st = this._ac || initState(this)
    if (st && i >= 0 && i < 31) {
      const bit = 1 << i
      if (st.vaoObj.enabled & bit) { seen.skipped++; return }
      st.vaoObj.enabled |= bit
    }
    return orig.call(this, i)
  })
  wrap('disableVertexAttribArray', (orig) => function (i) {
    const st = this._ac || initState(this)
    if (st && i >= 0 && i < 31) {
      const bit = 1 << i
      if (!(st.vaoObj.enabled & bit)) { seen.skipped++; return }
      st.vaoObj.enabled &= ~bit
    }
    return orig.call(this, i)
  })
  wrap('vertexAttribDivisor', (orig) => function (i, d) {
    const st = this._ac || initState(this)
    if (st && i >= 0 && i < 16) {
      if (st.vaoObj.div[i] === d) { seen.skipped++; return }
      st.vaoObj.div[i] = d
    }
    return orig.call(this, i, d)
  })

  wrap('activeTexture', (orig) => function (unit) {
    const st = this._ac || initState(this)
    if (!st) return orig.call(this, unit)
    if (unit === st.unit) { seen.skipped++; return }
    st.unit = unit
    return orig.call(this, unit)
  })
  wrap('bindTexture', (orig) => function (target, tex) {
    const st = this._ac || initState(this)
    if (!st) return orig.call(this, target, tex)
    const slot = texSlot(target)
    const u = st.unit - 0x84C0
    if (slot >= 0 && u >= 0 && u < 32) {
      const k = (u << 2) + slot
      const t = tex || null
      if (st.tex[k] === t) { seen.skipped++; return }
      st.tex[k] = t
    }
    return orig.call(this, target, tex)
  })
  wrap('deleteTexture', (orig) => function (tex) {
    const st = this._ac || initState(this)
    if (st && tex) {
      const arr = st.tex
      for (let i = 0; i < 128; i++) if (arr[i] === tex) arr[i] = null
      if (st.fboTex.delete(tex)) st.fboStatus.clear()
    }
    return orig.call(this, tex)
  })

  wrap('bindBuffer', (orig) => function (target, buf) {
    const st = this._ac || initState(this)
    if (!st) return orig.call(this, target, buf)
    const b = buf || null
    if (target === 0x8893) {
      if (st.vaoObj.ebo === b) { seen.skipped++; return }
      st.vaoObj.ebo = b
    } else if (target === 0x8892) {
      if (st.arrayBuf === b) { seen.skipped++; return }
      st.arrayBuf = b
    } else if (target === 0x8A11) {
      if (st.uboBuf === b) { seen.skipped++; return }
      st.uboBuf = b
    }
    return orig.call(this, target, buf)
  })
  wrap('bindBufferBase', (orig) => function (target, index, buf) {
    const st = this._ac || initState(this)
    if (!st) return orig.call(this, target, index, buf)
    const b = buf || null
    if (target === 0x8A11 && index >= 0 && index < 32) {
      if (st.uboBase[index] === b && st.uboFull[index] === 1 && st.uboBuf === b) {
        seen.skipped++
        return
      }
      st.uboBase[index] = b
      st.uboFull[index] = 1
      st.uboBuf = b
    } else if (target === 0x8892) {
      st.arrayBuf = b
    } else if (target === 0x8A11) {
      st.uboBuf = b
    }
    return orig.call(this, target, index, buf)
  })
  wrap('bindBufferRange', (orig) => function (target, index, buf, off, sz) {
    const st = this._ac || initState(this)
    if (st && target === 0x8A11) {
      const b = buf || null
      st.uboBuf = b
      if (index >= 0 && index < 32) {
        st.uboBase[index] = b
        st.uboFull[index] = 0
      }
    }
    return orig.call(this, target, index, buf, off, sz)
  })
  wrap('deleteBuffer', (orig) => function (buf) {
    const st = this._ac || initState(this)
    if (st && buf) {
      if (st.arrayBuf === buf) st.arrayBuf = null
      if (st.uboBuf === buf) st.uboBuf = null
      if (st.vaoObj.ebo === buf) st.vaoObj.ebo = null
      for (let i = 0; i < 32; i++) if (st.uboBase[i] === buf) { st.uboBase[i] = null; st.uboFull[i] = 0 }
    }
    return orig.call(this, buf)
  })

  wrap('useProgram', (orig) => function (prog) {
    const st = this._ac || initState(this)
    if (!st) return orig.call(this, prog)
    const p = prog || null
    if (p === st.prog) { seen.skipped++; return }
    st.prog = p
    return orig.call(this, prog)
  })
  if (!useParallel) {
    wrap('linkProgram', (orig) => function (prog) {
      if (prog) { prog._g = (prog._g || 0) + 1; prog._uMap?.clear() }
      return orig.call(this, prog)
    })
    wrap('deleteProgram', (orig) => function (prog) {
      const st = this._ac || initState(this)
      if (st && prog && st.prog === prog) st.prog = null
      return orig.call(this, prog)
    })
  }
  wrap('getUniformLocation', (orig) => function (prog, name) {
    const loc = orig.call(this, prog, name)
    if (loc && prog) {
      let map = prog._uMap
      if (!map) prog._uMap = map = new Map()
      let cell = map.get(name)
      if (!cell) map.set(name, cell = { p: prog, g: prog._g || 0, k: 0, v: 0 })
      loc._ac = cell
    }
    return loc
  })
  wrap('uniform1ui', (orig) => function (loc, v) {
    const st = this._ac || initState(this)
    const c = loc?._ac
    if (st && c && c.p === st.prog && st.prog && c.g === (st.prog._g || 0)) {
      const n = v >>> 0
      if (c.k === 1 && c.v === n) { seen.skipped++; return }
      c.k = 1; c.v = n
    }
    return orig.call(this, loc, v)
  })
  wrap('uniform1i', (orig) => function (loc, v) {
    const st = this._ac || initState(this)
    const c = loc?._ac
    if (st && c && c.p === st.prog && st.prog && c.g === (st.prog._g || 0)) {
      const n = v | 0
      if (c.k === 2 && c.v === n) { seen.skipped++; return }
      c.k = 2; c.v = n
    }
    return orig.call(this, loc, v)
  })
  wrap('uniform1f', (orig) => function (loc, v) {
    const st = this._ac || initState(this)
    const c = loc?._ac
    if (st && c && c.p === st.prog && st.prog && c.g === (st.prog._g || 0)) {
      const n = +v
      if (c.k === 3 && Object.is(c.v, n)) { seen.skipped++; return }
      c.k = 3; c.v = n
    }
    return orig.call(this, loc, v)
  })
  wrap('uniform1uiv', (orig) => function (loc, data, srcOff, srcLen) {
    if (loc?._ac) loc._ac.k = 0
    return arguments.length === 2 ? orig.call(this, loc, data) : orig.call(this, loc, data, srcOff, srcLen)
  })
  wrap('uniform1iv', (orig) => function (loc, data, srcOff, srcLen) {
    if (loc?._ac) loc._ac.k = 0
    return arguments.length === 2 ? orig.call(this, loc, data) : orig.call(this, loc, data, srcOff, srcLen)
  })
  wrap('uniform1fv', (orig) => function (loc, data, srcOff, srcLen) {
    if (loc?._ac) loc._ac.k = 0
    return arguments.length === 2 ? orig.call(this, loc, data) : orig.call(this, loc, data, srcOff, srcLen)
  })

  wrap('bindFramebuffer', (orig) => function (target, fbo) {
    const st = this._ac || initState(this)
    if (!st) return orig.call(this, target, fbo)
    const f = fbo || null
    if (target === 0x8D40) {
      if (st.fboDraw === f && st.fboRead === f) { seen.skipped++; return }
      st.fboDraw = f; st.fboRead = f
    } else if (target === 0x8CA9) {
      if (st.fboDraw === f) { seen.skipped++; return }
      st.fboDraw = f
    } else if (target === 0x8CA8) {
      if (st.fboRead === f) { seen.skipped++; return }
      st.fboRead = f
    }
    return orig.call(this, target, fbo)
  })
  wrap('deleteFramebuffer', (orig) => function (fbo) {
    const st = this._ac || initState(this)
    if (st && fbo) {
      if (st.fboDraw === fbo) st.fboDraw = null
      if (st.fboRead === fbo) st.fboRead = null
      st.fboStatus.delete(fbo)
    }
    return orig.call(this, fbo)
  })
  wrap('bindRenderbuffer', (orig) => function (target, rb) {
    if (target === 0x8D41) {
      const st = this._ac || initState(this)
      if (st) st.rb = rb || null
    }
    return orig.call(this, target, rb)
  })
  wrap('deleteRenderbuffer', (orig) => function (rb) {
    const st = this._ac || initState(this)
    if (st && rb) {
      if (st.rb === rb) st.rb = null
      if (st.fboRb.delete(rb)) st.fboStatus.clear()
    }
    return orig.call(this, rb)
  })
  wrap('framebufferTexture2D', (orig) => function (target, att, texTarget, tex, level) {
    const st = this._ac || initState(this)
    if (st) {
      if (tex) st.fboTex.add(tex)
      st.fboStatus.clear()
    }
    return orig.call(this, target, att, texTarget, tex, level)
  })
  wrap('framebufferTextureLayer', (orig) => function (target, att, tex, level, layer) {
    const st = this._ac || initState(this)
    if (st) {
      if (tex) st.fboTex.add(tex)
      st.fboStatus.clear()
    }
    return orig.call(this, target, att, tex, level, layer)
  })
  wrap('framebufferRenderbuffer', (orig) => function (target, att, rbTarget, rb) {
    const st = this._ac || initState(this)
    if (st) {
      if (rb) st.fboRb.add(rb)
      st.fboStatus.clear()
    }
    return orig.call(this, target, att, rbTarget, rb)
  })
  wrap('drawBuffers', (orig) => function (bufs) {
    if (this._ac) this._ac.fboStatus.clear()
    return orig.call(this, bufs)
  })
  wrap('texStorage2D', (orig) => function (target, levels, fmt, w, h) {
    invalidateTexFbo(this._ac, target)
    return orig.call(this, target, levels, fmt, w, h)
  })
  wrap('texStorage3D', (orig) => function (target, levels, fmt, w, h, d) {
    invalidateTexFbo(this._ac, target)
    return orig.call(this, target, levels, fmt, w, h, d)
  })
  wrap('texImage3D', (orig) => function (...a) {
    invalidateTexFbo(this._ac, a[0])
    return orig.apply(this, a)
  })
  wrap('renderbufferStorage', (orig) => function (target, fmt, w, h) {
    const st = this._ac
    if (st && st.rb && st.fboRb.has(st.rb)) st.fboStatus.clear()
    return orig.call(this, target, fmt, w, h)
  })
  wrap('checkFramebufferStatus', (orig) => function (target) {
    if (this.isContextLost && this.isContextLost()) { dropState(this); return orig.call(this, target) }
    const st = this._ac || initState(this)
    if (!st) return orig.call(this, target)
    const fbo = target === 0x8CA8 ? st.fboRead : st.fboDraw
    if (!fbo) { seen.skipped++; return 0x8CD5 }
    if (st.fboStatus.get(fbo) === 0x8CD5) { seen.skipped++; return 0x8CD5 }
    const res = orig.call(this, target)
    if (res === 0x8CD5) st.fboStatus.set(fbo, 0x8CD5)
    return res
  })

  wrap('enable', (orig) => function (cap) {
    const s = capSlot(cap)
    if (s >= 0) {
      const st = this._ac || initState(this)
      if (st) {
        if (st.caps[s] === 1) { seen.skipped++; return }
        st.caps[s] = 1
      }
    }
    return orig.call(this, cap)
  })
  wrap('disable', (orig) => function (cap) {
    const s = capSlot(cap)
    if (s >= 0) {
      const st = this._ac || initState(this)
      if (st) {
        if (st.caps[s] === 0) { seen.skipped++; return }
        st.caps[s] = 0
      }
    }
    return orig.call(this, cap)
  })
  wrap('depthMask', (orig) => function (flag) {
    const st = this._ac || initState(this)
    if (st) {
      const b = flag ? 1 : 0
      if (st.depthMask === b) { seen.skipped++; return }
      st.depthMask = b
    }
    return orig.call(this, flag)
  })
  wrap('cullFace', (orig) => function (mode) {
    const st = this._ac || initState(this)
    if (st) {
      if (st.cullFace === mode) { seen.skipped++; return }
      st.cullFace = mode
    }
    return orig.call(this, mode)
  })
  wrap('frontFace', (orig) => function (mode) {
    const st = this._ac || initState(this)
    if (st) {
      if (st.frontFace === mode) { seen.skipped++; return }
      st.frontFace = mode
    }
    return orig.call(this, mode)
  })
  wrap('viewport', (orig) => function (x, y, w, h) {
    const st = this._ac || initState(this)
    if (st) {
      if (st.vp0 === x && st.vp1 === y && st.vp2 === w && st.vp3 === h) { seen.skipped++; return }
      st.vp0 = x; st.vp1 = y; st.vp2 = w; st.vp3 = h
    }
    return orig.call(this, x, y, w, h)
  })
  wrap('scissor', (orig) => function (x, y, w, h) {
    const st = this._ac || initState(this)
    if (st) {
      if (st.sc0 === x && st.sc1 === y && st.sc2 === w && st.sc3 === h) { seen.skipped++; return }
      st.sc0 = x; st.sc1 = y; st.sc2 = w; st.sc3 = h
    }
    return orig.call(this, x, y, w, h)
  })
  wrap('blendEquation', (orig) => function (m) {
    const st = this._ac || initState(this)
    if (st) {
      if (st.beq0 === m && st.beq1 === m) { seen.skipped++; return }
      st.beq0 = m; st.beq1 = m
    }
    return orig.call(this, m)
  })
  wrap('blendEquationSeparate', (orig) => function (rgb, a) {
    const st = this._ac || initState(this)
    if (st) {
      if (st.beq0 === rgb && st.beq1 === a) { seen.skipped++; return }
      st.beq0 = rgb; st.beq1 = a
    }
    return orig.call(this, rgb, a)
  })
  wrap('blendFunc', (orig) => function (s, d) {
    const st = this._ac || initState(this)
    if (st) {
      if (st.bf0 === s && st.bf1 === d && st.bf2 === s && st.bf3 === d) { seen.skipped++; return }
      st.bf0 = s; st.bf1 = d; st.bf2 = s; st.bf3 = d
    }
    return orig.call(this, s, d)
  })
  wrap('blendFuncSeparate', (orig) => function (sr, dr, sa, da) {
    const st = this._ac || initState(this)
    if (st) {
      if (st.bf0 === sr && st.bf1 === dr && st.bf2 === sa && st.bf3 === da) { seen.skipped++; return }
      st.bf0 = sr; st.bf1 = dr; st.bf2 = sa; st.bf3 = da
    }
    return orig.call(this, sr, dr, sa, da)
  })
  wrap('getParameter', (orig) => function (pname) {
    if (this.isContextLost && this.isContextLost()) { dropState(this); return orig.call(this, pname) }
    const st = this._ac || initState(this)
    if (!st) return orig.call(this, pname)
    if (pname === 0x0C11) { seen.skipped++; return st.caps[3] === 1 }
    if (pname === 0x8CA6) { seen.skipped++; return st.fboDraw }
    if (pname === 0x8CAA) { seen.skipped++; return st.fboRead }
    if (pname === 0x8B8D) { seen.skipped++; return st.prog }
    if (pname === 0x8894) { seen.skipped++; return st.arrayBuf }
    if (pname === 0x84E0) { seen.skipped++; return st.unit }
    if (pname === 0x8CA7) { seen.skipped++; return st.rb }
    if (pname === 0x8069) {
      const u = st.unit - 0x84C0
      if (u >= 0 && u < 32) { seen.skipped++; return st.tex[u << 2] }
    }
    return orig.call(this, pname)
  })
})()
