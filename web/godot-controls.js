// The Godot player owns movement, collision, lighting and camera orientation.
// Browser HUD around it: markup in godot-hud.html, styles in godot-hud.css, notes in docs/HUD.md.
// Godot -> JS: attachTour(command, specJson), showAction(text), placePlayer(x, z, yaw), syncTour(period, lit, closed, viewIndex),
//   planState(mode), planRoom(roomId, x, y), attachFeel(capsJson), measureState(json), showNotice(text), soundTick/soundEvent/soundLoop, tourClips(kind, manifestJson, base64).
// JS -> Godot: command('use'|'map'(on, in3d)|'jump'|'move'|'look'|'period'|'curtains'|'lights'|'pause'|'tap'|'measure'|'tool'|'env'|'clips', ...).
// Framed host <-> tour protocol: mirasa.tour/1 (contracts/mirasa.tour-bridge-1.md).
(() => {
  const PROTOCOL = 'mirasa.tour/1'
  const MAX_MESSAGE_BYTES = 16 * 1024
  const STATE_THROTTLE_MS = 250
  const HELLO_INTERVAL_MS = 250
  const HELLO_MAX_ATTEMPTS = 32
  const SEEN_CMD_LIMIT = 64

  const NONCE_RE = /^[A-Za-z0-9_-]{22,128}$/
  const CMD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
  const VIEW_ID_RE = /^[a-z0-9_]{1,64}$/
  const PHOTO_ID_RE = /^[0-9a-f]{64}$/
  const PHOTO_SRC_RE = /(?:^|\/)photos\/([0-9a-f]{64})\.jpg$/i

  // Locked bilingual HUD strings from contracts/copy.json.
  const FRAMED_COPY = {
    vi: { mira: 'Hỏi Mira', cta: 'Tour 3D đầu tiên miễn phí — đăng căn của bạn' },
    en: { mira: 'Ask Mira', cta: '1st 3D tour free — list your property' },
  }

  const VI = {
    'Mirasa · Live tour':'Mirasa · Tour 3D', 'Tour tools':'Công cụ tham quan',
    Map:'Bản đồ', Photos:'Ảnh thật', Guide:'Hướng dẫn', 'Ask Mira':'Hỏi Mira',
    'Floor plan':'Mặt bằng', 'Floor plan view':'Kiểu xem mặt bằng', '3D':'3D', '2D':'2D',
    'Drag to turn · Scroll to zoom · Click a room to step inside':'Kéo để xoay · Cuộn để phóng to hoặc thu nhỏ · Nhấp vào phòng để bước vào',
    'Drag to turn · Pinch to zoom · Tap a room to step inside':'Kéo để xoay · Chụm hai ngón để phóng to hoặc thu nhỏ · Chạm vào phòng để bước vào',
    'Apartment floor plan':'Mặt bằng căn hộ',
    Walk:'Di chuyển', Look:'Xoay góc nhìn', Press:'Nhấn', 'for controls':'để xem hướng dẫn',
    Controls:'Điều khiển', 'Apartment controls':'Điều khiển căn hộ', Rooms:'Phòng',
    'Jump to room':'Đến phòng', Lights:'Đèn', Curtains:'Rèm', Time:'Ánh sáng',
    On:'Bật', Off:'Tắt', Open:'Mở', Closed:'Đóng', Morning:'Sáng', Noon:'Trưa', Sunset:'Chiều', Night:'Đêm',
    'Controls Guide':'Hướng dẫn điều khiển', 'Close controls guide':'Đóng hướng dẫn',
    Keyboard:'Bàn phím', 'Arrows / mouse drag':'Phím mũi tên / kéo chuột', 'Look around':'Xoay góc nhìn',
    'Interact, stand, or place':'Tương tác, đứng dậy hoặc đặt đồ', 'Toggle lights':'Bật hoặc tắt đèn',
    'Open / close curtains':'Mở hoặc đóng rèm', 'Cycle time of day':'Đổi thời điểm trong ngày',
    'Floor plan map':'Xem mặt bằng', 'Toggle controls guide':'Mở hoặc đóng hướng dẫn',
    Touch:'Cảm ứng', 'Left stick':'Cần trái', 'Right stick / swipe':'Cần phải / vuốt',
    'Tap object':'Chạm vào đồ vật', Interact:'Tương tác', 'Action button':'Nút thao tác',
    'Press P or Esc to close':'Nhấn P hoặc Esc để đóng',
    'Original photos':'Ảnh chụp thật', 'Close photos':'Đóng', 'Previous photo':'Ảnh trước',
    'Next photo':'Ảnh tiếp theo', 'Close photo':'Đóng', 'Stand here in 3D':'Đứng tại đây trong 3D',
    'Stand up':'Đứng dậy', 'Place here':'Đặt tại đây', 'Put back':'Đặt lại chỗ cũ',
    'Close door':'Đóng cửa', 'Open door':'Mở cửa', 'Close window':'Đóng cửa sổ', 'Open window':'Mở cửa sổ',
    'Open balcony':'Mở cửa ban công', 'Close balcony':'Đóng cửa ban công',
    'Open curtains':'Mở rèm', 'Draw curtains':'Đóng rèm', 'Start tap':'Mở vòi nước', 'Stop tap':'Khóa vòi nước',
    'Start shower':'Mở vòi sen', 'Stop shower':'Tắt vòi sen', 'TV off':'Tắt TV', 'TV on':'Bật TV',
    'Sit down':'Ngồi xuống', 'Lie down':'Nằm xuống', 'Pick up':'Nhấc lên',
    'WASD to walk · Drag or arrows to look · F to interact':'WASD để di chuyển · Kéo chuột hoặc dùng phím mũi tên để nhìn quanh · F để tương tác',
    'Press P for controls':'Nhấn P để xem hướng dẫn',
    'Left stick to walk · Right stick or swipe to look · Tap to interact':'Cần trái để di chuyển · Cần phải hoặc vuốt để nhìn quanh · Chạm để tương tác',
    'Tap ? for controls':'Chạm ? để xem hướng dẫn',
    'Tap the button or the object to interact':'Chạm vào nút hoặc đồ vật để tương tác',
    Sound:'Âm thanh', Measure:'Đo đạc', 'Stop measuring':'Ngừng đo', Tape:'Thước dây', 'Furniture fit':'Ướm nội thất',
    'Furniture size':'Kích thước nội thất', 'Snap to edges':'Bắt cạnh', Clear:'Xóa', Rotate:'Xoay', 'Hide options':'Thu gọn bảng', 'Show options':'Mở bảng tuỳ chọn', 'Hide furniture':'Ẩn nội thất',
    'Show furniture':'Hiện nội thất', 'Verified floor plan':'Mặt bằng đã đối chiếu', 'Estimated · reference only':'Ước tính · chỉ để tham khảo',
    'Furniture: estimated':'Nội thất: ước tính', Fits:'Vừa', Tight:'Chật', 'Doesn’t fit':'Không vừa',
    'Pick two points':'Chọn hai điểm', 'Pick the second point':'Chọn điểm thứ hai', 'Pick a spot on the floor':'Chọn vị trí trên sàn',
    'Not enough floor here':'Không đủ mặt sàn', 'Too little height':'Không đủ chiều cao', 'Furniture is in the way':'Vướng đồ nội thất',
    'A wall is in the way':'Vướng tường', 'Blocks a door':'Vướng cửa khi mở', 'Less than 60 cm to get past':'Lối đi dưới 60 cm',
    '60 cm to get past':'Có lối đi 60 cm',
    'Open door first':'Mở cửa trước', 'Stand up to measure':'Đứng dậy để đo', 'Put the item down to measure':'Đặt đồ xuống để đo',
    'Tap a clear spot on the floor':'Chọn một chỗ trống trên sàn', 'Point at a surface':'Chọn một bề mặt',
    'Glass cannot be measured':'Không đo được trên kính', 'Curtains cannot be measured':'Không đo được trên rèm',
    'Click floor':'Nhấp vào sàn', 'Tap floor':'Chạm vào sàn', 'Walk there':'Đi tới đó', 'Walk faster':'Đi nhanh hơn',
    'Measure or try furniture':'Đo hoặc ướm nội thất', 'Sound on or off':'Bật hoặc tắt âm thanh',
    'Illustrative view':'Khung cảnh minh hoạ',
    'Click the floor to walk there · Drag to look · F to interact':'Nhấp vào sàn để đi tới · Kéo chuột để nhìn quanh · F để tương tác',
    'Tap the floor to walk there · Swipe to look · Tap things to use them':'Chạm vào sàn để đi tới · Vuốt để nhìn quanh · Chạm vào đồ vật để dùng',
    'Master bed':'Giường phòng chính', 'Bedroom 2 bed':'Giường phòng ngủ 2', 'Balcony view':'Góc nhìn từ ban công',
    '1st 3D tour free — list your property':FRAMED_COPY.vi.cta,
  }
  const roomsVi = {
    living:'Phòng khách', living_dining:'Phòng khách', balcony:'Ban công', kitchen:'Bếp',
    loggia:'Lô gia', entry:'Lối vào', common_wc:'WC chung', common:'WC chung',
    master_bedroom:'Phòng ngủ chính', master:'Phòng ngủ chính', master_ensuite:'WC phòng chính',
    ensuite:'WC phòng chính', bedroom_2:'Phòng ngủ 2', bedroom:'Phòng ngủ 2',
    master_alcove:'Góc phòng ngủ chính', galley:'Bếp nhìn ra lối vào', wardrobe:'Tủ áo phòng ngủ 2',
    console:'Bàn ở lối vào', shower:'Vòi sen', tea:'Bàn trà', alcove_shelf:'Kệ góc', skyline:'Toàn cảnh thành phố',
  }
  const loaderCopy = {
    vi:{opening:'Đang mở không gian 3D…', verified:'Dựng 3D theo mặt bằng đã đối chiếu', estimated:'Dựng 3D theo mặt bằng ước tính', caption:'Ảnh thật căn hộ'},
    en:{opening:'Opening 3D walkthrough…', verified:'3D walkthrough built from verified floor plan', estimated:'3D walkthrough built from an estimated floor plan', caption:'Actual apartment photo'},
  }

  const byId = id => document.getElementById(id)
  const setText = (n, t) => { if (n && n.textContent !== t) n.textContent = t }
  const setAttr = (n, k, v) => { const s = String(v); if (n && n.getAttribute(k) !== s) n.setAttribute(k, s) }
  const setHidden = (n, v) => { const b = Boolean(v); if (n && n.hidden !== b) n.hidden = b }

  const lang = new URLSearchParams(location.search).get('lang')
  let locale = lang === 'vi' || lang === 'en' ? lang : /^vi/i.test(document.documentElement.lang) ? 'vi' : 'en'
  const tr = text => locale === 'vi' && Object.hasOwn(VI, text) ? VI[text] : text

  // Keep original English text/attributes so late handshakes switch cleanly without replacing nodes.
  const textBindings = [], attrBindings = []
  const tourRoot = byId('tour')
  const walker = document.createTreeWalker(tourRoot, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const node = walker.currentNode, original = node.data
    if (Object.hasOwn(VI, original)) textBindings.push([node, original])
  }
  for (const node of tourRoot.querySelectorAll('[aria-label],[alt],[title]')) {
    for (const attr of ['aria-label', 'alt', 'title']) {
      const original = node.getAttribute(attr)
      if (original) attrBindings.push([node, attr, original])
    }
  }
  const copyNodes = [...document.querySelectorAll('#status [data-copy]')]
  function setLocale(next) {
    document.documentElement.lang = locale = next
    for (const [node, orig] of textBindings) { const v = tr(orig); if (node.data !== v) node.data = v }
    for (const [node, attr, orig] of attrBindings) setAttr(node, attr, tr(orig))
    for (const node of copyNodes) setText(node, loaderCopy[locale][node.dataset.copy])
  }
  setLocale(locale)

  const curtain = byId('enfilade')?.closest('#status')
  if (curtain) {
    const photo = byId('tour-backdrop'), caption = byId('tour-caption')
    const reveal = () => {
      if (!photo.naturalWidth) return
      photo.classList.add('loaded')
      setHidden(caption, false)
    }
    if (photo?.complete) reveal()
    else photo?.addEventListener('load', reveal, { once: true })
    const progress = byId('status-progress'), pct = byId('percent'), fill = byId('tour-fill')
    let lastPct = ''
    new MutationObserver(() => {
      const ratio = progress.position
      const next = ratio < 0 ? '' : Math.floor(ratio * 100) + '%'
      if (next !== lastPct) setText(pct, lastPct = next)
      if (ratio < 0) fill.removeAttribute('style')
      else fill.style.transform = 'scaleX(' + ratio + ')'
    }).observe(progress, { attributes: true, attributeFilter: ['value', 'max'] })
  }

  const encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null
  const isFramed = (() => { try { return window.parent !== window } catch { return true } })()
  const isPlainObject = v => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false
    const p = Object.getPrototypeOf(v)
    return p === Object.prototype || p === null
  }
  const hasOnlyKeys = (obj, allowed) => Object.keys(obj).every(k => allowed.includes(k))
  const messageBytes = data => {
    try { const s = JSON.stringify(data); return typeof s === 'string' ? (encoder ? encoder.encode(s).length : s.length) : Infinity }
    catch { return Infinity }
  }
  const isValidOrigin = origin => {
    if (typeof origin !== 'string' || !origin || origin === '*' || origin === 'null') return false
    try { const u = new URL(origin); return (u.protocol === 'http:' || u.protocol === 'https:') && u.origin === origin }
    catch { return false }
  }
  const photoIdOf = photo => {
    if (!photo) return null
    if (typeof photo.id === 'string' && PHOTO_ID_RE.test(photo.id)) return photo.id
    const m = typeof photo.src === 'string' && photo.src.match(PHOTO_SRC_RE)
    return m ? m[1].toLowerCase() : null
  }

  // ---------- Framed mirasa.tour/1 bridge (inactive in standalone mode) ----------
  const bridge = (() => {
    if (!isFramed) {
      const noop = () => {}
      return { active: false, onAttach: noop, emitState: noop, emitUi: noop, emitRoom: noop, emitAction: noop, emitError: noop, bindCanvas: noop }
    }

    let allowedOrigins = [], parentOrigin = null, sessionNonce = null, hostConfig = null
    let helloTimer = 0, helloAttempts = 0, readySent = false, hudApi = null
    let lastStateAt = 0, lastStateSig = '', stateTimer = 0
    let pendingFatalError = null, sentFatalError = false, boundCanvas = null
    const seenAcks = new Map()
    const BASE_KEYS = ['p', 't', 'n', 'id']

    const postTo = (origin, payload) => { if (isValidOrigin(origin)) try { window.parent.postMessage(payload, origin) } catch {} }
    const post = fields => { if (parentOrigin && sessionNonce) postTo(parentOrigin, { p: PROTOCOL, ...fields, n: sessionNonce }) }
    const sendAck = (id, ok, error) => {
      const msg = error ? { t: 'tour.ack', id, ok, error } : { t: 'tour.ack', id, ok }
      seenAcks.set(id, msg)
      if (seenAcks.size > SEEN_CMD_LIMIT) seenAcks.delete(seenAcks.keys().next().value)
      post(msg)
    }
    const emitError = code => {
      if ((code !== 'webgl_lost' && code !== 'boot_failed') || sentFatalError) return
      if (!parentOrigin || !sessionNonce) { pendingFatalError = code; return }
      sentFatalError = true; pendingFatalError = null
      post({ t: 'tour.error', code })
    }
    const bindCanvas = node => {
      if (!node || node === boundCanvas) return
      boundCanvas = node
      node.addEventListener('webglcontextlost', () => emitError('webgl_lost'))
    }
    function emitState(force) {
      if (!readySent || !hudApi || !parentOrigin || !sessionNonce) return
      const snap = hudApi.getState(), sig = JSON.stringify(snap)
      if (!force && sig === lastStateSig && !stateTimer) return
      const now = performance.now(), elapsed = now - lastStateAt
      if (force || elapsed >= STATE_THROTTLE_MS) {
        if (stateTimer) { clearTimeout(stateTimer); stateTimer = 0 }
        lastStateAt = now; lastStateSig = sig
        post({ t: 'tour.state', ...snap })
      } else if (!stateTimer) {
        stateTimer = setTimeout(() => {
          stateTimer = 0
          if (!readySent || !hudApi || !parentOrigin || !sessionNonce) return
          const latest = hudApi.getState(), latestSig = JSON.stringify(latest)
          if (latestSig !== lastStateSig) {
            lastStateAt = performance.now(); lastStateSig = latestSig
            post({ t: 'tour.state', ...latest })
          }
        }, STATE_THROTTLE_MS - elapsed)
      }
    }
    const emitUi = (event, extra) => {
      if (!readySent || !parentOrigin || !sessionNonce) return
      const msg = { t: 'tour.ui', event }
      if (extra?.photo_id !== undefined) msg.photo_id = extra.photo_id
      if (extra?.modal !== undefined) msg.modal = extra.modal
      post(msg)
    }
    const emitRoom = (viewId, prevId, index) => {
      if (!readySent || !parentOrigin || !sessionNonce || !VIEW_ID_RE.test(viewId)) return
      post({ t: 'tour.room', view_id: viewId, previous_view_id: prevId && VIEW_ID_RE.test(prevId) ? prevId : null, index })
    }
    const emitAction = (text, visible) => {
      if (!readySent || !parentOrigin || !sessionNonce) return
      post({ t: 'tour.action', text: visible && text ? String(text).slice(0, 300) : null, visible: Boolean(visible) })
    }
    function flushReadyIfPossible() {
      if (pendingFatalError && parentOrigin && sessionNonce) emitError(pendingFatalError)
      if (!hostConfig || !hudApi) return
      hudApi.applyHostConfig(hostConfig)
      if (readySent) return
      readySent = true
      const info = hudApi.getReadyInfo()
      post({ t: 'tour.ready', views: info.views, photos: info.photos })
      emitState(true)
    }
    function handleCommand(d) {
      if (!sessionNonce || d.n !== sessionNonce || typeof d.id !== 'string' || !CMD_ID_RE.test(d.id)) return
      if (seenAcks.has(d.id)) { post(seenAcks.get(d.id)); return }
      if (!hudApi) { sendAck(d.id, false, 'not_ready'); return }
      const reject = (err = 'invalid_payload') => { sendAck(d.id, false, err) }
      const finish = res => { sendAck(d.id, res.ok, res.error); if (res.ok) emitState(false) }
      const ok = () => finish({ ok: true })
      const keys = (...extra) => hasOnlyKeys(d, extra.length ? [...BASE_KEYS, ...extra] : BASE_KEYS)

      switch (d.t) {
        case 'cmd.pause':
          if (!keys('reason', 'on') || (d.reason !== 'chat-input' && d.reason !== 'host') || typeof d.on !== 'boolean') return reject()
          hudApi.setHostPause(d.reason, d.on); return ok()
        case 'cmd.jump':
          if (!keys('view_id') || typeof d.view_id !== 'string' || !d.view_id) return reject()
          return finish(hudApi.jumpTo(d.view_id))
        case 'cmd.open_photo':
          if (!keys('photo_id') || typeof d.photo_id !== 'string' || !d.photo_id) return reject()
          return finish(hudApi.openPhoto(d.photo_id))
        case 'cmd.close_overlays':
          if (!keys()) return reject()
          hudApi.closeOverlays(); return ok()
        case 'cmd.set_period':
          if (!keys('period')) return reject()
          if (!Number.isInteger(d.period) || d.period < 0 || d.period > 3) return reject('invalid_period')
          hudApi.setPeriod(d.period); return ok()
        case 'cmd.toggle_lights':
          if (!keys()) return reject()
          hudApi.toggleLights(); return ok()
        case 'cmd.toggle_curtains':
          if (!keys()) return reject()
          return finish(hudApi.toggleCurtains())
        default:
          if (d.t.startsWith('cmd.')) reject('unsupported_command')
      }
    }
    function onMessage(event) {
      if (event.source !== window.parent || !isValidOrigin(event.origin)) return
      if (sessionNonce ? event.origin !== parentOrigin : !allowedOrigins.includes(event.origin)) return
      const d = event.data
      if (!isPlainObject(d) || d.p !== PROTOCOL || typeof d.t !== 'string' || messageBytes(d) > MAX_MESSAGE_BYTES) return
      if (d.t === 'host.ready') {
        if (sessionNonce || !hasOnlyKeys(d, ['p', 't', 'n', 'locale', 'features'])) return
        if (typeof d.n !== 'string' || !NONCE_RE.test(d.n) || (d.locale !== 'vi' && d.locale !== 'en')) return
        if (!isPlainObject(d.features) || !hasOnlyKeys(d.features, ['mira', 'cta'])) return
        if (typeof d.features.mira !== 'boolean' || typeof d.features.cta !== 'boolean') return
        setLocale(d.locale)
        parentOrigin = event.origin; sessionNonce = d.n
        hostConfig = { locale: d.locale, features: { mira: d.features.mira, cta: d.features.cta } }
        if (helloTimer) { clearTimeout(helloTimer); helloTimer = 0 }
        flushReadyIfPossible()
        return
      }
      handleCommand(d)
    }
    function sendHello() {
      if (sessionNonce || !allowedOrigins.length || helloAttempts >= HELLO_MAX_ATTEMPTS) return
      helloAttempts += 1
      const version = (typeof window.Engine === 'function' && typeof window.Engine.version === 'string' && window.Engine.version.slice(0, 32)) || '4.7'
      const msg = { p: PROTOCOL, t: 'tour.hello', v: 1, engine: { name: 'godot', version } }
      for (const origin of allowedOrigins) postTo(origin, msg)
      if (!sessionNonce && helloAttempts < HELLO_MAX_ATTEMPTS) helloTimer = setTimeout(sendHello, HELLO_INTERVAL_MS)
    }

    // Register message listener BEFORE fetching /hosts.json or posting tour.hello (§3.1).
    window.addEventListener('message', onMessage)
    bindCanvas(byId('canvas') || document.querySelector('canvas'))
    if (typeof fetch === 'function' && isValidOrigin(location.origin)) {
      fetch(new URL('/hosts.json', location.origin).href, { credentials: 'omit' })
        .then(r => (r?.ok ? r.json() : null))
        .then(data => {
          if (!isPlainObject(data) || !Array.isArray(data.origins)) return
          const valid = [...new Set(data.origins.filter(isValidOrigin))]
          if (!valid.length) return
          allowedOrigins = valid
          sendHello()
        })
        .catch(() => {})
    }
    return { active: true, onAttach(api) { hudApi = api; flushReadyIfPossible() }, emitState, emitUi, emitRoom, emitAction, emitError, bindCanvas }
  })()

  window.attachTour = (command, raw, supportsLook = false) => {
    let unit
    try { unit = JSON.parse(raw) }
    catch (err) { bridge.emitError('boot_failed'); throw err }

    const els = Object.create(null)
    const el = id => els[id] || (els[id] = document.getElementById(id))
    const tour = el('tour')
    const PERIODS = ['Morning', 'Noon', 'Sunset', 'Night']
    const COPY = {
      kb: { hint: 'WASD to walk · Drag or arrows to look · F to interact', more: 'Press P for controls',
        walk: 'Click the floor to walk there · Drag to look · F to interact',
        plan: 'Drag to turn · Scroll to zoom · Click a room to step inside' },
      touch: { hint: 'Left stick to walk · Right stick or swipe to look · Tap to interact', more: 'Tap ? for controls',
        walk: 'Tap the floor to walk there · Swipe to look · Tap things to use them',
        plan: 'Drag to turn · Pinch to zoom · Tap a room to step inside' },
    }
    const store = {
      get(k) { try { return localStorage.getItem('mirasa.hud.' + k) } catch { return null } },
      set(k, v) { try { localStorage.setItem('mirasa.hud.' + k, v) } catch {} },
    }

    const coarse = matchMedia('(hover:none) and (pointer:coarse)').matches
    const setMode = mode => {
      if (tour.dataset.input === mode) return
      if (mode === 'kb') release()
      tour.dataset.input = mode
      renderHint(); renderPlan()
    }
    tour.dataset.input = coarse ? 'touch' : 'kb'
    addEventListener('pointerdown', e => {
      if (pauseReasons.has('blur') && document.hasFocus()) setPause('blur', false)
      setMode(e.pointerType === 'mouse' ? 'kb' : 'touch')
    }, true)
    const kb = () => tour.dataset.input === 'kb'
    const canvas = () => el('canvas') || document.querySelector('canvas')
    bridge.bindCanvas(canvas())

    // ---------- Pause-reason set (§4.4 / §6) ----------
    const pauseReasons = new Set() // 'modal' | 'chat-input' | 'host' | 'hidden' | 'blur'
    const hostFocusActive = () => pauseReasons.has('chat-input') || pauseReasons.has('host')
    const isPaused = () => pauseReasons.size > 0
    function setPause(reason, on) {
      const was = pauseReasons.size > 0, had = pauseReasons.has(reason)
      if (on) pauseReasons.add(reason); else pauseReasons.delete(reason)
      const now = pauseReasons.size > 0
      if (!was && now) release()
      if (was !== now) command('pause', now)
      sound.sync()
      if (had !== on) bridge.emitState(false)
    }
    const focusGame = () => { if (!hostFocusActive()) canvas()?.focus({ preventScroll: true }) }

    // ---------- Sound ----------
    let feel = null
    const sound = (() => {
      const Context = window.AudioContext || window.webkitAudioContext
      const FADE = 0.2, SHOTS = 8
      let ctx = null, master = null, clips = null, asked = '', muted = store.get('muted') === '1'
      let pendingMix = null
      let lx = NaN, ly = NaN, lz = NaN, lyaw = NaN
      const buffers = new Map(), beds = new Map(), loops = new Map(), shots = new Set()
      // iOS treats Web-Audio-only pages as ambient (muted by silent switch). A looping silent
      // media element promotes playback in cross-origin iframes where audioSession is ignored.
      const carrier = /^Apple/.test(navigator.vendor) && navigator.maxTouchPoints > 1 ? new Audio(silence()) : null
      if (carrier) carrier.loop = true
      function silence() {
        const rate = 8000, bytes = new DataView(new ArrayBuffer(44 + rate * 2))
        const put = (at, t) => { for (let i = 0; i < t.length; i++) bytes.setUint8(at + i, t.charCodeAt(i)) }
        put(0, 'RIFF'); bytes.setUint32(4, 36 + rate * 2, true); put(8, 'WAVEfmt ')
        bytes.setUint32(16, 16, true); bytes.setUint16(20, 1, true); bytes.setUint16(22, 1, true)
        bytes.setUint32(24, rate, true); bytes.setUint32(28, rate * 2, true)
        bytes.setUint16(32, 2, true); bytes.setUint16(34, 16, true)
        put(36, 'data'); bytes.setUint32(40, rate * 2, true)
        return URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }))
      }
      const wanted = () => Boolean(feel?.audio && Context && !muted)
      const on = () => wanted() && Boolean(ctx) && (ctx.state === 'running' || isPaused())
      const audible = () => wanted() && !isPaused() && ctx?.state === 'running'
      const level = (name, trim = 0) => 10 ** (((clips[name]?.gain_db ?? 0) + trim) / 20)

      function show() {
        const btn = el('sound')
        if (!btn) return
        const active = on()
        setAttr(btn, 'aria-pressed', active)
        setAttr(btn._u || (btn._u = btn.querySelector('use')), 'href', active ? '#i-sound' : '#i-mute')
        setVal(btn, active ? 'On' : 'Off')
      }
      function sync() {
        if (ctx) {
          const now = ctx.currentTime
          master.gain.cancelScheduledValues(now)
          if (!wanted() || isPaused()) {
            master.gain.value = 0
            master.gain.setValueAtTime(0, now)
            for (const s of shots) { try { s.stop() } catch {} }
            shots.clear()
            carrier?.pause()
            if (ctx.state === 'running') ctx.suspend().catch(() => {})
          } else if (ctx.state === 'running') {
            master.gain.setValueAtTime(master.gain.value, now)
            master.gain.linearRampToValueAtTime(1, now + FADE)
            if (carrier?.paused) carrier.play().catch(() => {})
            load()
            if (pendingMix && clips) window.soundTick(...pendingMix)
          } else {
            ctx.resume().catch(() => {})
          }
        }
        show()
      }
      function unlock(e) {
        if ((e && !e.isTrusted) || !wanted() || isPaused()) return
        if (carrier?.paused) carrier.play().catch(() => {})
        if (ctx?.state === 'running') return
        try {
          if (!ctx) {
            ctx = new Context({ latencyHint: 'interactive' })
            master = ctx.createGain()
            master.gain.value = 0
            master.connect(ctx.destination)
            ctx.onstatechange = sync
          }
          const tick = ctx.createBufferSource()
          tick.buffer = ctx.createBuffer(1, 1, 22050)
          tick.connect(ctx.destination)
          tick.start()
          ctx.resume().then(sync, show)
        } catch { carrier?.pause(); ctx = null }
        show()
      }
      function load() {
        if (asked) return
        asked = new Audio().canPlayType('audio/ogg; codecs="vorbis"') ? 'ogg' : 'wav'
        command('clips', asked)
      }
      window.tourClips = async (kind, rawClips, base64) => {
        const manifest = JSON.parse(rawClips)
        const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0))
        try {
          await Promise.all(Object.entries(manifest.clips).map(async ([name, clip]) => {
            const [from, size] = clip[kind], data = bytes.slice(from, from + size).buffer
            buffers.set(name, await new Promise((ok, no) => ctx.decodeAudioData(data, ok, no)))
          }))
        } catch {
          if (kind === 'wav') return
          asked = 'wav'; command('clips', asked); return
        }
        clips = manifest.clips
        lx = ly = lz = lyaw = NaN
        for (const node of loops.keys()) flow(node)
        if (pendingMix) window.soundTick(...pendingMix)
      }
      function source(name, out) {
        const s = ctx.createBufferSource(), loop = clips[name].loop?.[asked]
        s.buffer = buffers.get(name)
        if (loop) { s.loop = true; [s.loopStart, s.loopEnd] = loop }
        s.connect(out)
        return s
      }
      function place(x, y, z) {
        const p = ctx.createPanner()
        p.panningModel = coarse ? 'equalpower' : 'HRTF'
        p.distanceModel = 'inverse'; p.refDistance = 1.2; p.maxDistance = 18
        if (p.positionX) { p.positionX.value = x; p.positionY.value = y; p.positionZ.value = z }
        else p.setPosition(x, y, z)
        return p
      }
      function bed(name, amount, open) {
        let b = beds.get(name)
        if (!b) {
          b = { gain: ctx.createGain(), filter: null, lastA: NaN, lastO: NaN }
          b.gain.gain.value = 0
          b.gain.connect(master)
          let out = b.gain
          if (name === 'breeze') {
            out = b.filter = ctx.createBiquadFilter()
            b.filter.type = 'lowpass'
            b.filter.connect(b.gain)
          }
          source(name, out).start()
          beds.set(name, b)
        }
        if (Math.abs(amount - b.lastA) > 1e-4 || Number.isNaN(b.lastA)) {
          b.lastA = amount
          b.gain.gain.setTargetAtTime(amount * level(name), ctx.currentTime, 0.18)
        }
        if (b.filter && (Math.abs(open - b.lastO) > 1e-4 || Number.isNaN(b.lastO))) {
          b.lastO = open
          b.filter.frequency.setTargetAtTime(350 * (9000 / 350) ** open, ctx.currentTime, 0.12)
        }
      }
      function flow(node) {
        const l = loops.get(node)
        if (!clips || !ctx || l.source) return
        l.gain = ctx.createGain()
        l.gain.gain.value = level(l.kind)
        l.source = source(l.kind, l.gain)
        l.gain.connect(place(l.x, l.y, l.z)).connect(master)
        l.source.start()
      }
      window.soundTick = (x, y, z, yaw, room, bath, breeze, open) => {
        // A still cutaway sends no heartbeat. Keep the last mix through decoding and resume.
        if (!clips || !audible()) { pendingMix = [x, y, z, yaw, room, bath, breeze, open]; return }
        pendingMix = null
        if (Math.abs(x - lx) > 1e-4 || Math.abs(y - ly) > 1e-4 || Math.abs(z - lz) > 1e-4 || Math.abs(yaw - lyaw) > 1e-4 || Number.isNaN(lx)) {
          lx = x; ly = y; lz = z; lyaw = yaw
          const l = ctx.listener, fx = -Math.sin(yaw), fz = -Math.cos(yaw)
          if (l.positionX) {
            l.positionX.value = x; l.positionY.value = y; l.positionZ.value = z
            l.forwardX.value = fx; l.forwardY.value = 0; l.forwardZ.value = fz
            l.upX.value = 0; l.upY.value = 1; l.upZ.value = 0
          } else { l.setPosition(x, y, z); l.setOrientation(fx, 0, fz, 0, 1, 0) }
        }
        bed('room', room, open)
        bed('bath', bath, open)
        bed('breeze', breeze, open)
      }
      window.soundEvent = (name, x, y, z, trim, rate) => {
        if (!clips || !buffers.has(name) || !audible() || shots.size >= SHOTS) return
        const g = ctx.createGain(), s = source(name, g)
        g.gain.value = level(name, trim)
        s.playbackRate.value = rate
        g.connect(place(x, y, z)).connect(master)
        shots.add(s)
        s.onended = () => { shots.delete(s); g.disconnect() }
        s.start()
      }
      window.soundLoop = (node, kind, active, x, y, z) => {
        const old = loops.get(node)
        if (active === Boolean(old)) return
        if (active) { loops.set(node, { kind, x, y, z }); flow(node); return }
        loops.delete(node)
        if (!old.source) return
        old.gain.gain.setTargetAtTime(0, ctx.currentTime, 0.05)
        old.source.stop(ctx.currentTime + 0.3)
      }
      function toggle(e) {
        muted = on()
        store.set('muted', muted ? '1' : '0')
        unlock(e)
        sync()
      }
      const gesture = e => { if (e.code !== 'KeyN' && !el('sound')?.contains(e.target)) unlock(e) }
      for (const type of ['pointerup', 'touchend', 'click', 'keydown']) addEventListener(type, gesture, true)
      if (el('sound')) el('sound').onclick = toggle
      return { sync, toggle, show }
    })()

    // ---------- Title & state mirror ----------
    const title = el('title') || tour.querySelector('strong')
    const renderTitle = () => {
      const t = unit.titles?.[locale] || unit.title
      setText(title, t)
      if (document.title !== t) document.title = t
    }
    const renderNote = () => {
      const out = unit.exterior, note = el('view-note')
      if (!note) return
      const shown = Boolean(out && (out.illustrative === true || out.mode === 'massing' || out.mode === 'generic'))
      setHidden(note, !shown)
      if (shown) setText(note, out.caption?.[locale] || tr('Illustrative view'))
    }

    const state = { period: 1, lit: true, closed: false, view: 0 }
    const viewIdAt = idx => (unit.views[idx] && typeof unit.views[idx][0] === 'string' ? unit.views[idx][0] : (unit.views[0]?.[0] || ''))
    const setVal = (btn, text) => setText(btn._v || (btn._v = btn.querySelector('[data-val]') || btn), tr(text))
    const timeBtn = el('time'), lightsBtn = el('lights'), drapeBtn = el('drape'), roomSel = el('room'), roomLbl = el('current-room')
    function render() {
      setVal(timeBtn, PERIODS[state.period] ?? PERIODS[1])
      if (timeBtn.dataset.period !== String(state.period)) timeBtn.dataset.period = String(state.period)
      setAttr(lightsBtn, 'aria-pressed', state.lit)
      setVal(lightsBtn, state.lit ? 'On' : 'Off')
      setAttr(drapeBtn, 'aria-pressed', state.closed)
      setVal(drapeBtn, state.closed ? 'Closed' : 'Open')
      if (unit.views[state.view]) {
        const v = String(state.view)
        if (roomSel.value !== v) roomSel.value = v
        setText(roomLbl, label(viewIdAt(state.view)))
      }
    }
    const commit = (prev, checkRoom) => {
      render()
      if (prev) contextual(prev)
      if (checkRoom && state.view !== prev.view && unit.views[state.view]) {
        bridge.emitRoom(viewIdAt(state.view), viewIdAt(prev.view) || null, state.view)
      }
      bridge.emitState(false)
    }
    window.syncTour = (period, lit, closed, viewIndex) => {
      const prev = { ...state }
      if (period != null) state.period = Number(period)
      if (lit != null) state.lit = Boolean(lit)
      if (closed != null) state.closed = Boolean(closed)
      if (viewIndex != null && Number(viewIndex) >= 0) state.view = Number(viewIndex)
      commit(prev, true)
    }

    // ---------- Action prompt ----------
    let action = el('action')
    if (!action) {
      action = Object.assign(document.createElement('button'), { id: 'action', type: 'button', hidden: true })
      tour.append(action)
    }
    action.onclick = () => command('use')
    let lastActionText = null, lastActionSig = '', seenAction = 0
    window.showAction = text => {
      const normalized = text ? String(text) : null
      const sig = (kb() ? '1:' : '0:') + locale + ':' + (normalized ?? '')
      if (normalized !== lastActionText) {
        lastActionText = normalized
        bridge.emitAction(normalized, Boolean(normalized))
      }
      if (sig === lastActionSig) return
      lastActionSig = sig
      setHidden(action, !normalized)
      action.replaceChildren()
      if (!normalized) return
      if (kb()) action.append(Object.assign(document.createElement('kbd'), { className: 'hud-key', textContent: 'F' }), ' ')
      action.append(document.createTextNode(tr(normalized)))
      if (seenAction++ === 0 && !kb()) nudge(tr('Tap the button or the object to interact'))
    }

    // ---------- Rooms, dock, toggles & framed buttons ----------
    const roomById = new Map()
    if (Array.isArray(unit.rooms)) {
      for (const r of unit.rooms) {
        if (r.id && !roomById.has(r.id)) roomById.set(r.id, r)
        if (r.view_id && !roomById.has(r.view_id)) roomById.set(r.view_id, r)
      }
    }
    const label = id => {
      const room = roomById.get(id)
      const own = unit.view_labels?.[id]?.[locale] || room?.names?.[locale]
      if (own) return own
      if (locale === 'vi') {
        if (Object.hasOwn(roomsVi, id)) return roomsVi[id]
        if (room?.label_vi) return room.label_vi
      }
      return room?.label || id.replaceAll('_', ' ')
    }
    const photoLabel = p => locale === 'vi'
      ? p.label_vi || (Object.hasOwn(VI, p.label) ? tr(p.label) : p.view ? label(p.view) : p.label || 'Ảnh thật')
      : p.label || 'Photo'
    unit.views.forEach(([id], i) => roomSel.add(new Option(label(id), i)))
    const jump = i => {
      const prev = { ...state }, idx = Number(i)
      command('jump', idx)
      state.view = idx
      render()
      contextual({ ...state, view: -1 })
      if (idx !== prev.view && unit.views[idx]) bridge.emitRoom(viewIdAt(idx), viewIdAt(prev.view) || null, idx)
      bridge.emitState(false)
    }
    const dock = el('dock-panel'), launcher = el('dock-toggle')
    function setDock(on, restore = true) {
      setHidden(dock, !on)
      setAttr(launcher, 'aria-expanded', on)
      if (on) { dismissHint(); launcher.focus({ preventScroll: true }) }
      else if (restore) focusGame()
    }
    launcher.onclick = () => setDock(dock.hidden)
    document.addEventListener('pointerdown', e => {
      if (dock.hidden || dock.contains(e.target) || launcher.contains(e.target)) return
      if (e.target === tour) e.preventDefault()
      setDock(false)
    }, true)
    roomSel.onchange = e => { jump(e.target.value); setDock(false) }

    const hasCurtains = !(Array.isArray(unit.curtains) && !unit.curtains.length)
    const setPeriod = p => { const prev = { ...state }; state.period = p; command('period', p); commit(prev) }
    const toggleLights = () => { const prev = { ...state }; state.lit = !state.lit; command('lights'); commit(prev) }
    const toggleCurtains = () => {
      if (!hasCurtains) return false
      state.closed = !state.closed; command('curtains'); commit(); return true
    }
    timeBtn.onclick = () => setPeriod((state.period + 1) % 4)
    lightsBtn.onclick = toggleLights
    drapeBtn.onclick = toggleCurtains
    setHidden(drapeBtn, !hasCurtains)

    tour.addEventListener('click', e => {
      const btn = e.target.closest('button')
      if (btn && btn.id !== 'ruler-fold' && dock.hidden && btn.id !== 'mira' && btn.id !== 'guide-cta' && !openModal) focusGame()
    })

    const miraBtn = el('mira'), guideCtaWrap = el('guide-cta-wrap'), guideCtaBtn = el('guide-cta')
    let ctaEnabled = false
    if (miraBtn) { miraBtn.hidden = true; miraBtn.onclick = () => { if (bridge.active) bridge.emitUi('mira_button') } }
    if (guideCtaWrap) guideCtaWrap.hidden = true
    if (guideCtaBtn) guideCtaBtn.onclick = () => { if (bridge.active && ctaEnabled) bridge.emitUi('cta_click') }

    // ---------- Independent touch sticks (cached geometry, zero reflow in pointermove) ----------
    const surface = canvas()
    let lookX = 0, lookY = 0, frame = 0, last = 0, dragging = false, remainderX = 0, remainderY = 0, surfScaleX = 1, surfScaleY = 1
    const dragButton = down => {
      dragging = down
      surface.dispatchEvent(new MouseEvent(down ? 'mousedown' : 'mouseup', {
        bubbles: true, button: 0, buttons: down ? 1 : 0, clientX: down ? 40 : 100, clientY: 40,
      }))
    }
    function turn(now) {
      frame = 0
      if (isPaused() || (!lookX && !lookY)) return
      const dt = Math.max(0, Math.min(0.066, (now - last) / 1000))
      last = now
      const dx = lookX * dt * 1.85, dy = lookY * dt * 1.25
      if (supportsLook) {
        command('look', dx, dy)
      } else if (surface) {
        if (!dragging) dragButton(true)
        remainderX += dx / 0.004 * surfScaleX; remainderY += dy / 0.004 * surfScaleY
        const movementX = Math.round(remainderX), movementY = Math.round(remainderY)
        remainderX -= movementX; remainderY -= movementY
        surface.dispatchEvent(new PointerEvent('pointermove', {
          bubbles: true, pointerType: 'mouse', buttons: 1, clientX: 40, clientY: 40, movementX, movementY,
        }))
      }
      frame = requestAnimationFrame(turn)
    }
    function look(x, y) {
      lookX = x; lookY = y
      if (!x && !y) {
        cancelAnimationFrame(frame); frame = remainderX = remainderY = 0
        if (dragging) dragButton(false)
      } else if (!frame) {
        if (!supportsLook && surface && surface.width && surface.height) {
          surfScaleX = surface.clientWidth / surface.width
          surfScaleY = surface.clientHeight / surface.height
        }
        last = performance.now()
        frame = requestAnimationFrame(turn)
      }
    }
    function bindStick(pad, stick, radius, update) {
      let pointer = null, cx = 0, cy = 0, lastTf = ''
      const measurePad = () => { const r = pad.getBoundingClientRect(); cx = r.x + r.width / 2; cy = r.y + r.height / 2 }
      const setTf = tf => { if (tf !== lastTf) stick.style.transform = lastTf = tf }
      function move(e) {
        if (pointer !== e.pointerId) return
        e.stopPropagation()
        if (isPaused()) return reset()
        const x = e.clientX - cx, y = e.clientY - cy
        const distance = Math.hypot(x, y), scale = Math.max(radius, distance)
        setTf('translate(' + (x * radius / scale).toFixed(2) + 'px,' + (y * radius / scale).toFixed(2) + 'px)')
        if (distance < 3) update(0, 0)
        else update(x / scale, y / scale)
      }
      function reset(e) {
        if (pointer === null || (e && e.pointerId !== pointer)) return
        const id = pointer; pointer = null
        if (pad.hasPointerCapture(id)) pad.releasePointerCapture(id)
        setTf('')
        update(0, 0)
      }
      pad.onpointerdown = e => {
        if (pointer !== null || isPaused() || kb()) return
        e.preventDefault()
        pointer = e.pointerId
        measurePad()
        pad.setPointerCapture(pointer)
        move(e)
        engaged()
      }
      pad.onpointermove = move
      pad.onpointerup = pad.onpointercancel = pad.onlostpointercapture = reset
      addEventListener('resize', () => { if (pointer !== null) measurePad() })
      return reset
    }
    const stopWalk = bindStick(el('pad'), el('stick'), 34, (x, y) => command('move', x, y))
    const stopLook = bindStick(el('look-pad'), el('look-stick'), 25, look)
    const down = new Set()
    let tap = null
    function release() { stopWalk(); stopLook(); tap = null; down.clear() }

    // ---------- Taps on the picture & visibility/focus lifecycle ----------
    const TAP_TRAVEL = 10
    addEventListener('pointerdown', e => {
      down.add(e.pointerId)
      tap = feel && down.size === 1 && e.button === 0 && e.target === canvas() && !isPaused() && dock.hidden
        ? { id: e.pointerId, x: e.clientX, y: e.clientY } : null
    }, true)
    addEventListener('pointermove', e => {
      if (tap?.id === e.pointerId && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > TAP_TRAVEL) tap = null
    }, true)
    addEventListener('pointercancel', e => { down.delete(e.pointerId); tap = null }, true)
    addEventListener('pointerup', e => {
      down.delete(e.pointerId)
      const from = tap; tap = null
      if (from?.id !== e.pointerId || Math.hypot(e.clientX - from.x, e.clientY - from.y) > TAP_TRAVEL || isPaused()) return
      const r = canvas().getBoundingClientRect()
      engaged()
      command('tap', (e.clientX - r.x) / r.width, (e.clientY - r.y) / r.height)
    }, true)
    if (document.hidden) setPause('hidden', true)
    addEventListener('blur', () => { release(); if (document.activeElement?.tagName !== 'SELECT') setPause('blur', true) })
    addEventListener('focus', () => {
      if (pauseReasons.has('blur')) setPause('blur', false)
      if (!isPaused() && dock.hidden) focusGame()
      bridge.emitState(false)
    })
    document.addEventListener('visibilitychange', () => setPause('hidden', document.hidden))
    addEventListener('pagehide', () => setPause('hidden', true))
    addEventListener('pageshow', () => setPause('hidden', document.hidden))

    // ---------- Map ----------
    // The sheet (2D) shows the visitor on a flat plan while they walk. In 3D the player lifts the camera out of an open model.
    const plan = el('plan'), mapBtn = el('map'), dot = el('player'), roomPill = el('plan-room')
    plan.dataset.mode = '2d'
    plan.querySelector('img').src = 'blueprint.png'
    mapBtn.hidden = false
    function showMap(mode) {
      const wasOpen = !plan.hidden, on = Boolean(mode)
      if (mode === '3d' || (wasOpen && plan.dataset.mode === '3d')) release()
      if (on) { dismissHint(); setHidden(nudgeEl, true); plan.dataset.mode = mode }
      setHidden(plan, !on)
      setAttr(mapBtn, 'aria-pressed', on)
      if (mode !== '3d') setHidden(roomPill, true)
      renderPlan()
      if (wasOpen !== on) bridge.emitState(false)
    }
    const setMap = (on, mode = feel?.cutaway ? '3d' : '2d') => {
      if (mapBtn.hidden) return
      if (on && measured.active) command('measure', false)
      showMap(on ? mode : '')
      if (on && mode === '3d') command('map', true, true)
      else command('map', on)
    }
    function renderPlan() {
      const solid = plan.dataset.mode === '3d'
      setHidden(el('plan-mode'), !feel?.cutaway)
      setAttr(el('plan-3d'), 'aria-pressed', solid)
      setAttr(el('plan-2d'), 'aria-pressed', !solid)
      setHidden(el('plan-tip'), !solid)
      setText(el('plan-tip'), tr(COPY[kb() ? 'kb' : 'touch'].plan))
    }
    mapBtn.onclick = () => setMap(plan.hidden)
    el('plan-3d').onclick = () => { if (plan.dataset.mode !== '3d') setMap(true, '3d') }
    el('plan-2d').onclick = () => { if (plan.dataset.mode !== '2d') setMap(true, '2d') }
    window.planState = mode => showMap(mode)
    let pillRoom = ''
    window.planRoom = (id, x, y) => {
      if (!id || plan.hidden || plan.dataset.mode !== '3d') { pillRoom = ''; setHidden(roomPill, true); return }
      if (id !== pillRoom) { pillRoom = id; setText(roomPill, roomById.get(id)?.names?.[locale] || label(id)) }
      roomPill.style.transform = 'translate(' + (x * innerWidth).toFixed(1) + 'px,' + (y * innerHeight).toFixed(1) + 'px) translate(-50%,-50%)'
      setHidden(roomPill, false)
    }
    const [bMinX, bMinZ] = unit.bounds.min, [bMaxX, bMaxZ] = unit.bounds.max, [inX, inZ] = unit.mapInset
    const mapSx = 100 * (1 - 2 * inX) / (bMaxX - bMinX), mapSz = 100 * (1 - 2 * inZ) / (bMaxZ - bMinZ)
    const mapOx = 100 * inX, mapOz = 100 * inZ
    let lastLeft = '', lastTop = '', lastRot = ''
    window.placePlayer = (x, z, yaw) => {
      const left = (mapOx + mapSx * (x - bMinX)).toFixed(3) + '%'
      const top = (mapOz + mapSz * (z - bMinZ)).toFixed(3) + '%'
      const rot = 'rotate(' + (-yaw).toFixed(4) + 'rad)'
      if (left !== lastLeft) dot.style.left = lastLeft = left
      if (top !== lastTop) dot.style.top = lastTop = top
      if (rot !== lastRot) dot.style.transform = lastRot = rot
    }

    // ---------- Measuring ----------
    const REASONS = {
      floor: 'Not enough floor here', headroom: 'Too little height', furniture: 'Furniture is in the way',
      wall: 'A wall is in the way', door: 'Blocks a door', access: 'Less than 60 cm to get past',
    }
    const VERDICTS = { fits: 'Fits', tight: 'Tight', no: 'Doesn’t fit' }
    const ruler = el('ruler')
    let measured = { active: false }, folded = false
    const setFold = on => {
      if (folded === on) return
      folded = on
      const held = ruler.contains(document.activeElement)
      renderRuler()
      if (held) el('ruler-fold').focus({ preventScroll: true })
    }
    const setMeasure = on => {
      if (!feel?.measure || isPaused()) return
      if (on) {
        dismissHint(); setHidden(nudgeEl, true)
        if (!plan.hidden) setMap(false)
      }
      command('measure', on)
    }
    window.measureState = rawState => {
      const was = measured.active
      measured = JSON.parse(rawState)
      if (!was) folded = false
      if (was && !measured.active && ruler.contains(document.activeElement)) focusGame()
      renderRuler()
    }
    function renderRuler() {
      if (!ruler) return
      const m = measured, fit = m.tool === 'fit'
      setHidden(ruler, !m.active)
      ruler.classList.toggle('is-folded', folded)
      const foldBtn = el('ruler-fold')
      setAttr(foldBtn, 'aria-expanded', !folded)
      setAttr(foldBtn, 'aria-label', tr(folded ? 'Show options' : 'Hide options'))
      setAttr(el('measure'), 'aria-pressed', Boolean(m.active))
      if (!m.active) return
      setAttr(el('ruler-tape'), 'aria-pressed', !fit)
      setAttr(el('ruler-fit'), 'aria-pressed', fit)
      const val = el('ruler-value'), tip = el('ruler-tip')
      setText(val, fit ? tr(VERDICTS[m.state] || '') : m.pending ? '' : m.text)
      const st = fit ? m.state : ''
      if (val.dataset.state !== st) val.dataset.state = st
      setText(tip, tr(fit
        ? (!m.state ? 'Pick a spot on the floor' : m.state === 'fits' ? '60 cm to get past' : REASONS[m.reason] || '')
        : m.pending ? 'Pick the second point' : m.count ? '' : 'Pick two points'))
      setHidden(el('ruler-presets'), !fit); setHidden(el('ruler-rotate'), !fit)
      setHidden(el('ruler-snap'), fit); setHidden(el('ruler-clear'), fit)
      setAttr(el('ruler-snap'), 'aria-pressed', Boolean(m.snap))
      const hideBtn = el('ruler-hide')
      setHidden(hideBtn, !m.can_hide)
      setAttr(hideBtn, 'aria-pressed', Boolean(m.hidden))
      setText(hideBtn, tr(m.hidden ? 'Show furniture' : 'Hide furniture'))
      const status = unit.plan?.status === 'verified' ? 'verified' : 'estimated', planBadge = el('ruler-plan')
      if (planBadge.dataset.status !== status) planBadge.dataset.status = status
      setText(planBadge, tr(status === 'verified' ? 'Verified floor plan' : 'Estimated · reference only'))
      setHidden(el('ruler-furniture'), !m.furniture)
      const kids = el('ruler-presets').children
      for (let i = 0; i < kids.length; i++) {
        const p = feel.presets[i]
        setText(kids[i], p.name?.[locale] || p.name?.en || p.id)
        setAttr(kids[i], 'aria-pressed', m.preset === p.id)
      }
    }
    if (ruler) {
      for (const [id, name] of [['ruler-tape', 'tape'], ['ruler-fit', 'fit'], ['ruler-snap', 'snap'], ['ruler-clear', 'clear'], ['ruler-rotate', 'rotate'], ['ruler-hide', 'hide']]) {
        el(id).onclick = () => { if (!isPaused()) command('tool', name, '') }
      }
      el('ruler-close').onclick = () => setMeasure(false)
      el('ruler-fold').onclick = () => setFold(!folded)
      addEventListener('pointerdown', e => {
        if (e.pointerType === 'touch' && measured.active && e.target.closest?.('#canvas,.hud-pad')) setFold(true)
      }, true)
      el('measure').onclick = () => { setDock(false); setMeasure(!measured.active) }
    }

    // ---------- Feel capabilities ----------
    const calm = matchMedia('(prefers-reduced-motion: reduce)')
    const sendEnv = () => { if (feel) command('env', locale, calm.matches) }
    calm.addEventListener?.('change', sendEnv)
    window.showNotice = text => {
      if (hintLive) { hintLive = false; clearTimeout(hintTimer); setHidden(hint, true) }
      nudge(tr(String(text)), null, null, true)
    }
    window.attachFeel = rawFeel => {
      feel = JSON.parse(rawFeel)
      if (ruler) {
        setHidden(el('sound'), !(feel.audio && (window.AudioContext || window.webkitAudioContext)))
        setHidden(el('measure'), !feel.measure)
        el('ruler-presets').replaceChildren(...(feel.presets || []).map(p => {
          const btn = Object.assign(document.createElement('button'), { type: 'button', className: 'hud-opt' })
          btn.onclick = () => { if (!isPaused()) command('tool', 'fit', p.id) }
          return btn
        }))
        for (const row of tour.querySelectorAll('[data-feel]')) setHidden(row, !feel[row.dataset.feel])
      }
      sound.show(); renderHint(); renderPlan(); renderRuler(); sendEnv()
    }

    // ---------- Dialogs (guide, photos) ----------
    let openModal = null, shown = -1
    const modalToggle = id => el(id === 'guide' ? 'help' : 'more')
    function open(id, focusId, opts) {
      if (!dock.hidden) setDock(false, false)
      const next = el(id)
      if (openModal === next) return
      if (openModal) {
        const prevId = openModal.id
        if (shown >= 0) closeViewer({ focus: false })
        setAttr(modalToggle(prevId), 'aria-expanded', false)
        setHidden(openModal, true)
        bridge.emitUi('modal_close', { modal: prevId })
      } else {
        setPause('modal', true)
      }
      openModal = next
      setHidden(next, false)
      setAttr(modalToggle(id), 'aria-expanded', true)
      if (opts?.focus !== false && !hostFocusActive()) (el(focusId) || next).focus({ preventScroll: true })
      dismissHint()
      bridge.emitUi('modal_open', { modal: id })
      bridge.emitState(false)
    }
    function close(opts) {
      if (!openModal) return
      if (shown >= 0) closeViewer({ focus: false })
      const id = openModal.id
      setHidden(openModal, true); openModal = null
      setAttr(modalToggle(id), 'aria-expanded', false)
      setPause('modal', false)
      if (opts?.focus !== false) focusGame()
      if (id === 'guide') store.set('guided', '1')
      bridge.emitUi('modal_close', { modal: id })
      bridge.emitState(false)
    }
    const toggleGuide = () => openModal?.id === 'guide' ? close() : open('guide', 'guide-close')
    el('help').onclick = el('legend').onclick = toggleGuide
    el('guide-close').onclick = () => close()
    el('guide').addEventListener('click', e => { if (e.target === el('guide')) close() })

    // ---------- Original photos ----------
    const photos = (Array.isArray(unit.photos) ? unit.photos : []).filter(p => p?.src)
    const viewIndex = view => unit.views.findIndex(v => v[0] === view)
    const framesEl = el('frames'), viewer = el('viewer'), viewerImg = el('viewer-img'), viewerCap = el('viewer-cap'), viewerJump = el('viewer-jump')
    photos.forEach((p, i) => {
      const f = document.createElement('figure')
      const shot = Object.assign(document.createElement('button'), { type: 'button', className: 'hud-shot' })
      const img = Object.assign(new Image(), { loading: 'lazy', decoding: 'async', src: p.src })
      shot.append(img); shot.onclick = () => view(i)
      const cap = document.createElement('figcaption')
      cap.append(document.createElement('span'))
      const target = viewIndex(p.view)
      if (target >= 0) {
        const go = Object.assign(document.createElement('button'), { type: 'button', className: 'hud-jump' })
        go.onclick = () => { close(); jump(target) }
        cap.append(go)
      }
      f.dataset.view = p.view || ''
      f.append(shot, cap)
      framesEl.append(f)
    })
    const roomsLine = tour.querySelector('.hud-rooms-line')
    function translateHud() {
      unit.views.forEach(([id], i) => { roomSel.options[i].text = label(id) })
      setText(roomsLine, unit.views.slice(0, 9).map((_, i) => (i + 1) + ' ' + label(viewIdAt(i))).join(' · '))
      photos.forEach((p, i) => {
        const f = framesEl.children[i], name = photoLabel(p)
        f.querySelector('img').alt = name
        setText(f.querySelector('figcaption span'), name)
        setAttr(f.querySelector('.hud-shot'), 'aria-label', tr('Open') + ' ' + name)
        setText(f.querySelector('.hud-jump'), tr('Stand here in 3D'))
      })
      if (shown >= 0) { const n = photoLabel(photos[shown]); viewerImg.alt = n; setText(viewerCap, n) }
      setText(el('photo-count'), photos.length + (locale === 'vi' ? ' ảnh' : photos.length === 1 ? ' photo' : ' photos'))
      setHidden(nudgeEl, true)
      renderTitle(); renderNote(); renderRuler(); sound.show(); sendEnv()
      if (lastActionText) { lastActionSig = ''; window.showAction(lastActionText) }
      renderHint(); renderPlan(); render()
    }
    setHidden(el('more'), !photos.length)
    el('more').onclick = () => open('gallery', 'close')
    el('close').onclick = () => close()
    function view(i, opts) {
      if (!photos.length) return
      const wasHidden = viewer.hidden
      shown = (i + photos.length) % photos.length
      const p = photos[shown], target = viewIndex(p.view), name = photoLabel(p)
      viewerImg.src = p.src; viewerImg.alt = name; setText(viewerCap, name)
      setHidden(viewerJump, target < 0)
      viewerJump.onclick = () => { closeViewer({ focus: false }); close(); jump(target) }
      setHidden(viewer, false)
      if (opts?.focus !== false && !hostFocusActive()) el('viewer-close').focus({ preventScroll: true })
      if (wasHidden) bridge.emitUi('modal_open', { modal: 'viewer' })
      const pid = photoIdOf(p)
      if (pid) bridge.emitUi('photo_opened', { photo_id: pid })
    }
    function closeViewer(opts) {
      if (viewer.hidden) { shown = -1; return }
      const prevShown = shown
      setHidden(viewer, true); shown = -1
      if (opts?.focus !== false && !hostFocusActive()) framesEl.querySelectorAll('.hud-shot')[prevShown]?.focus({ preventScroll: true })
      bridge.emitUi('modal_close', { modal: 'viewer' })
    }
    el('viewer-prev').onclick = () => view(shown - 1)
    el('viewer-next').onclick = () => view(shown + 1)
    el('viewer-close').onclick = () => closeViewer()
    const showPhotosFor = v => {
      open('gallery', 'close')
      const f = [...framesEl.children].find(n => n.dataset.view === v)
      f?.scrollIntoView({ block: 'center' })
      if (!hostFocusActive()) f?.querySelector('.hud-shot')?.focus({ preventScroll: true })
    }

    // ---------- First-run hint and contextual nudges ----------
    const hint = el('hint'), hintMain = hint.querySelector('.hud-hint-main'), hintMore = hint.querySelector('.hud-hint-more')
    let hintTimer = 0, hintLive = false, movedAt = 0
    function renderHint() {
      const c = COPY[kb() ? 'kb' : 'touch']
      setText(hintMain, tr(feel?.walk ? c.walk : c.hint))
      setText(hintMore, tr(c.more))
    }
    hintMore.onclick = () => open('guide', 'guide-close')
    const fade = (node, done) => {
      node.classList.add('is-out')
      setTimeout(() => { setHidden(node, true); node.classList.remove('is-out'); done?.() }, 300)
    }
    function dismissHint() {
      if (!hintLive) return
      hintLive = false; clearTimeout(hintTimer); store.set('hinted', '1'); fade(hint)
    }
    function engaged() {
      if (!hintLive || movedAt) return
      movedAt = Date.now()
      setTimeout(dismissHint, 1800)
    }
    renderHint()
    if (!store.get('hinted')) {
      setTimeout(() => {
        if (openModal || !dock.hidden || !plan.hidden || store.get('hinted')) return
        setHidden(hint, false); hintLive = true; hintTimer = setTimeout(dismissHint, 9000)
      }, 1400)
    }
    const nudgeEl = el('nudge'), nudged = new Set()
    let nudgeTimer = 0
    function nudge(content, key, onClick, always) {
      if (key && nudged.has(key)) return
      if (!always && (hintLive || openModal || !plan.hidden || measured.active)) return
      if (key) nudged.add(key)
      clearTimeout(nudgeTimer)
      nudgeEl.replaceChildren(...(Array.isArray(content) ? content : [content]))
      nudgeEl.classList.toggle('is-link', !!onClick)
      nudgeEl.onclick = onClick ? () => { setHidden(nudgeEl, true); onClick() } : null
      setHidden(nudgeEl, false)
      nudgeTimer = setTimeout(() => fade(nudgeEl), 4200)
    }
    const mk = (tag, className, textContent) => Object.assign(document.createElement(tag), { className, textContent })
    function contextual(prev) {
      if (state.period === 3 && !state.lit && (prev.period !== 3 || prev.lit) && !nudged.has('dark')) {
        return nudge(kb() ? [mk('kbd', 'hud-key', 'E'), tr('Toggle lights')]
          : locale === 'vi' ? ['Chạm để bật ', mk('span', 'hud-val', 'Đèn')] : ['Tap ', mk('span', 'hud-val', 'Lights'), ' to switch them on'], 'dark')
      }
      if (state.view !== prev.view && unit.views[state.view]) {
        const v = unit.views[state.view][0]
        if (photos.some(p => p.view === v)) nudge([mk('span', 'hud-val', tr('Original photos')), ' · ' + label(v)], 'photo:' + v, () => showPhotosFor(v))
      }
    }

    // ---------- Keyboard ----------
    const typing = t => t && (t.tagName === 'SELECT' || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)
    document.addEventListener('keydown', e => {
      if (e.ctrlKey || e.metaKey || e.altKey) return
      if (pauseReasons.has('blur') && document.hasFocus()) setPause('blur', false)
      setMode('kb')
      if (e.key === 'Escape' && !dock.hidden) { setDock(false); e.preventDefault(); return }
      if (typing(e.target)) return
      if (e.key === 'Escape') {
        if (!viewer.hidden) { closeViewer(); e.preventDefault(); return }
        if (openModal) { close(); e.preventDefault(); return }
        if (measured.active) { setMeasure(false); e.preventDefault(); e.stopPropagation(); return }
        if (!plan.hidden) { setMap(false); e.preventDefault() }
        dismissHint()
        return
      }
      if (e.repeat && ['KeyP', 'KeyM', 'KeyT', 'KeyN', 'Slash'].includes(e.code)) { e.preventDefault(); return }
      if (e.code === 'KeyP' || e.key === '?') { e.preventDefault(); e.stopPropagation(); toggleGuide(); return }
      if (openModal) {
        if (!viewer.hidden && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) { view(shown + (e.key === 'ArrowLeft' ? -1 : 1)); e.preventDefault() }
        if (e.key === 'Tab') trap(e)
        return
      }
      if (e.code === 'KeyM') { e.preventDefault(); setMap(plan.hidden); return }
      if (e.code === 'KeyT' && feel?.measure) { e.preventDefault(); e.stopPropagation(); setMeasure(!measured.active); return }
      if (e.code === 'KeyN' && feel?.audio) { e.preventDefault(); e.stopPropagation(); sound.toggle(e); return }
      if (/^Key[WASDF]$|^Arrow/.test(e.code)) engaged()
      if (e.code === 'KeyL' || e.code === 'KeyE' || e.code === 'KeyC' || /^Digit[1-9]$/.test(e.code)) dismissHint()
    }, true)
    canvas()?.addEventListener('pointerdown', engaged)
    function trap(e) {
      const root = viewer.hidden ? openModal : viewer
      const items = [...root.querySelectorAll('button,a[href],select,[tabindex]:not([tabindex="-1"])')].filter(n => !n.closest('[hidden]') && n.offsetParent !== null)
      if (!items.length) return
      const first = items[0], last = items.at(-1)
      if (e.shiftKey && document.activeElement === first) { last.focus(); e.preventDefault() }
      else if (!e.shiftKey && document.activeElement === last) { first.focus(); e.preventDefault() }
    }

    translateHud()
    tour.hidden = false
    if (curtain) requestAnimationFrame(() => requestAnimationFrame(() => {
      curtain.classList.add('leaving')
      setTimeout(() => curtain.remove(), calm.matches ? 0 : 400)
    }))

    // Connect HUD to the framed bridge (no-op in standalone mode).
    bridge.onAttach({
      applyHostConfig(cfg) {
        translateHud()
        tour.querySelector('.hud-eyebrow').hidden = true
        const copy = FRAMED_COPY[cfg.locale] || FRAMED_COPY.vi
        ctaEnabled = Boolean(cfg.features.cta)
        if (miraBtn) {
          setText(miraBtn.querySelector('.hud-lbl'), copy.mira)
          setHidden(miraBtn, !cfg.features.mira)
        }
        if (guideCtaWrap && guideCtaBtn) {
          setText(guideCtaBtn, copy.cta)
          setHidden(guideCtaWrap, !ctaEnabled)
        }
      },
      getReadyInfo() {
        const views = unit.views.map(([id]) => id).filter(id => typeof id === 'string' && VIEW_ID_RE.test(id))
          .map(id => ({ id, label: label(id).slice(0, 200) }))
        const photoList = []
        for (const p of photos) {
          const pid = photoIdOf(p)
          if (pid) photoList.push({ id: pid, label: String(photoLabel(p)).slice(0, 200), view: typeof p.view === 'string' && VIEW_ID_RE.test(p.view) ? p.view : null })
        }
        return { views, photos: photoList }
      },
      getState: () => ({
        view_id: viewIdAt(state.view),
        period: Number.isInteger(state.period) && state.period >= 0 && state.period <= 3 ? state.period : 1,
        lights: Boolean(state.lit), curtains: Boolean(state.closed),
        paused: isPaused(), pause_reasons: [...pauseReasons], map_open: !plan.hidden,
      }),
      setHostPause(reason, on) {
        const returning = hostFocusActive() && !on
        setPause(reason, on)
        if (reason === 'host') setAttr(miraBtn, 'aria-expanded', on)
        if (on && !dock.hidden) setDock(false, false)
        if (returning && !isPaused() && document.hasFocus()) focusGame()
      },
      jumpTo(viewId) {
        const idx = viewIndex(viewId)
        if (idx < 0) return { ok: false, error: 'unknown_view' }
        if (openModal || document.activeElement === roomSel) return { ok: false, error: 'busy' }
        jump(idx); return { ok: true }
      },
      openPhoto(photoId) {
        const idx = photos.findIndex(p => photoIdOf(p) === photoId)
        if (idx < 0) return { ok: false, error: 'unknown_photo' }
        open('gallery', 'close', { focus: !hostFocusActive() })
        view(idx, { focus: !hostFocusActive() })
        return { ok: true }
      },
      closeOverlays() {
        if (!dock.hidden) setDock(false)
        if (shown >= 0 || !viewer.hidden) closeViewer({ focus: false })
        if (openModal) close({ focus: !hostFocusActive() })
        if (!plan.hidden) setMap(false)
      },
      setPeriod,
      toggleLights,
      toggleCurtains: () => (toggleCurtains() ? { ok: true } : { ok: false, error: 'unsupported_command' }),
    })
  }
})()
