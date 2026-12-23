// What one phone downloads from a delivery export: a first visit, then one with the engine
// already in the cache.
//
//   node foundation/acceptance/wire.mjs <build>
//
// Serves BUILD/delivery from localhost by the rules of docs/TURNKEY_ENGINE_PLAN.md 2.2.
// Writes BUILD/wire.json, which gate G2 of foundation/verify.py reads.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createDeliveryServer } from '../../ops/mirasa-ops/tools/delivery-server.mjs'
import { chromium, MOBILE } from './chrome.mjs'

// A phone's first visit (foundation/kit/budgets.py holds the same number).
const WIRE_TARGET = 24_000_000

async function runWireSuite(build) {
  const dir=join(build,'delivery')
  const delivery=createDeliveryServer(resolve(dir))
  const origin=await delivery.listen()
  // A fresh profile on disk: a private window's memory cache is too small for the engine.
  const profile=await mkdtemp(join(tmpdir(),'mirasa-wire-'))
  const context=await chromium.launchPersistentContext(profile,{channel:'chrome',
    args:['--enable-unsafe-swiftshader'],...MOBILE})
  const pack=createHash('sha256').update(await readFile(join(dir,'godot/index.pck'))).digest('hex')
  const report={schema:'mirasa.wire/1',index_pck:pack,target_bytes:WIRE_TARGET}
  try {
    for(const visit of ['cold','engine_warm']) {
      const page=await context.newPage()
      const errors=[]
      page.on('pageerror',e=>errors.push(e.message))
      page.on('console',m=>{if(m.type()==='error')errors.push(m.text())})
      const cdp=await context.newCDPSession(page)
      const seen=new Map()
      await cdp.send('Network.enable')
      cdp.on('Network.responseReceived',({requestId,response})=>{
        if(response.url.startsWith(origin))seen.set(requestId,{path:response.url.slice(origin.length),
          encoding:response.headers['Content-Encoding']??'identity',cached:response.fromDiskCache,wire:0})
      })
      cdp.on('Network.loadingFinished',({requestId,encodedDataLength})=>{
        if(seen.has(requestId))seen.get(requestId).wire=encodedDataLength
      })
      delivery.log.length=0
      const ready=page.waitForEvent('console',{predicate:m=>m.text().includes('Imported ')&&m.text().includes('assemblies'),timeout:90000})
      const progress=[]
      await page.exposeFunction('sawProgress',v=>{progress.push(v)})
      await page.addInitScript(()=>addEventListener('DOMContentLoaded',()=>{
        const bar=document.getElementById('status-progress')
        new MutationObserver(()=>window.sawProgress(bar.value/bar.max)).observe(bar,{attributes:true})
      }))
      await page.goto(origin+'/tour/')
      await ready
      await page.waitForSelector('#status',{state:'detached'})
      await page.waitForTimeout(500)
      assert.deepEqual(errors,[])
      const requests=[...seen.values()]
      const sent=Object.groupBy(delivery.log.filter(r=>r.status!==404),r=>r.path)
      for(const r of requests){
        r.body=(sent[r.path]??[]).reduce((sum,s)=>sum+s.bytes,0)
        r.startup_photo=r.path.startsWith('/tour/photos/')
      }
      // Decoded lengths drive the progress bar, so a compressed load still ends at 100%.
      const last=progress.at(-1)
      assert(progress.every(v=>v<=1)&&last>.99,'Loading progress ended at '+last)
      const total=key=>requests.reduce((sum,r)=>sum+r[key],0)
      report[visit]={requests,body_bytes:total('body'),wire_bytes:total('wire'),
        body_bytes_without_photos:requests.filter(r=>!r.startup_photo).reduce((s,r)=>s+r.body,0)}
      const engine=requests.filter(r=>r.path.startsWith('/engine/'))
      assert(engine.some(r=>r.path.endsWith('/index.wasm'))&&!requests.some(r=>/^\/tour\/index\.(?:js|wasm)$/.test(r.path)))
      report.pack??=requests.find(r=>r.path.endsWith('.pck')).path.split('/').at(-1)
      for(const r of requests)
        if(/\.(?:pck|wasm|js)$/.test(r.path))assert.equal(r.encoding,'br',r.path)
      if(visit==='engine_warm')assert.equal(engine.reduce((s,r)=>s+r.body,0),0,'The engine was downloaded twice')
      console.log(visit)
      for(const r of requests)console.log(' ',r.path.replace(/[0-9a-f]{58}(?=[/.])/,'…'),r.encoding,r.cached?'cached':r.body)
      console.log('  body bytes',report[visit].body_bytes,'with headers',report[visit].wire_bytes)
      await page.close()
    }
  } finally {
    await context.close()
    await delivery.close()
    await rm(profile,{recursive:true,force:true})
  }
  report.within_target=report.cold.body_bytes<=WIRE_TARGET
  // Beside the export, not in it: nothing extra belongs in a delivery folder.
  await writeFile(join(build,'wire.json'),JSON.stringify(report,null,2))
  console.log(report.within_target?'Within':'OVER','the',WIRE_TARGET,'byte cold target')
  assert(report.within_target,'Cold transfer is over target')
}

await runWireSuite(resolve(process.argv[2]))
