import SwiftUI
import WebKit
// Loads a listing page that frames the tour from another origin, as on the live site.
// Built and run by iphone.py. What the tour's frame reports goes to standard output.
final class Main: UIViewController, WKScriptMessageHandler {
  var web: WKWebView!
  override func viewDidLoad() {
    super.viewDidLoad()
    let c = WKWebViewConfiguration()
    c.allowsInlineMediaPlayback = true
    c.userContentController.add(self, name: "probe")
    c.userContentController.addUserScript(WKUserScript(source: Main.spy, injectionTime: .atDocumentStart, forMainFrameOnly: false))
    web = WKWebView(frame: view.bounds, configuration: c)
    web.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    view.addSubview(web)
    web.load(URLRequest(url: URL(string: ProcessInfo.processInfo.environment["PROBE_URL"]!)!))
  }
  func userContentController(_ u: WKUserContentController, didReceive m: WKScriptMessage) {
    let s = m.body as? String ?? ""
    print("PROBE", s); fflush(stdout)
    if s == "ready" {   // evaluateJavaScript counts as a user gesture in WebKit
      web.evaluateJavaScript("window.unlockTour()", in: m.frameInfo, in: .page) { r in print("PROBE eval", r); fflush(stdout) }
    }
  }
  static let spy = """
  if (window.top !== window) {
    const say = s => webkit.messageHandlers.probe.postMessage(String(s));
    addEventListener('error', e => say('error ' + e.message));
    const Real = window.AudioContext; let hud = null, batch;
    window.AudioContext = class extends Real { constructor(o) { super(o); if (o && o.latencyHint === 'interactive') { hud = this; this.meter = this.createAnalyser(); this.meter.fftSize = 32768;
      const d = this.decodeAudioData.bind(this);
      this.decodeAudioData = (b, y, n) => {
        const attempt = batch;
        return d(b, v => { attempt.ok++; y(v) }, e => { attempt.bad++; n(e) });
      };
      this.tally = () => batch ? batch.ok + '/' + batch.total + ' decoded ' + batch.bad + ' refused' : 'waiting';
    } } };
    const connect = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (to, ...r) { if (to instanceof AudioDestinationNode && this.context.meter) connect.call(this, this.context.meter); return connect.call(this, to, ...r) };
    window.unlockTour = () => {
      const load = window.tourClips;
      window.tourClips = (kind, raw, data) => {
        batch = { total: Object.keys(JSON.parse(raw).clips).length, ok: 0, bad: 0 };
        return load(kind, raw, data);
      };
      document.querySelector('#sound').onclick(); return 'asked';
    };
    const wait = setInterval(() => { const b = document.querySelector('#sound'); if (b && !b.hidden && !document.querySelector('#status')) { clearInterval(wait); say('ready'); let n = 0;
      setInterval(() => { if (n++ > 6) return; const c = hud; if (!c) return say('no context'); const x = new Float32Array(c.meter.fftSize); c.meter.getFloatTimeDomainData(x);
        const rms = 10 * Math.log10(x.reduce((a, v) => a + v * v, 0) / x.length + 1e-12);
        say(['context', c.state, c.tally(), 'button', document.querySelector('#sound').getAttribute('aria-pressed'), 'rms', rms.toFixed(1), 'vorbis?', new Audio().canPlayType('audio/ogg; codecs="vorbis"') || 'no', 'session', navigator.audioSession && navigator.audioSession.type].join(' ')) }, 1000) } }, 500);
  }
  """
}
struct Page: UIViewControllerRepresentable {
  func makeUIViewController(context: Context) -> Main { Main() }
  func updateUIViewController(_ controller: Main, context: Context) {}
}
@main struct Probe: App {
  var body: some Scene { WindowGroup { Page().ignoresSafeArea() } }
}
