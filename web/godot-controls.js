// The Godot player owns movement, collision, lighting and camera orientation.
// This file is the browser HUD around it: markup in godot-hud.html, styles in godot-hud.css, notes in docs/HUD.md.
// Godot -> JS: attachTour(command, specJson), showAction(text), placePlayer(x, z, yaw), syncTour(period, lit, closed, viewIndex).
// JS -> Godot: command('use'|'map',on|'jump',i|'move',x,y|'look',dx,dy|'period',i|'curtains'|'lights'|'pause',on).
// Players with foundation/godot/feel_hooks.gd also call attachFeel(capsJson), measureState(json), showNotice(text),
// soundTick/soundEvent/soundLoop and tourClips(kind, manifestJson, base64), and accept
// command('tap',x,y|'measure',on|'tool',name,value|'env',locale,reducedMotion|'clips','ogg'|'wav').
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
    vi: {
      mira: 'Hỏi Mira',
      cta: 'Tour 3D đầu tiên miễn phí — đăng căn của bạn',
    },
    en: {
      mira: 'Ask Mira',
      cta: '1st 3D tour free — list your property',
    },
  }

  const VI = {
    'Mirasa · Live tour':'Mirasa · Tour 3D', 'Tour tools':'Công cụ tham quan',
    Map:'Bản đồ', Photos:'Ảnh thật', Guide:'Hướng dẫn', 'Ask Mira':'Hỏi Mira',
    'Floor plan':'Mặt bằng', 'Apartment floor plan':'Mặt bằng căn hộ',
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
  // Only for frames without view_labels: common room words, not the names of one home.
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
  const lang = new URLSearchParams(location.search).get('lang')
  let locale = lang === 'vi' || lang === 'en' ? lang : /^vi/i.test(document.documentElement.lang) ? 'vi' : 'en'
  const tr = text => locale === 'vi' && Object.hasOwn(VI, text) ? VI[text] : text
  // Keep original English text nodes so a late handshake can switch either way
  // without replacing icons, event targets, focus or the open dialog.
  const bindings = []
  const walker = document.createTreeWalker(document.getElementById('tour'), NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const node = walker.currentNode
    const original = node.data
    if (Object.hasOwn(VI, original)) bindings.push(() => { node.data = tr(original) })
  }
  for (const node of document.querySelectorAll('#tour [aria-label], #tour [alt], #tour [title]')) {
    for (const attr of ['aria-label','alt','title']) {
      const original = node.getAttribute(attr)
      if (original) bindings.push(() => node.setAttribute(attr, tr(original)))
    }
  }
  function setLocale(next) {
    document.documentElement.lang = locale = next
    bindings.forEach(update => update())
    for (const node of document.querySelectorAll('#status [data-copy]'))
      node.textContent = loaderCopy[locale][node.dataset.copy]
  }
  setLocale(locale)
  const curtain = document.getElementById('enfilade')?.closest('#status')
  if (curtain) {
    const photo = document.getElementById('tour-backdrop')
    const reveal = () => {
      if (!photo.naturalWidth) return
      photo.classList.add('loaded')
      document.getElementById('tour-caption').hidden = false
    }
    if (photo?.complete) reveal()
    else photo?.addEventListener('load', reveal, {once:true})
    const progress = document.getElementById('status-progress')
    new MutationObserver(() => {
      const ratio = progress.position
      document.getElementById('percent').textContent = ratio < 0 ? '' : Math.floor(ratio * 100) + '%'
      const fill = document.getElementById('tour-fill')
      if (ratio < 0) fill.removeAttribute('style')
      else fill.style.transform = 'scaleX(' + ratio + ')'
    }).observe(progress, {attributes:true, attributeFilter:['value','max']})
  }

  const encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null
  const isFramed = (() => {
    try { return window.parent !== window } catch { return true }
  })()

  function isPlainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const proto = Object.getPrototypeOf(value)
    return proto === Object.prototype || proto === null
  }

  function hasOnlyKeys(obj, allowed) {
    const keys = Object.keys(obj)
    for (let i = 0; i < keys.length; i++) {
      if (!allowed.includes(keys[i])) return false
    }
    return true
  }

  function messageBytes(data) {
    try {
      const s = JSON.stringify(data)
      if (typeof s !== 'string') return Infinity
      return encoder ? encoder.encode(s).length : s.length
    } catch {
      return Infinity
    }
  }

  function isValidOrigin(origin) {
    if (typeof origin !== 'string' || !origin || origin === '*' || origin === 'null') return false
    try {
      const u = new URL(origin)
      return (u.protocol === 'http:' || u.protocol === 'https:') && u.origin === origin
    } catch {
      return false
    }
  }

  function photoIdOf(photo) {
    if (!photo) return null
    if (typeof photo.id === 'string' && PHOTO_ID_RE.test(photo.id)) return photo.id
    if (typeof photo.src === 'string') {
      const m = photo.src.match(PHOTO_SRC_RE)
      if (m) return m[1].toLowerCase()
    }
    return null
  }

  // ---------- Framed mirasa.tour/1 bridge (inactive in standalone mode) ----------
  const bridge = (() => {
    if (!isFramed) {
      return {
        active: false,
        onAttach() {},
        emitState() {},
        emitUi() {},
        emitRoom() {},
        emitAction() {},
        emitError() {},
        bindCanvas() {},
      }
    }

    let allowedOrigins = []
    let parentOrigin = null
    let sessionNonce = null
    let hostConfig = null
    let helloTimer = 0
    let helloAttempts = 0
    let readySent = false
    let hudApi = null
    let lastStateAt = 0
    let lastStateSig = ''
    let stateTimer = 0
    let pendingFatalError = null
    let sentFatalError = false
    let boundCanvas = null
    const seenAcks = new Map()

    function postTo(origin, payload) {
      if (!isValidOrigin(origin)) return
      try { window.parent.postMessage(payload, origin) } catch {}
    }

    function post(fields) {
      if (!parentOrigin || !sessionNonce) return
      const msg = { p: PROTOCOL, ...fields, n: sessionNonce }
      postTo(parentOrigin, msg)
    }

    function sendAck(id, ok, error) {
      const msg = error ? { t: 'tour.ack', id, ok, error } : { t: 'tour.ack', id, ok }
      seenAcks.set(id, msg)
      if (seenAcks.size > SEEN_CMD_LIMIT) {
        const oldest = seenAcks.keys().next().value
        seenAcks.delete(oldest)
      }
      post(msg)
    }

    function emitError(code) {
      if (code !== 'webgl_lost' && code !== 'boot_failed') return
      if (sentFatalError) return
      if (!parentOrigin || !sessionNonce) {
        pendingFatalError = code
        return
      }
      sentFatalError = true
      pendingFatalError = null
      post({ t: 'tour.error', code })
    }

    function bindCanvas(node) {
      if (!node || node === boundCanvas) return
      boundCanvas = node
      node.addEventListener('webglcontextlost', () => emitError('webgl_lost'))
    }

    function emitState(force) {
      if (!readySent || !hudApi || !parentOrigin || !sessionNonce) return
      const snap = hudApi.getState()
      const sig = JSON.stringify(snap)
      if (!force && sig === lastStateSig && !stateTimer) return
      const now = performance.now()
      const elapsed = now - lastStateAt
      if (force || elapsed >= STATE_THROTTLE_MS) {
        if (stateTimer) { clearTimeout(stateTimer); stateTimer = 0 }
        lastStateAt = now
        lastStateSig = sig
        post({ t: 'tour.state', ...snap })
      } else if (!stateTimer) {
        stateTimer = setTimeout(() => {
          stateTimer = 0
          if (!readySent || !hudApi || !parentOrigin || !sessionNonce) return
          const latest = hudApi.getState()
          const latestSig = JSON.stringify(latest)
          if (latestSig !== lastStateSig) {
            lastStateAt = performance.now()
            lastStateSig = latestSig
            post({ t: 'tour.state', ...latest })
          }
        }, STATE_THROTTLE_MS - elapsed)
      }
    }

    function emitUi(event, extra) {
      if (!readySent || !parentOrigin || !sessionNonce) return
      const msg = { t: 'tour.ui', event }
      if (extra && extra.photo_id !== undefined) msg.photo_id = extra.photo_id
      if (extra && extra.modal !== undefined) msg.modal = extra.modal
      post(msg)
    }

    function emitRoom(viewId, previousViewId, index) {
      if (!readySent || !parentOrigin || !sessionNonce) return
      if (!VIEW_ID_RE.test(viewId)) return
      const prev = previousViewId && VIEW_ID_RE.test(previousViewId) ? previousViewId : null
      post({ t: 'tour.room', view_id: viewId, previous_view_id: prev, index })
    }

    function emitAction(text, visible) {
      if (!readySent || !parentOrigin || !sessionNonce) return
      post({ t: 'tour.action', text: visible && text ? String(text).slice(0, 300) : null, visible: Boolean(visible) })
    }

    function flushReadyIfPossible() {
      if (pendingFatalError && parentOrigin && sessionNonce) {
        emitError(pendingFatalError)
      }
      if (!hostConfig || !hudApi) return
      hudApi.applyHostConfig(hostConfig)
      if (readySent) return
      readySent = true
      const info = hudApi.getReadyInfo()
      post({ t: 'tour.ready', views: info.views, photos: info.photos })
      emitState(true)
    }

    function handleCommand(d) {
      if (!sessionNonce || d.n !== sessionNonce) return
      if (typeof d.id !== 'string' || !CMD_ID_RE.test(d.id)) return
      if (seenAcks.has(d.id)) {
        post(seenAcks.get(d.id))
        return
      }
      if (!hudApi) {
        sendAck(d.id, false, 'not_ready')
        return
      }

      switch (d.t) {
        case 'cmd.pause': {
          if (!hasOnlyKeys(d, ['p', 't', 'n', 'id', 'reason', 'on'])) {
            sendAck(d.id, false, 'invalid_payload')
            return
          }
          if ((d.reason !== 'chat-input' && d.reason !== 'host') || typeof d.on !== 'boolean') {
            sendAck(d.id, false, 'invalid_payload')
            return
          }
          hudApi.setHostPause(d.reason, d.on)
          sendAck(d.id, true)
          emitState(false)
          return
        }
        case 'cmd.jump': {
          if (!hasOnlyKeys(d, ['p', 't', 'n', 'id', 'view_id'])) {
            sendAck(d.id, false, 'invalid_payload')
            return
          }
          if (typeof d.view_id !== 'string' || !d.view_id) {
            sendAck(d.id, false, 'invalid_payload')
            return
          }
          const res = hudApi.jumpTo(d.view_id)
          sendAck(d.id, res.ok, res.error)
          if (res.ok) emitState(false)
          return
        }
        case 'cmd.open_photo': {
          if (!hasOnlyKeys(d, ['p', 't', 'n', 'id', 'photo_id'])) {
            sendAck(d.id, false, 'invalid_payload')
            return
          }
          if (typeof d.photo_id !== 'string' || !d.photo_id) {
            sendAck(d.id, false, 'invalid_payload')
            return
          }
          const res = hudApi.openPhoto(d.photo_id)
          sendAck(d.id, res.ok, res.error)
          if (res.ok) emitState(false)
          return
        }
        case 'cmd.close_overlays': {
          if (!hasOnlyKeys(d, ['p', 't', 'n', 'id'])) {
            sendAck(d.id, false, 'invalid_payload')
            return
          }
          hudApi.closeOverlays()
          sendAck(d.id, true)
          emitState(false)
          return
        }
        case 'cmd.set_period': {
          if (!hasOnlyKeys(d, ['p', 't', 'n', 'id', 'period'])) {
            sendAck(d.id, false, 'invalid_payload')
            return
          }
          if (!Number.isInteger(d.period) || d.period < 0 || d.period > 3) {
            sendAck(d.id, false, 'invalid_period')
            return
          }
          hudApi.setPeriod(d.period)
          sendAck(d.id, true)
          emitState(false)
          return
        }
        case 'cmd.toggle_lights': {
          if (!hasOnlyKeys(d, ['p', 't', 'n', 'id'])) {
            sendAck(d.id, false, 'invalid_payload')
            return
          }
          hudApi.toggleLights()
          sendAck(d.id, true)
          emitState(false)
          return
        }
        case 'cmd.toggle_curtains': {
          if (!hasOnlyKeys(d, ['p', 't', 'n', 'id'])) {
            sendAck(d.id, false, 'invalid_payload')
            return
          }
          const res = hudApi.toggleCurtains()
          sendAck(d.id, res.ok, res.error)
          if (res.ok) emitState(false)
          return
        }
        default: {
          if (d.t.startsWith('cmd.')) {
            sendAck(d.id, false, 'unsupported_command')
          }
        }
      }
    }

    function onMessage(event) {
      if (event.source !== window.parent) return
      if (!isValidOrigin(event.origin)) return
      if (sessionNonce) {
        if (event.origin !== parentOrigin) return
      } else {
        if (!allowedOrigins.includes(event.origin)) return
      }

      const d = event.data
      if (!isPlainObject(d) || d.p !== PROTOCOL || typeof d.t !== 'string') return
      if (messageBytes(d) > MAX_MESSAGE_BYTES) return

      if (d.t === 'host.ready') {
        if (sessionNonce) return
        if (!hasOnlyKeys(d, ['p', 't', 'n', 'locale', 'features'])) return
        if (typeof d.n !== 'string' || !NONCE_RE.test(d.n)) return
        if (d.locale !== 'vi' && d.locale !== 'en') return
        if (!isPlainObject(d.features) || !hasOnlyKeys(d.features, ['mira', 'cta'])) return
        if (typeof d.features.mira !== 'boolean' || typeof d.features.cta !== 'boolean') return

        setLocale(d.locale)
        parentOrigin = event.origin
        sessionNonce = d.n
        hostConfig = {
          locale: d.locale,
          features: { mira: d.features.mira, cta: d.features.cta },
        }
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
      for (let i = 0; i < allowedOrigins.length; i++) {
        postTo(allowedOrigins[i], msg)
      }
      if (!sessionNonce && helloAttempts < HELLO_MAX_ATTEMPTS) {
        helloTimer = setTimeout(sendHello, HELLO_INTERVAL_MS)
      }
    }

    // Register message listener BEFORE fetching /hosts.json or posting tour.hello (§3.1).
    window.addEventListener('message', onMessage)
    const initialCanvas = document.getElementById('canvas') || document.querySelector('canvas')
    if (initialCanvas) bindCanvas(initialCanvas)

    // Discover allowed parent origins from /hosts.json on the tour's own origin; fail closed.
    if (typeof fetch === 'function' && isValidOrigin(location.origin)) {
      fetch(new URL('/hosts.json', location.origin).href, { credentials: 'omit' })
        .then(res => (res && res.ok ? res.json() : null))
        .then(data => {
          if (!isPlainObject(data) || !Array.isArray(data.origins)) return
          const valid = []
          for (let i = 0; i < data.origins.length; i++) {
            const o = data.origins[i]
            if (isValidOrigin(o) && !valid.includes(o)) valid.push(o)
          }
          if (!valid.length) return
          allowedOrigins = valid
          sendHello()
        })
        .catch(() => {})
    }

    return {
      active: true,
      onAttach(api) {
        hudApi = api
        flushReadyIfPossible()
      },
      emitState,
      emitUi,
      emitRoom,
      emitAction,
      emitError,
      bindCanvas,
    }
  })()

  window.attachTour = (command, raw, supportsLook = false) => {
    let unit
    try {
      unit = JSON.parse(raw)
    } catch (err) {
      bridge.emitError('boot_failed')
      throw err
    }
    const el = id => document.getElementById(id)
    const tour = el('tour')
    const PERIODS = ['Morning', 'Noon', 'Sunset', 'Night']
    const COPY = {
      kb: { hint: 'WASD to walk · Drag or arrows to look · F to interact', more: 'Press P for controls',
        walk: 'Click the floor to walk there · Drag to look · F to interact' },
      touch: { hint: 'Left stick to walk · Right stick or swipe to look · Tap to interact', more: 'Tap ? for controls',
        walk: 'Tap the floor to walk there · Swipe to look · Tap things to use them' },
    }
    const store = {
      get(k) { try { return localStorage.getItem('mirasa.hud.' + k) } catch { return null } },
      set(k, v) { try { localStorage.setItem('mirasa.hud.' + k, v) } catch {} },
    }

    // Input mode follows the device first, then whatever the visitor last used.
    const coarse = matchMedia('(hover:none) and (pointer:coarse)').matches
    const setMode = mode => {
      if (tour.dataset.input === mode) return
      if (mode === 'kb') release()
      tour.dataset.input = mode
      renderHint()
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
    // Movement/keyboard input in Godot is paused whenever pauseReasons.size > 0.
    // command('pause', on) fires only on 0 <-> 1 transitions.
    const pauseReasons = new Set() // 'modal' | 'chat-input' | 'host' | 'hidden' | 'blur'
    const hostFocusActive = () => pauseReasons.has('chat-input') || pauseReasons.has('host')
    const isPaused = () => pauseReasons.size > 0
    function setPause(reason, on) {
      const was = pauseReasons.size > 0
      const had = pauseReasons.has(reason)
      if (on) pauseReasons.add(reason)
      else pauseReasons.delete(reason)
      const now = pauseReasons.size > 0
      if (!was && now) release()
      if (was !== now) command('pause', now)
      sound.sync()
      if (had !== on) bridge.emitState(false)
    }

    const focusGame = () => {
      if (hostFocusActive()) return
      canvas()?.focus({ preventScroll: true })
    }

    // ---------- Sound ----------
    // Godot says what plays, how loud and where. This graph is the only thing that makes
    // sound: beds and one-shots -> master -> speakers. It exists only after a trusted
    // gesture, and is silent in the same task as any pause reason or a mute.
    let feel = null // what the player can do, from attachFeel
    const sound = (() => {
      const Context = window.AudioContext || window.webkitAudioContext
      const FADE = 0.2, SHOTS = 8
      let ctx = null, master = null, clips = null, asked = '', muted = store.get('muted') === '1'
      const buffers = new Map(), beds = new Map(), loops = new Map(), shots = new Set()
      // An iPhone treats a page with only Web Audio as background sound, which the silent switch
      // mutes. A page that plays a media element is playback, like a video. navigator.audioSession
      // says the same in one line, but WebKit ignores it in a frame of another origin, and that is
      // where the listing shows the tour. So a clip of silence loops for as long as sound may play.
      const carrier = /^Apple/.test(navigator.vendor) && navigator.maxTouchPoints > 1 ? new Audio(silence()) : null
      if (carrier) carrier.loop = true
      function silence() {
        const rate = 8000, bytes = new DataView(new ArrayBuffer(44 + rate * 2))
        const text = (at, t) => [...t].forEach((c, i) => bytes.setUint8(at + i, c.charCodeAt(0)))
        text(0, 'RIFF'); bytes.setUint32(4, 36 + rate * 2, true); text(8, 'WAVEfmt ')
        bytes.setUint32(16, 16, true); bytes.setUint16(20, 1, true); bytes.setUint16(22, 1, true)
        bytes.setUint32(24, rate, true); bytes.setUint32(28, rate * 2, true)
        bytes.setUint16(32, 2, true); bytes.setUint16(34, 16, true)
        text(36, 'data'); bytes.setUint32(40, rate * 2, true)
        return URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }))
      }
      const wanted = () => Boolean(feel?.audio && Context && !muted)
      const on = () => wanted() && Boolean(ctx) && (ctx.state === 'running' || isPaused())
      const audible = () => wanted() && !isPaused() && ctx?.state === 'running'
      const level = (name, trim = 0) => 10 ** (((clips[name]?.gain_db ?? 0) + trim) / 20)

      function show() {
        const btn = el('sound')
        if (!btn) return
        btn.setAttribute('aria-pressed', String(on()))
        btn.querySelector('use').setAttribute('href', on() ? '#i-sound' : '#i-mute')
        setVal(btn, on() ? 'On' : 'Off')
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
          } else {
            // Allowed without a new gesture once the page has had one. If not, the next one does it.
            ctx.resume().catch(() => {})
          }
        }
        show()
      }
      // Runs inside the gesture itself: browsers refuse a context that starts any later.
      function unlock(e) {
        if (e && !e.isTrusted) return
        if (!wanted() || isPaused()) return
        // WebKit can pause the media element independently, or refuse play() on
        // foregrounding. Retry in the gesture even when Web Audio never stopped.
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
          // iOS counts the context as started only once something has played in the gesture.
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
        const vorbis = new Audio().canPlayType('audio/ogg; codecs="vorbis"')
        asked = vorbis ? 'ogg' : 'wav'
        command('clips', asked)
      }
      window.tourClips = async (kind, raw, base64) => {
        const manifest = JSON.parse(raw)
        const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0))
        try {
          await Promise.all(Object.entries(manifest.clips).map(async ([name, clip]) => {
            const [from, size] = clip[kind]
            const data = bytes.slice(from, from + size).buffer
            // The callback form also works in older Safari.
            buffers.set(name, await new Promise((ok, no) => { ctx.decodeAudioData(data, ok, no) }))
          }))
        } catch {
          if (kind === 'wav') return
          asked = 'wav'
          command('clips', asked)
          return
        }
        clips = manifest.clips
        for (const node of loops.keys()) flow(node)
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
        p.distanceModel = 'inverse'
        p.refDistance = 1.2
        p.maxDistance = 18
        if (p.positionX) { p.positionX.value = x; p.positionY.value = y; p.positionZ.value = z }
        else p.setPosition(x, y, z)
        return p
      }
      function bed(name, amount, open) {
        let b = beds.get(name)
        if (!b) {
          b = { gain: ctx.createGain(), filter: null }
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
        b.gain.gain.setTargetAtTime(amount * level(name), ctx.currentTime, 0.18)
        // A shut window leaves only a dull trace of the street.
        b.filter?.frequency.setTargetAtTime(350 * (9000 / 350) ** open, ctx.currentTime, 0.12)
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
        if (!clips || !audible()) return
        const l = ctx.listener, fx = -Math.sin(yaw), fz = -Math.cos(yaw)
        if (l.positionX) {
          l.positionX.value = x; l.positionY.value = y; l.positionZ.value = z
          l.forwardX.value = fx; l.forwardY.value = 0; l.forwardZ.value = fz
          l.upX.value = 0; l.upY.value = 1; l.upZ.value = 0
        } else { l.setPosition(x, y, z); l.setOrientation(fx, 0, fz, 0, 1, 0) }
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
      window.soundLoop = (node, kind, on, x, y, z) => {
        const old = loops.get(node)
        if (on === Boolean(old)) return
        if (on) { loops.set(node, { kind, x, y, z }); flow(node); return }
        loops.delete(node)
        if (!old.source) return
        old.gain.gain.setTargetAtTime(0, ctx.currentTime, 0.05)
        old.source.stop(ctx.currentTime + 0.3)
      }
      function toggle(e) {
        // Off only if it can be heard. If the browser refused before, this is another try.
        muted = on()
        store.set('muted', muted ? '1' : '0')
        unlock(e)
        sync()
      }
      const gesture = e => {
        // The mute control does its own unlocking, or its first press would undo itself.
        if (e.code === 'KeyN' || el('sound')?.contains(e.target)) return
        unlock(e)
      }
      for (const type of ['pointerup', 'touchend', 'click', 'keydown']) addEventListener(type, gesture, true)
      if (el('sound')) el('sound').onclick = toggle
      return { sync, toggle, show }
    })()

    // ---------- Title ----------
    const title = el('title') || tour.querySelector('strong')
    const renderTitle = () => { title.textContent = document.title = unit.titles?.[locale] || unit.title }
    // Say so when the city outside is only an illustration.
    const renderNote = () => {
      const out = unit.exterior, note = el('view-note')
      if (!note) return
      const shown = Boolean(out && (out.illustrative === true || out.mode === 'massing' || out.mode === 'generic'))
      note.hidden = !shown
      if (shown) note.textContent = out.caption?.[locale] || tr('Illustrative view')
    }

    // ---------- State mirror (Godot is authoritative via syncTour) ----------
    const state = { period: 1, lit: true, closed: false, view: 0 }
    const viewIdAt = idx => (unit.views[idx] && typeof unit.views[idx][0] === 'string' ? unit.views[idx][0] : (unit.views[0]?.[0] || ''))
    const setVal = (btn, text) => { const v = btn.querySelector('[data-val]'); (v || btn).textContent = tr(text) }
    function render() {
      setVal(el('time'), PERIODS[state.period] ?? PERIODS[1])
      el('time').dataset.period = String(state.period)
      el('lights').setAttribute('aria-pressed', String(state.lit))
      setVal(el('lights'), state.lit ? 'On' : 'Off')
      el('drape').setAttribute('aria-pressed', String(state.closed))
      setVal(el('drape'), state.closed ? 'Closed' : 'Open')
      if (unit.views[state.view]) {
        el('room').value = String(state.view)
        el('current-room').textContent = label(viewIdAt(state.view))
      }
    }
    window.syncTour = (period, lit, closed, viewIndex) => {
      const prev = { ...state }
      const prevViewId = viewIdAt(prev.view)
      if (period != null) state.period = Number(period)
      if (lit != null) state.lit = Boolean(lit)
      if (closed != null) state.closed = Boolean(closed)
      if (viewIndex != null && Number(viewIndex) >= 0) state.view = Number(viewIndex)
      render()
      contextual(prev)
      if (state.view !== prev.view && unit.views[state.view]) {
        bridge.emitRoom(viewIdAt(state.view), prevViewId || null, state.view)
      }
      bridge.emitState(false)
    }

    // ---------- Action prompt (text comes from Godot) ----------
    let action = el('action')
    if (!action) {
      action = Object.assign(document.createElement('button'), { id: 'action', type: 'button', hidden: true })
      tour.append(action)
    }
    action.onclick = () => command('use')
    let lastActionText = null
    window.showAction = text => {
      const normalized = text ? String(text) : null
      action.hidden = !normalized
      action.replaceChildren()
      if (normalized !== lastActionText) {
        lastActionText = normalized
        bridge.emitAction(normalized, Boolean(normalized))
      }
      if (!normalized) return
      if (kb()) action.append(Object.assign(document.createElement('kbd'), { className: 'hud-key', textContent: 'F' }), ' ')
      action.append(document.createTextNode(tr(normalized)))
      if (seenAction++ === 0 && !kb()) nudge(tr('Tap the button or the object to interact'))
    }
    let seenAction = 0

    // ---------- Rooms ----------
    const label = id => {
      const room = unit.rooms?.find?.(r => r.id === id || r.view_id === id)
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
    unit.views.forEach(([id], i) => el('room').add(new Option(label(id), i)))
    const jump = i => {
      const idx = Number(i)
      const prevView = state.view
      const prevViewId = viewIdAt(prevView)
      command('jump', idx)
      state.view = idx
      render()
      contextual({ ...state, view: -1 })
      if (idx !== prevView && unit.views[idx]) {
        bridge.emitRoom(viewIdAt(idx), prevViewId || null, idx)
      }
      bridge.emitState(false)
    }
    const dock = el('dock-panel'), launcher = el('dock-toggle')
    function setDock(on, restore = true) {
      dock.hidden = !on
      launcher.setAttribute('aria-expanded', String(on))
      if (on) {
        dismissHint()
        launcher.focus({ preventScroll: true })
      } else if (restore) focusGame()
    }
    launcher.onclick = () => setDock(dock.hidden)
    document.addEventListener('pointerdown', e => {
      if (dock.hidden || dock.contains(e.target) || launcher.contains(e.target)) return
      if (e.target === tour) e.preventDefault() // keep dismissal focus on the canvas
      setDock(false)
    }, true)
    el('room').onchange = e => { jump(e.target.value); setDock(false) }

    // ---------- Toggles ----------
    const hasCurtains = !(Array.isArray(unit.curtains) && !unit.curtains.length)
    const setPeriod = p => {
      const prev = { ...state }
      state.period = p
      command('period', state.period)
      render()
      contextual(prev)
      bridge.emitState(false)
    }
    const toggleLights = () => {
      const prev = { ...state }
      state.lit = !state.lit
      command('lights')
      render()
      contextual(prev)
      bridge.emitState(false)
    }
    const toggleCurtains = () => {
      if (!hasCurtains) return false
      state.closed = !state.closed
      command('curtains')
      render()
      bridge.emitState(false)
      return true
    }
    el('time').onclick = () => setPeriod((state.period + 1) % 4)
    el('lights').onclick = toggleLights
    el('drape').onclick = toggleCurtains
    el('drape').hidden = !hasCurtains

    // Return keyboard focus to the game after HUD clicks, unless a dialog or host focus is active.
    tour.addEventListener('click', e => {
      const btn = e.target.closest('button')
      if (btn?.id === 'ruler-fold') return // Keep the toggle reachable for the next Enter or Space.
      if (btn && dock.hidden && btn.id !== 'mira' && btn.id !== 'guide-cta' && !openModal) focusGame()
    })

    // ---------- Framed-only controls (hidden in standalone mode) ----------
    const miraBtn = el('mira')
    const guideCtaWrap = el('guide-cta-wrap')
    const guideCtaBtn = el('guide-cta')
    let ctaEnabled = false
    if (miraBtn) {
      miraBtn.hidden = true
      miraBtn.onclick = () => {
        if (!bridge.active) return
        bridge.emitUi('mira_button')
      }
    }
    if (guideCtaWrap) guideCtaWrap.hidden = true
    if (guideCtaBtn) {
      guideCtaBtn.onclick = () => {
        if (!bridge.active || !ctaEnabled) return
        bridge.emitUi('cta_click')
      }
    }

    // ---------- Independent touch sticks ----------
    // Native look accepts per-frame deltas. Older Godot Web exports silently
    // ignore unknown commands, so only use it when advertised at attach time.
    const surface = canvas()
    let lookX = 0, lookY = 0, frame = 0, last = 0
    let dragging = false, remainderX = 0, remainderY = 0
    function dragButton(down) {
      dragging = down
      // Separate press/release positions so Godot never treats a turn as a tap.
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
        // Godot listens for pointermove on window. Compensate for the canvas
        // backing scale and keep subpixel motion across integer movement events.
        if (!dragging) dragButton(true)
        remainderX += dx / 0.004 * surface.clientWidth / surface.width
        remainderY += dy / 0.004 * surface.clientHeight / surface.height
        const movementX = Math.round(remainderX), movementY = Math.round(remainderY)
        remainderX -= movementX
        remainderY -= movementY
        surface.dispatchEvent(new PointerEvent('pointermove', {
          bubbles: true, pointerType: 'mouse', buttons: 1, clientX: 40, clientY: 40, movementX, movementY,
        }))
      }
      frame = requestAnimationFrame(turn)
    }
    function look(x, y) {
      lookX = x
      lookY = y
      if (!x && !y) {
        cancelAnimationFrame(frame)
        frame = remainderX = remainderY = 0
        if (dragging) dragButton(false)
      } else if (!frame) {
        last = performance.now()
        frame = requestAnimationFrame(turn)
      }
    }
    function bindStick(pad, stick, radius, update) {
      let pointer = null
      function move(e) {
        if (pointer !== e.pointerId) return
        e.stopPropagation() // Godot also listens to global pointer motion.
        if (isPaused()) return reset()
        const r = pad.getBoundingClientRect()
        const x = e.clientX - r.x - r.width / 2, y = e.clientY - r.y - r.height / 2
        const distance = Math.hypot(x, y)
        const scale = Math.max(radius, distance)
        stick.style.transform = 'translate(' + x * radius / scale + 'px,' + y * radius / scale + 'px)'
        if (distance < 3) update(0, 0)
        else update(x / scale, y / scale)
      }
      function reset(e) {
        if (pointer === null || (e && e.pointerId !== pointer)) return
        const id = pointer
        pointer = null
        if (pad.hasPointerCapture(id)) pad.releasePointerCapture(id)
        stick.style.transform = ''
        update(0, 0)
      }
      pad.onpointerdown = e => {
        if (pointer !== null || isPaused() || kb()) return
        e.preventDefault()
        pointer = e.pointerId
        pad.setPointerCapture(pointer)
        move(e)
        engaged()
      }
      pad.onpointermove = move
      pad.onpointerup = pad.onpointercancel = pad.onlostpointercapture = reset
      return reset
    }
    const stopWalk = bindStick(el('pad'), el('stick'), 34, (x, y) => command('move', x, y))
    const stopLook = bindStick(el('look-pad'), el('look-stick'), 25, look)
    function release() { stopWalk(); stopLook(); tap = null }

    // ---------- Taps on the picture ----------
    // One finger or the left button, up again within 10 px of where it went down. Sticks,
    // buttons and dialogs sit above the canvas, so their gestures never start here.
    const TAP_TRAVEL = 10
    const down = new Set()
    let tap = null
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
      const from = tap
      tap = null
      if (from?.id !== e.pointerId || Math.hypot(e.clientX - from.x, e.clientY - from.y) > TAP_TRAVEL || isPaused()) return
      const r = canvas().getBoundingClientRect()
      engaged()
      command('tap', (e.clientX - r.x) / r.width, (e.clientY - r.y) / r.height)
    }, true)
    if (document.hidden) setPause('hidden', true)
    addEventListener('blur', () => {
      release()
      down.clear()
      if (document.activeElement?.tagName !== 'SELECT') setPause('blur', true)
    })
    addEventListener('focus', () => {
      if (pauseReasons.has('blur')) setPause('blur', false)
      if (!isPaused() && dock.hidden) focusGame()
      bridge.emitState(false)
    })
    document.addEventListener('visibilitychange', () => {
      setPause('hidden', document.hidden)
    })
    addEventListener('pagehide', () => setPause('hidden', true))
    addEventListener('pageshow', () => setPause('hidden', document.hidden))

    // ---------- Map ----------
    const plan = el('plan')
    plan.querySelector('img').src = 'blueprint.png'
    el('map').hidden = false
    const setMap = on => {
      if (el('map').hidden) return
      const wasOpen = !plan.hidden
      if (on) { dismissHint(); nudgeEl.hidden = true }
      plan.hidden = !on
      el('map').setAttribute('aria-pressed', String(on))
      command('map', on)
      if (wasOpen !== on) bridge.emitState(false)
    }
    el('map').onclick = () => setMap(plan.hidden)
    window.placePlayer = (x, z, yaw) => {
      const dot = el('player')
      const percent = (v, i) => {
        const a = unit.bounds.min[i], b = unit.bounds.max[i], inset = unit.mapInset[i]
        return 100 * (inset + (1 - 2 * inset) * (v - a) / (b - a)) + '%'
      }
      dot.style.left = percent(x, 0)
      dot.style.top = percent(z, 1)
      dot.style.transform = 'rotate(' + (-yaw) + 'rad)'
    }

    // ---------- Measuring ----------
    // Godot holds the points and the verdicts. This panel only shows them.
    const REASONS = {
      floor: 'Not enough floor here', headroom: 'Too little height', furniture: 'Furniture is in the way',
      wall: 'A wall is in the way', door: 'Blocks a door', access: 'Less than 60 cm to get past',
    }
    const VERDICTS = { fits: 'Fits', tight: 'Tight', no: 'Doesn’t fit' }
    const ruler = el('ruler')
    let measured = { active: false }
    // Folded, the panel is one line: the answer, turn, unfold and close. The room stays in view.
    let folded = false
    const setFold = on => {
      if (folded === on) return
      folded = on
      const held = ruler.contains(document.activeElement)
      renderRuler()
      if (held) el('ruler-fold').focus({ preventScroll: true })
    }
    const setMeasure = on => {
      if (!feel?.measure || isPaused()) return
      if (on) { dismissHint(); nudgeEl.hidden = true }
      command('measure', on)
    }
    window.measureState = raw => {
      const was = measured.active
      measured = JSON.parse(raw)
      if (!was) folded = false
      if (was && !measured.active && ruler.contains(document.activeElement)) focusGame()
      renderRuler()
    }
    function renderRuler() {
      const m = measured, fit = m.tool === 'fit'
      if (!ruler) return
      ruler.hidden = !m.active
      ruler.classList.toggle('is-folded', folded)
      el('ruler-fold').setAttribute('aria-expanded', String(!folded))
      el('ruler-fold').setAttribute('aria-label', tr(folded ? 'Show options' : 'Hide options'))
      el('measure').setAttribute('aria-pressed', String(Boolean(m.active)))
      if (!m.active) return
      el('ruler-tape').setAttribute('aria-pressed', String(!fit))
      el('ruler-fit').setAttribute('aria-pressed', String(fit))
      const value = el('ruler-value'), tip = el('ruler-tip')
      value.textContent = fit ? tr(VERDICTS[m.state] || '') : m.pending ? '' : m.text
      value.dataset.state = fit ? m.state : ''
      tip.textContent = tr(fit
        ? (!m.state ? 'Pick a spot on the floor' : m.state === 'fits' ? '60 cm to get past' : REASONS[m.reason] || '')
        : m.pending ? 'Pick the second point' : m.count ? '' : 'Pick two points')
      el('ruler-presets').hidden = el('ruler-rotate').hidden = !fit
      el('ruler-snap').hidden = el('ruler-clear').hidden = fit
      el('ruler-snap').setAttribute('aria-pressed', String(Boolean(m.snap)))
      el('ruler-hide').hidden = !m.can_hide
      el('ruler-hide').setAttribute('aria-pressed', String(Boolean(m.hidden)))
      el('ruler-hide').textContent = tr(m.hidden ? 'Show furniture' : 'Hide furniture')
      const status = unit.plan?.status === 'verified' ? 'verified' : 'estimated'
      el('ruler-plan').dataset.status = status
      el('ruler-plan').textContent = tr(status === 'verified' ? 'Verified floor plan' : 'Estimated · reference only')
      el('ruler-furniture').hidden = !m.furniture
      ;[...el('ruler-presets').children].forEach((btn, i) => {
        const p = feel.presets[i]
        btn.textContent = p.name?.[locale] || p.name?.en || p.id
        btn.setAttribute('aria-pressed', String(m.preset === p.id))
      })
    }
    if (ruler) {
      const tool = (id, ...args) => { el(id).onclick = () => { if (!isPaused()) command('tool', ...args) } }
      tool('ruler-tape', 'tape', '')
      tool('ruler-fit', 'fit', '')
      tool('ruler-snap', 'snap', '')
      tool('ruler-clear', 'clear', '')
      tool('ruler-rotate', 'rotate', '')
      tool('ruler-hide', 'hide', '')
      el('ruler-close').onclick = () => setMeasure(false)
      el('ruler-fold').onclick = () => setFold(!folded)
      // On a phone the open panel covers the floor. Whoever reaches past it wants to see the room.
      addEventListener('pointerdown', e => {
        if (e.pointerType === 'touch' && measured.active && e.target.closest?.('#canvas,.hud-pad')) setFold(true)
      }, true)
      el('measure').onclick = () => { setDock(false); setMeasure(!measured.active) }
    }

    // ---------- What the player can do beyond the first contract ----------
    const calm = matchMedia('(prefers-reduced-motion: reduce)')
    const sendEnv = () => { if (feel) command('env', locale, calm.matches) }
    calm.addEventListener?.('change', sendEnv)
    window.showNotice = text => {
      if (hintLive) { hintLive = false; clearTimeout(hintTimer); hint.hidden = true }
      nudge(tr(String(text)), null, null, true)
    }
    window.attachFeel = raw => {
      feel = JSON.parse(raw)
      if (ruler) {
        el('sound').hidden = !(feel.audio && (window.AudioContext || window.webkitAudioContext))
        el('measure').hidden = !feel.measure
        el('ruler-presets').replaceChildren(...(feel.presets || []).map(p => {
          const btn = Object.assign(document.createElement('button'), { type: 'button', className: 'hud-opt' })
          btn.onclick = () => { if (!isPaused()) command('tool', 'fit', p.id) }
          return btn
        }))
        for (const row of tour.querySelectorAll('[data-feel]')) row.hidden = !feel[row.dataset.feel]
      }
      sound.show()
      renderHint()
      renderRuler()
      sendEnv()
    }

    // ---------- Dialogs (guide, photos) pause game input ----------
    let openModal = null
    function open(id, focusId, opts) {
      if (!dock.hidden) setDock(false, false)
      const next = el(id)
      if (openModal === next) return
      if (openModal) {
        const prevId = openModal.id
        if (shown >= 0) closeViewer({ focus: false })
        el(prevId === 'guide' ? 'help' : 'more').setAttribute('aria-expanded', 'false')
        openModal.hidden = true
        bridge.emitUi('modal_close', { modal: prevId })
      } else {
        setPause('modal', true)
      }
      openModal = next
      next.hidden = false
      el(id === 'guide' ? 'help' : 'more').setAttribute('aria-expanded', 'true')
      if (opts?.focus !== false && !hostFocusActive()) {
        ;(el(focusId) || next).focus({ preventScroll: true })
      }
      dismissHint()
      bridge.emitUi('modal_open', { modal: id })
      bridge.emitState(false)
    }
    function close(opts) {
      if (!openModal) return
      if (shown >= 0) closeViewer({ focus: false })
      const id = openModal.id
      openModal.hidden = true
      openModal = null
      el(id === 'guide' ? 'help' : 'more').setAttribute('aria-expanded', 'false')
      setPause('modal', false)
      if (opts?.focus !== false) focusGame()
      if (id === 'guide') store.set('guided', '1')
      bridge.emitUi('modal_close', { modal: id })
      bridge.emitState(false)
    }
    const toggleGuide = () => openModal?.id === 'guide' ? close() : open('guide', 'guide-close')
    el('help').onclick = toggleGuide
    el('legend').onclick = toggleGuide
    el('guide-close').onclick = () => close()
    el('guide').addEventListener('click', e => { if (e.target === el('guide')) close() })

    // ---------- Original photos ----------
    const photos = (Array.isArray(unit.photos) ? unit.photos : []).filter(p => p && p.src)
    const viewIndex = view => unit.views.findIndex(v => v[0] === view)
    let shown = -1
    photos.forEach((p, i) => {
      const f = document.createElement('figure')
      const shot = Object.assign(document.createElement('button'), { type: 'button', className: 'hud-shot' })
      const img = new Image()
      img.loading = 'lazy'
      img.decoding = 'async'
      img.src = p.src
      shot.append(img)
      shot.onclick = () => view(i)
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
      el('frames').append(f)
    })
    function translateHud() {
      unit.views.forEach(([id], i) => { el('room').options[i].text = label(id) })
      tour.querySelector('.hud-rooms-line').textContent = unit.views.slice(0, 9).map((_, i) =>
        (i+1) + ' ' + label(viewIdAt(i))).join(' · ')
      photos.forEach((p,i) => {
        const f = el('frames').children[i]
        const name = photoLabel(p)
        f.querySelector('img').alt = f.querySelector('figcaption span').textContent = name
        f.querySelector('.hud-shot').setAttribute('aria-label', tr('Open') + ' ' + name)
        const go = f.querySelector('.hud-jump')
        if (go) go.textContent = tr('Stand here in 3D')
      })
      if (shown >= 0) el('viewer-img').alt = el('viewer-cap').textContent = photoLabel(photos[shown])
      el('photo-count').textContent = photos.length + (locale === 'vi' ? ' ảnh' : photos.length === 1 ? ' photo' : ' photos')
      nudgeEl.hidden = true
      renderTitle(); renderNote()
      renderRuler()
      sound.show()
      sendEnv()
      if (lastActionText) window.showAction(lastActionText)
      renderHint()
      render()
    }
    el('more').hidden = !photos.length
    el('more').onclick = () => open('gallery', 'close')
    el('close').onclick = () => close()
    function view(i, opts) {
      if (!photos.length) return
      const wasHidden = el('viewer').hidden
      shown = (i + photos.length) % photos.length
      const p = photos[shown], target = viewIndex(p.view)
      el('viewer-img').src = p.src
      el('viewer-img').alt = photoLabel(p)
      el('viewer-cap').textContent = photoLabel(p)
      el('viewer-jump').hidden = target < 0
      el('viewer-jump').onclick = () => { closeViewer({ focus: false }); close(); jump(target) }
      el('viewer').hidden = false
      if (opts?.focus !== false && !hostFocusActive()) {
        el('viewer-close').focus({ preventScroll: true })
      }
      if (wasHidden) bridge.emitUi('modal_open', { modal: 'viewer' })
      const pid = photoIdOf(p)
      if (pid) bridge.emitUi('photo_opened', { photo_id: pid })
    }
    function closeViewer(opts) {
      if (el('viewer').hidden) { shown = -1; return }
      const prevShown = shown
      el('viewer').hidden = true
      shown = -1
      if (opts?.focus !== false && !hostFocusActive()) {
        el('frames').querySelectorAll('.hud-shot')[prevShown]?.focus({ preventScroll: true })
      }
      bridge.emitUi('modal_close', { modal: 'viewer' })
    }
    el('viewer-prev').onclick = () => view(shown - 1)
    el('viewer-next').onclick = () => view(shown + 1)
    el('viewer-close').onclick = () => closeViewer()
    const showPhotosFor = v => {
      open('gallery', 'close')
      const f = [...el('frames').children].find(n => n.dataset.view === v)
      f?.scrollIntoView({ block: 'center' })
      if (!hostFocusActive()) f?.querySelector('.hud-shot')?.focus({ preventScroll: true })
    }

    // ---------- First-run hint and contextual nudges ----------
    const hint = el('hint')
    let hintTimer = 0, hintLive = false
    function renderHint() {
      const c = COPY[kb() ? 'kb' : 'touch']
      hint.querySelector('.hud-hint-main').textContent = tr(feel?.walk ? c.walk : c.hint)
      hint.querySelector('.hud-hint-more').textContent = tr(c.more)
    }
    hint.querySelector('.hud-hint-more').onclick = () => open('guide', 'guide-close')
    function fade(node, done) {
      node.classList.add('is-out')
      setTimeout(() => { node.hidden = true; node.classList.remove('is-out'); done?.() }, 300)
    }
    function dismissHint() {
      if (!hintLive) return
      hintLive = false
      clearTimeout(hintTimer)
      store.set('hinted', '1')
      fade(hint)
    }
    let movedAt = 0
    function engaged() {
      if (!hintLive || movedAt) return
      movedAt = Date.now()
      // Let the visitor read the hint briefly after they start moving, then get out of the way.
      if (hintLive) setTimeout(dismissHint, 1800)
    }
    renderHint()
    if (!store.get('hinted')) {
      setTimeout(() => {
        if (openModal || !dock.hidden || !plan.hidden || store.get('hinted')) return
        hint.hidden = false
        hintLive = true
        hintTimer = setTimeout(dismissHint, 9000)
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
      nudgeEl.onclick = onClick ? () => { nudgeEl.hidden = true; onClick() } : null
      nudgeEl.hidden = false
      nudgeTimer = setTimeout(() => fade(nudgeEl), 4200)
    }
    const key = k => Object.assign(document.createElement('kbd'), { className: 'hud-key', textContent: k })
    const accent = t => Object.assign(document.createElement('span'), { className: 'hud-val', textContent: t })
    function contextual(prev) {
      // One nudge at a time: darkness first, then real photos of the room just entered.
      if (state.period === 3 && !state.lit && (prev.period !== 3 || prev.lit) && !nudged.has('dark'))
        return nudge(kb() ? [key('E'), tr('Toggle lights')] : locale === 'vi' ? ['Chạm để bật ', accent('Đèn')] : ['Tap ', accent('Lights'), ' to switch them on'], 'dark')
      if (state.view !== prev.view && unit.views[state.view]) {
        const v = unit.views[state.view][0]
        if (photos.some(p => p.view === v))
          nudge([accent(tr('Original photos')), ' · ' + label(v)], 'photo:' + v, () => showPhotosFor(v))
      }
    }

    // ---------- Keyboard: P guide, M map, Esc close ----------
    const typing = t => t && (t.tagName === 'SELECT' || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)
    document.addEventListener('keydown', e => {
      if (e.ctrlKey || e.metaKey || e.altKey) return
      if (pauseReasons.has('blur') && document.hasFocus()) setPause('blur', false)
      setMode('kb')
      if (e.key === 'Escape' && !dock.hidden) { setDock(false); e.preventDefault(); return }
      if (typing(e.target)) return
      if (e.key === 'Escape') {
        if (!el('viewer').hidden) { closeViewer(); e.preventDefault(); return }
        if (openModal) { close(); e.preventDefault(); return }
        if (measured.active) { setMeasure(false); e.preventDefault(); e.stopPropagation(); return }
        if (!plan.hidden) { setMap(false); e.preventDefault() }
        dismissHint()
        return
      }
      if (e.repeat && ['KeyP', 'KeyM', 'KeyT', 'KeyN', 'Slash'].includes(e.code)) { e.preventDefault(); return }
      if (e.code === 'KeyP' || e.key === '?') { e.preventDefault(); e.stopPropagation(); toggleGuide(); return }
      if (openModal) {
        if (!el('viewer').hidden && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) { view(shown + (e.key === 'ArrowLeft' ? -1 : 1)); e.preventDefault() }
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
      const root = el('viewer').hidden ? openModal : el('viewer')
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
      setTimeout(() => curtain.remove(), matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 400)
    }))

    // Connect HUD to the framed bridge (no-op in standalone mode).
    bridge.onAttach({
      applyHostConfig(cfg) {
        translateHud()
        // The listing stage already displays the live-tour eyebrow.
        tour.querySelector('.hud-eyebrow').hidden = true
        const copy = FRAMED_COPY[cfg.locale] || FRAMED_COPY.vi
        ctaEnabled = Boolean(cfg.features.cta)
        if (miraBtn) {
          const lbl = miraBtn.querySelector('.hud-lbl')
          if (lbl) lbl.textContent = copy.mira
          miraBtn.hidden = !cfg.features.mira
        }
        if (guideCtaWrap && guideCtaBtn) {
          guideCtaBtn.textContent = copy.cta
          guideCtaWrap.hidden = !ctaEnabled
        }
      },
      getReadyInfo() {
        const views = []
        for (let i = 0; i < unit.views.length; i++) {
          const id = unit.views[i]?.[0]
          if (typeof id === 'string' && VIEW_ID_RE.test(id)) {
            views.push({ id, label: label(id).slice(0, 200) })
          }
        }
        const photoList = []
        for (let i = 0; i < photos.length; i++) {
          const p = photos[i]
          const pid = photoIdOf(p)
          if (!pid) continue
          const v = typeof p.view === 'string' && VIEW_ID_RE.test(p.view) ? p.view : null
          photoList.push({ id: pid, label: String(photoLabel(p)).slice(0, 200), view: v })
        }
        return { views, photos: photoList }
      },
      getState() {
        return {
          view_id: viewIdAt(state.view),
          period: Number.isInteger(state.period) && state.period >= 0 && state.period <= 3 ? state.period : 1,
          lights: Boolean(state.lit),
          curtains: Boolean(state.closed),
          paused: isPaused(),
          pause_reasons: [...pauseReasons],
          map_open: !plan.hidden,
        }
      },
      setHostPause(reason, on) {
        const returning = hostFocusActive() && !on
        setPause(reason, on)
        if (reason === 'host') miraBtn?.setAttribute('aria-expanded', String(on))
        if (on && !dock.hidden) setDock(false, false)
        if (returning && !isPaused() && document.hasFocus()) focusGame()
      },
      jumpTo(viewId) {
        const idx = viewIndex(viewId)
        if (idx < 0) return { ok: false, error: 'unknown_view' }
        if (openModal || document.activeElement === el('room')) return { ok: false, error: 'busy' }
        jump(idx)
        return { ok: true }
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
        if (shown >= 0 || !el('viewer').hidden) closeViewer({ focus: false })
        if (openModal) close({ focus: !hostFocusActive() })
        if (!plan.hidden) setMap(false)
      },
      setPeriod(p) {
        setPeriod(p)
      },
      toggleLights() {
        toggleLights()
      },
      toggleCurtains() {
        if (!toggleCurtains()) return { ok: false, error: 'unsupported_command' }
        return { ok: true }
      },
    })
  }
})()
