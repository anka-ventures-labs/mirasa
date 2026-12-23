/**
 * Mock framed tour for `MIRASA_TOUR_MOCK=1` (dev/test only; refused in production).
 *
 * Implements the *tour* side of `mirasa.tour/1` (hello retry, host.ready nonce lock,
 * ready + state, pause-reason set, jump/open_photo/close_overlays acks, unknown id
 * refusal, command-id dedupe) inside an `srcdoc` document, so the host bridge can be
 * exercised before Slice A4 lands the real HUD adapter. It downloads nothing.
 */

function safeJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function buildMockTourDocument(input: {
  parentOrigin: string;
  views: Array<{ id: string; label: string }>;
  photos: Array<{ id: string; label: string; view: string | null }>;
}): string {
  const config = safeJson(input);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
html,body{margin:0;height:100%;background:#1d1f1e;color:#e9e6df;font:500 15px/1.4 system-ui,sans-serif}
body{display:grid;place-items:center;text-align:center}
.grid{position:fixed;inset:0;background-image:linear-gradient(#ffffff0d 1px,transparent 1px),linear-gradient(90deg,#ffffff0d 1px,transparent 1px);background-size:40px 40px}
.room{position:relative;font:600 28px/1.2 ui-serif,Georgia,serif;letter-spacing:-.01em}
.meta{position:relative;margin-top:8px;font-size:12px;letter-spacing:.14em;text-transform:uppercase;opacity:.65}
.paused{position:fixed;top:12px;left:12px;padding:4px 10px;border-radius:99px;background:#e9e6df;color:#1d1f1e;font-size:12px;display:none}
body[data-paused="true"] .paused{display:block}
</style></head><body data-paused="false" data-view="" data-mock-tour="1">
<div class="grid"></div><div class="paused">II</div>
<div><div class="room" id="room">…</div><div class="meta" id="meta">mock · mirasa.tour/1</div></div>
<script>
(function(){
var C=${config};var P="mirasa.tour/1";var nonce=null;var reasons=new Set();var seen=new Map();
var state={view_id:(C.views[0]||{id:"living"}).id,period:1,lights:false,curtains:false,paused:false,pause_reasons:[],map_open:false};
function label(id){for(var i=0;i<C.views.length;i++){if(C.views[i].id===id)return C.views[i].label}return id}
function post(m){var o={p:P};for(var k in m)o[k]=m[k];if(m.t!=="tour.hello")o.n=nonce;parent.postMessage(o,C.parentOrigin)}
function render(){document.getElementById("room").textContent=label(state.view_id);document.body.dataset.view=state.view_id;document.body.dataset.paused=String(state.paused);document.body.dataset.reasons=state.pause_reasons.join(",")}
function emit(){state.pause_reasons=Array.from(reasons);state.paused=reasons.size>0;render();post({t:"tour.state",view_id:state.view_id,period:state.period,lights:state.lights,curtains:state.curtains,paused:state.paused,pause_reasons:state.pause_reasons,map_open:state.map_open})}
function ack(id,ok,error){var m={t:"tour.ack",id:id,ok:ok};if(error)m.error=error;seen.set(id,m);if(seen.size>64){seen.delete(seen.keys().next().value)}post(m)}
window.addEventListener("message",function(e){
if(e.source!==parent||e.origin!==C.parentOrigin||e.origin==="null")return;var m=e.data;if(!m||m.p!==P)return;
if(m.t==="host.ready"){if(nonce)return;if(typeof m.n!=="string")return;nonce=m.n;post({t:"tour.ready",views:C.views,photos:C.photos});emit();return}
if(!nonce||m.n!==nonce)return;if(typeof m.id!=="string")return;if(seen.has(m.id)){post(seen.get(m.id));return}
if(m.t==="cmd.pause"){if(m.reason!=="chat-input"&&m.reason!=="host"||typeof m.on!=="boolean")return ack(m.id,false,"invalid_payload");m.on?reasons.add(m.reason):reasons.delete(m.reason);ack(m.id,true);emit();return}
if(m.t==="cmd.jump"){if(!C.views.some(function(v){return v.id===m.view_id}))return ack(m.id,false,"unknown_view");state.view_id=m.view_id;ack(m.id,true);emit();return}
if(m.t==="cmd.open_photo"){var ph=C.photos.filter(function(p){return p.id===m.photo_id})[0];if(!ph)return ack(m.id,false,"unknown_photo");if(ph.view)state.view_id=ph.view;ack(m.id,true);emit();return}
if(m.t==="cmd.close_overlays"){ack(m.id,true);emit();return}
ack(m.id,false,"unsupported_command")});
var tries=0;(function hello(){if(nonce||tries++>32)return;post({t:"tour.hello",v:1,engine:{name:"mock",version:"1"}});setTimeout(hello,250)})();
render();
})();
</script></body></html>`;
}
