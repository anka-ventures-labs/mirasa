// Use one exported player as a visitor would: loading, HUD, rooms, gallery, map, keys,
// lights and picking a vessel up. Everything expected comes from the unit's own frame.
//
//   node foundation/acceptance/live.mjs <build>
//
// Serves BUILD/godot from this process. Pictures go to BUILD/live-shots. A part that the unit
// gives no occasion for is printed as "n/a" with the reason.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { keepCommand, launch, MOBILE, serve } from './chrome.mjs'

const build = resolve(process.argv[2])
const shots = join(build, 'live-shots')
const frame = JSON.parse(await readFile(join(build, 'web/unit_frame.json'), 'utf8'))
const solids = JSON.parse(await readFile(join(build, 'solids.json'), 'utf8'))
const photos = frame.photos ?? []
const labelOf = i => frame.view_labels[frame.views[i][0]]
const kinds = new Set(frame.interactions.map(a => a.kind))
const HAS_CURTAINS = frame.curtains?.length > 0
const passed = []
const pass = (id, text) => { passed.push(id); console.log('PASS', id, text) }
const absent = (what, why) => console.log('n/a', what + ':', why)

// W6 in the browser: a held vessel, tipped toward the eye, shows its own dark inside
// and nothing of the room behind it. foundation/mesh/held_check.gd does the same
// against magenta in the native player; here the turning room is the background.
// The deep vessels that can be picked up, each with the listed views of the same room that
// stand within reach. Something can still be in the way, so the check tries them in turn.
function heldVessels() {
 const size=v=>Math.hypot(...v)
 const found=[]
 for(const body of solids.bodies){
   const item=frame.interactions.find(a=>a.kind==='move'&&a.node===body.node)
   if(body.kind!=='vessel'||!item||!body.clear)continue
   const depth=size(body.mouth.map((v,i)=>v-body.floor[i]))/Math.sqrt(size(body.along)*size(body.across))
   frame.views.forEach(([,eye],index)=>{
     const away=size([0,2].map(i=>eye[i]-item.at[i]))
     if(depth>=2&&away>.45&&away<1.9&&floorAt(eye)&&floorAt(eye)===floorAt(item.at))found.push({body,item,index,away})
   })
 }
 return found.sort((a,b)=>a.away-b.away)
}

async function checkHeldVessel(page, {body, item, index}, touch, wait=30000) {
 const name=body.label
 const command=(...a)=>page.evaluate(a=>window.tourCommand(...a),a)
 const settle=(n=30)=>page.evaluate(n=>new Promise(resolve=>{function step(){n--?requestAnimationFrame(step):resolve(true)}step()}),n)
 const {width,height}=page.viewportSize()
 const [,seat,target]=frame.views[index]
 // Boarding a view stands the visitor at walking height on that room's floor.
 const eye=[seat[0],floorAt(seat).floor_y+1.57,seat[2]]
 const facing=to=>{const d=to.map((v,i)=>v-eye[i]);return [Math.atan2(-d[0],-d[2]),Math.asin(d[1]/Math.hypot(...d))]}
 const from=facing(target),to=facing(item.at)
 await command('jump',index)
 await command('look',from[0]-to[0],from[1]-to[1])
 try {
   await page.waitForFunction(()=>document.querySelector('#action')?.textContent.endsWith('Pick up'),null,{timeout:wait})
 } catch (error) {
   if(error.name!=='TimeoutError')throw error
   return `${name} from ${frame.views[index][0]}: the button says "${await page.locator('#action').textContent()}"`
 }
 await settle()
 const pixels=async file=>{
   const png=await page.screenshot(file?{path:join(shots,file+'.png')}:{})
   return Buffer.from(await page.evaluate(async ([src,w,h])=>{
     const img=new Image()
     img.src=src
     await img.decode()
     const canvas=Object.assign(document.createElement('canvas'),{width:w,height:h})
     const ctx=canvas.getContext('2d')
     ctx.drawImage(img,0,0,w,h)
     const data=ctx.getImageData(0,0,w,h).data
     let text=''
     for(let i=0;i<data.length;i+=8192)text+=String.fromCharCode(...data.subarray(i,i+8192))
     return btoa(text)
   },['data:image/png;base64,'+png.toString('base64'),width,height]),'base64')
 }
 const at=(img,[x,y])=>[...img.subarray((Math.round(y)*width+Math.round(x))*4,(Math.round(y)*width+Math.round(x))*4+3)]
 const light=c=>.2126*c[0]+.7152*c[1]+.0722*c[2]
 const gap=(a,b,points)=>points.reduce((sum,p)=>sum+at(a,p).reduce((s,v,i)=>s+Math.abs(v-at(b,p)[i]),0)/3,0)/points.length
 // Where the mouth lands on screen, from the grip in habitat.gd and the 80 degree camera.
 const spin=Math.PI/3-to[1],focal=height/2/Math.tan(40*Math.PI/180)
 const side=.13*Math.min(1,Math.max(.35,width/height))
 let mouth=[]
 for(let i=0;i<12;i++)for(let j=0;j<32;j++){
   const r=.82*Math.sqrt((i+.5)/12),a=2*Math.PI*j/32
   const p=[0,1,2].map(k=>body.mouth[k]-item.at[k]+r*(Math.cos(a)*body.along[k]+Math.sin(a)*body.across[k]))
   const yaw=to[0]
   const local=[p[0]*Math.cos(yaw)-p[2]*Math.sin(yaw),p[1],p[0]*Math.sin(yaw)+p[2]*Math.cos(yaw)]
   const y=local[1]*Math.cos(spin)-local[2]*Math.sin(spin),z=local[1]*Math.sin(spin)+local[2]*Math.cos(spin)
   mouth.push([width/2+focal*(local[0]+side)/(.54-z),height/2-focal*(y-.17)/(.54-z),r])
 }
 const room=[]
 for(let x=.05;x<.38;x+=.03)for(let y=.2;y<.6;y+=.04)room.push([x*width,y*height])
 const start=await pixels()
 // The view is centred on the vase, so its body fills the middle of the picture.
 const spot=[]
 for(let x=-3;x<=3;x++)for(let y=-3;y<=3;y++)spot.push([width/2+x*3,height/2+y*3])
 await command('use')
 await page.waitForFunction(()=>/(Put back|Place here)$/.test(document.querySelector('#action')?.textContent||''))
 await settle(40)
 const upright=await pixels()
 // A dark vase on a dark table changes little, but a still picture repeats within one code.
 assert(gap(start,upright,spot)>4,name+' stayed on its table: '+gap(start,upright,spot).toFixed(1))
 const drag=touch?await touchDrag(page):{
   down:p=>page.mouse.move(...p).then(()=>page.mouse.down()),move:p=>page.mouse.move(...p),up:()=>page.mouse.up(),
 }
 const x=width*(touch?.5:.37),low=height*.7
 assert.equal(await page.evaluate(([x,y])=>document.elementFromPoint(x,y).id,[x,low]),'canvas','The inspection drag must reach the player')
 await drag.down([x,low])
 for(let i=1;i<=8;i++)await drag.move([x,low+height*.27*i/8])
 await settle(60)
 // Leave out samples under the HUD, and within 3 pixels of it: a button's border is brighter than any mouth.
 mouth=await page.evaluate(points=>points.filter(([x,y])=>[[0,0],[3,0],[-3,0],[0,3],[0,-3]]
   .every(([a,b])=>document.elementFromPoint(x+a,y+b)?.id==='canvas')),mouth)
 assert(mouth.length>200,'The mouth of the '+name+' is off screen')
 const views=[]
 for(const turn of [0,.3,-.6]){
   if(turn)await command('look',turn,0)
   await settle()
   views.push(await pixels(turn?undefined:'held-'+name.replaceAll(' ','-')+(touch?'-touch':'')))
 }
 await command('look',.3,0)
 // Just inside the lip a wide vase rightly shows a lit wall, so its depth has to be dark.
 const inside=views.flatMap(img=>mouth.filter(p=>p[2]<=.6).map(p=>light(at(img,p))))
 const brightest=Math.max(...inside)
 const behind=Math.min(gap(views[0],views[1],room),gap(views[0],views[2],room))
 assert(gap(upright,views[0],room)<2,'Tipping the vessel turned the camera')
 assert(brightest<70,'Something bright shows through the mouth of the '+name)
 assert(behind>10,'The room behind the '+name+' looks the same from both sides')
 await drag.up()
 await settle(60)
 assert(gap(upright,await pixels(),[...mouth,...room])<2,name+' did not return upright')
 // Look up and away from every surface, so the action is a put back and not a place.
 await command('look',0,-1)
 await page.waitForFunction(()=>document.querySelector('#action')?.textContent.endsWith('Put back'))
 await command('use')
 await command('look',0,1)
 await settle(60)
 assert(gap(start,await pixels(),[...spot,...mouth,...room])<1,name+' did not return to its place')
 // The same two turns without the vessel. A hole would have shown exactly this room.
 const empty=[]
 for(const turn of [.3,-.6]){
   await command('look',turn,0)
   await settle()
   empty.push(await pixels())
 }
 await command('look',.3,0)
 const same=p=>empty.every((img,i)=>gap(views[i+1],img,[p])<4)
 // The vessel itself is back on its table and may cover a few of these points.
 // Something else moved, a television for instance, or the vessel fills this close a view.
 const through=mouth.filter(same).length
 assert(through<mouth.length*.02,`The room shows through the mouth of the ${name}: ${through} of ${mouth.length} places`)
 // A moving background can hide a hole. Retry an inconclusive negative only.
 const steady=room.filter(same).length/room.length
 if(steady<=.75)return `${name} from ${frame.views[index][0]}: only ${Math.round(steady*100)}% of the room behind it stays the same between two looks, so a hole could not be told`
 console.log('W6',name,touch?'touch':'mouse','samples',mouth.length,'brightest inside',brightest.toFixed(1),'room change',behind.toFixed(1),'places that show the room',through)
}

async function touchDrag(page) {
 const cdp=await page.context().newCDPSession(page)
 const send=(type,p)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:p?[{x:p[0],y:p[1],id:9}]:[]})
 return {down:p=>send('touchStart',p),move:p=>send('touchMove',p),up:()=>send('touchEnd')}
}

const floorAt=p=>frame.rooms.find(r=>p[0]>=r.min[0]&&p[0]<=r.max[0]&&p[2]>=r.min[1]&&p[2]<=r.max[1])

await mkdir(shots,{recursive:true})
const server=await serve(join(build,'godot'),{base:'/tours/live/'})
const live=server.origin+'/tours/live/index.html'
const browser=await launch()
try {
 const errors=[]
 const frames=()=>page.evaluate(()=>new Promise(resolve=>{let n=6;function step(){if(--n)requestAnimationFrame(step);else resolve(true)}requestAnimationFrame(step)}))
 let page
 async function chooseRoom(label){
   if(await page.locator('#look-pad').isVisible()) await page.tap('#dock-toggle')
   else await page.click('#dock-toggle')
   await page.selectOption('#room',{label})
   if(await page.locator('#dock-panel').isVisible()) await page.keyboard.press('Escape')
 }
 const capture=name=>page.screenshot({path:join(shots,name+'.png')})
 async function load(options,vi=false){
   page=await browser.newPage(options)
   await page.addInitScript(keepCommand)
   page.on('pageerror',e=>errors.push(e.message))
   page.on('console',m=>{if(m.type()==='error')errors.push(m.text())})
   const ready=page.waitForEvent('console',{predicate:m=>m.text().includes('Imported ')&&m.text().includes('assemblies'),timeout:90000})
   const start=performance.now()
   if(vi){
     // Hold one download so even a cached local build has a visible loading phase.
     let resume
     const gate=new Promise(resolve=>{resume=resolve})
     await page.route('**/index.wasm',async route=>{await gate;await route.continue()})
     const target=new URL(live)
     target.searchParams.set('lang','vi')
     const response=await page.goto(target.href,{waitUntil:'domcontentloaded'})
     assert.doesNotMatch(await response.text(),/<img[^>]+status-splash/)
     await page.waitForSelector('#status svg#enfilade')
     if(photos.length)await page.locator('#tour-backdrop').evaluate(img=>img.decode())
     else assert.equal(await page.locator('#tour-backdrop').count(),0,'A backdrop without a photo')
     assert.equal(await page.locator('#status small').textContent(),frame.plan.status==='verified'?'Dựng 3D theo mặt bằng đã đối chiếu':'Dựng 3D theo mặt bằng ước tính','The loader must say how sure the plan is')
     assert.equal(await page.locator('[data-copy=opening]').textContent(),'Đang mở không gian 3D…')
     await page.waitForTimeout(600)
     await capture('loader-mobile-vi')
     resume()
   }else await page.goto(live)
   await ready
   await page.waitForSelector('#status',{state:'detached'})
   await page.waitForSelector('#dock-toggle')
   await frames()
   const version=await page.evaluate(()=>{
     const gl=document.querySelector('#canvas').getContext('webgl2')
     return gl.getParameter(gl.VERSION)
   })
   assert.match(version,/WebGL 2/)
   console.log(version,options.viewport,'ready after six frames (ms)',Math.round(performance.now()-start))
 }

 // ---------- Vietnamese, on a phone ----------
 await load(MOBILE,true)
 assert.deepEqual((await page.locator('.hud-tools .hud-lbl:visible').allTextContents()),['Bản đồ',...(photos.length?['Ảnh thật']:[]),'Hướng dẫn'])
 assert.equal(await page.locator('#dock-toggle .hud-cap').textContent(),'Điều khiển')
 assert.equal(await page.locator('#current-room').textContent(),labelOf(0).vi)
 assert.equal(await page.locator('#mira').isVisible(),false)
 assert.equal(await page.locator('.hud-pad:visible').count(),2)
 assert.doesNotMatch(await page.locator('#tour').textContent(),/\b(Controls|Map|Photos|Guide|Lights|Curtains|Time|Walk|Look|Living|Kitchen|Open|Jump|Night|Midday|Noon|Rooms|Bedroom|Close)\b/i)
 await capture('hud-mobile-vi')
  // Titles belong to the unit. Everything else is the HUD's own and must be translated.
 await page.tap('#dock-toggle')
 assert.deepEqual((await page.locator('#dock-panel .hud-cap:visible').allTextContents()).slice(0,HAS_CURTAINS?4:3),['Phòng','Đèn',...(HAS_CURTAINS?['Rèm']:[]),'Ánh sáng'])
 await frames()
 await page.waitForSelector('#hint',{state:'hidden'})
 await capture('hud-mobile-vi-open')
 await page.tap('#dock-toggle')
 await page.tap('#help')
 assert.equal(await page.locator('#guide-title').textContent(),'Hướng dẫn điều khiển')
 await page.tap('#guide-close')
 if(photos.length){
   await page.tap('#more')
   await page.locator('.hud-shot').first().tap()
   assert.equal(await page.locator('#viewer-cap').textContent(),photos[0].label_vi)
   assert.equal(await page.locator('#viewer-jump').textContent(),'Đứng tại đây trong 3D')
 }
 await page.close()
 pass('W9','Vietnamese loader, dock, guide'+(photos.length?' and gallery':''))

 // ---------- English, on a phone ----------
 await load(MOBILE)
 const before=await capture('mobile-start')
 const cdp=await page.context().newCDPSession(page)
 const send=(type,touchPoints)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints})
 await page.tap('#map')
 await page.waitForFunction(()=>document.querySelector('#player').style.left)
 const marker=()=>page.locator('#player').getAttribute('style')
 const initial=await marker()
 await send('touchStart',[{x:72,y:762,id:1}])
 await send('touchMove',[{x:72,y:712,id:1}])
 await frames()
 await send('touchEnd',[])
 await frames()
 assert.notEqual(await marker(),initial)
 await page.tap('#map')
 const walk=await capture('mobile-walk')
 assert(!walk.equals(before))
 await send('touchStart',[{x:300,y:470,id:2}])
 await send('touchMove',[{x:185,y:480,id:2}])
 await send('touchEnd',[])
 await frames()
 const after=await capture('mobile-turn')
 assert(!after.equals(walk))

 console.log('W2 the stick moves the marker, a drag turns the view')

 // ---------- things to use ----------
 const action=()=>page.locator('#action')
 const cue=async text=>page.waitForFunction(t=>document.querySelector('#action')?.textContent.endsWith(t),text)
 const command=(...a)=>page.evaluate(a=>window.tourCommand(...a),a)
 // From the listed views, look at each thing of a kind until the player offers it.
 async function offer(kind,texts){
   const tries=[]
   for(const [index,[,seat,target]] of frame.views.entries())for(const item of frame.interactions){
     if(item.kind!==kind)continue
     const eye=[seat[0],floorAt(seat).floor_y+1.57,seat[2]]
     const away=Math.hypot(item.at[0]-eye[0],item.at[2]-eye[2])
     if(away<2.6)tries.push({index,item,eye,target,away})
   }
   for(const {index,item,eye,target} of tries.sort((a,b)=>a.away-b.away)){
     const facing=to=>{const d=to.map((v,i)=>v-eye[i]);return [Math.atan2(-d[0],-d[2]),Math.asin(d[1]/Math.hypot(...d))]}
     for(const at of [target,item.at]){
       const from=facing(target),to=facing(at)
       await command('jump',index)
       await command('look',from[0]-to[0],from[1]-to[1])
       await frames()
       const shown=await action().isVisible()?await action().textContent():''
       const text=texts.find(t=>shown.endsWith(t))
       if(text)return {view:frame.views[index][0],text}
     }
   }
   throw new Error('No listed view offers "'+texts.join('" or "')+'"')
 }
 async function press(){if(await page.locator('#look-pad').isVisible())await action().tap();else await page.keyboard.press('f')}
 async function twice(kind,first,second,picture){
   if(!kinds.has(kind))return absent(kind,'this home has none')
   // Doors stand open or shut at the start, so either word may come first.
   const {view,text}=await offer(kind,kind==='door'?[first,second]:[first])
   if(text===second)[first,second]=[second,first]
   await press()
   await cue(second)
   await frames()
   if(picture)await capture(picture)
   await press()
   await cue(first)
   console.log('W6',`${first} and ${second.toLowerCase()}, from ${view}`)
 }
 await twice('tap','Start tap','Stop tap')
 await twice('lie','Lie down','Stand up')
 await twice('shower','Start shower','Stop shower','mobile-water')
 await twice('sit','Sit down','Stand up')

 // ---------- gallery ----------
 if(photos.length){
 await page.tap('#more')
 await page.waitForSelector('#frames img')
 const sources=await page.locator('#frames img').evaluateAll(imgs=>imgs.map(img=>img.getAttribute('src')))
 assert.deepEqual(sources,photos.map(photo=>photo.src))
 for(const src of sources){
   const response=await page.request.get(new URL(src,live).href)
   assert.equal(response.status(),200)
   const digest=createHash('sha256').update(await response.body()).digest('hex')
   assert.equal(src,'photos/'+digest+'.jpg')
 }
 await capture('mobile-photos')
 await page.locator('.hud-shot').first().tap()
 await page.locator('#viewer-img').evaluate(img=>img.decode())
 if(sources.length>1){
   await page.tap('#viewer-next')
   assert.equal(await page.locator('#viewer-img').getAttribute('src'),sources[1])
   await page.tap('#viewer-prev')
 }
 await page.tap('#viewer-jump')
 await page.waitForFunction(label=>document.querySelector('#room').selectedOptions[0].label===label,frame.view_labels[photos[0].view].en)
 await page.tap('#more')
 await page.locator('.hud-shot').first().tap()
 await page.keyboard.press('p')
 await page.waitForSelector('#guide')
 await page.keyboard.press('Escape')
 await page.waitForSelector('#guide',{state:'hidden'})
 assert.equal(await page.locator('#viewer').evaluate(el=>el.hidden),true)
 await page.tap('#more')
 await page.tap('#close')
 pass('P2',photos.length+' photos under their digest, opened, turned and entered')
 }else{
   assert.equal(await page.locator('#more').isVisible(),false,'A gallery button without a photo')
   assert.equal(await page.locator('#frames img').count(),0)
   absent('gallery','no photos.json entry')
 }
 const vessels=heldVessels()
 let vessel
 if(vessels.length){
   const missed=[]
   for(const one of vessels.slice(0,5)){
     const text=await checkHeldVessel(page,one,true,8000)
     if(!text){vessel=one;break}
     console.log('W6 skipped',text)
     missed.push(text)
   }
   assert(vessel,'No vessel within reach of a view could be picked up and checked. '+missed.join('; ')+'. Add a view 0.8 to 1.5 m in front of one, away from the television, with nothing between')
 }
 else absent('held vessel','no deep vessel stands within reach of a listed view')
 await page.close()

 // ---------- English, on a desktop ----------
 await load({viewport:{width:1024,height:640}})
 await capture('hud-desktop-en')
 await chooseRoom(labelOf(0).en)
 await page.click('#map')
 await frames()
 const pose=()=>page.locator('#player').evaluate(p=>[
   parseFloat(p.style.transform.split('(')[1]),p.style.left,p.style.top
 ])
 const hold=async key=>{
   await page.keyboard.down(key)
   await frames()
   await page.keyboard.up(key)
   await frames()
 }
 const start=await pose()
 await page.keyboard.press('p')
 await page.getByText('Controls Guide',{exact:true}).first().waitFor({state:'visible'})
 await page.locator('#guide').evaluate(el=>Promise.all(el.getAnimations({subtree:true}).map(a=>a.finished)))
 await capture('desktop-guide')
 await hold('ArrowLeft')
 await hold('w')
 await page.keyboard.press('Escape')
 await page.getByText('Controls Guide',{exact:true}).first().waitFor({state:'hidden'})
 await frames()
 assert.deepEqual(await pose(),start,'Camera moved while guide was open')
 await page.keyboard.press('m')
 assert.equal(await page.locator('#plan').isVisible(),false)
 await page.keyboard.press('m')
 assert.equal(await page.locator('#plan').isVisible(),true)
 await page.keyboard.press('p')
 await page.keyboard.press('p')
 await frames()
 await hold('ArrowLeft')
 const left=await pose()
 assert(left[0]<start[0])
 await hold('ArrowRight')
 const right=await pose()
 assert(right[0]>left[0])
 assert.deepEqual(right.slice(1),start.slice(1))
 for(const key of 'wasd'){
   await page.keyboard.press('1')
   await frames()
   const origin=await pose()
   await hold(key)
   assert.notDeepEqual((await pose()).slice(1),origin.slice(1),key+' did not move')
 }
 // Key-up goes to the dialog. Closing it must not resume the held inputs.
 await page.keyboard.down('w')
 await page.keyboard.down('ArrowLeft')
 await frames()
 await page.keyboard.press('p')
 await page.waitForSelector('#guide')
 await page.keyboard.up('w')
 await page.keyboard.up('ArrowLeft')
 await page.keyboard.press('Escape')
 await frames()
 const resumed=await pose()
 await frames()
 assert.deepEqual(await pose(),resumed,'Held keys stuck after closing the guide')
 await page.click('#map')
 pass('W2','sticks and keys walk and turn, and stop with the guide')
 await twice('door','Close door','Open door')
 await chooseRoom(labelOf(0).en)
 await frames()
 const shot=()=>page.screenshot()
 const level=await shot()
 await hold('ArrowUp')
 const up=await shot()
 await hold('ArrowDown')
 const down=await shot()
 assert(!up.equals(level) && !up.equals(down))
 assert.equal(await page.locator('#room').inputValue(),'0')
 const measure=async id=>{
   const png=await capture('desktop-'+id)
   const mean=await page.evaluate(async src=>{
     const img=new Image()
     img.src=src
     await img.decode()
     const ctx=document.createElement('canvas').getContext('2d')
     ctx.drawImage(img,img.width*.2,img.height*.2,img.width*.6,img.height*.6,0,0,64,64)
     const data=ctx.getImageData(0,0,64,64).data
     let total=0
     for(let i=0;i<data.length;i+=4)total+=data[i]+data[i+1]+data[i+2]
     return total/(64*64*3)
   },'data:image/png;base64,'+png.toString('base64'))
   console.log(id,'central mean RGB',mean.toFixed(1))
   return mean
 }
 // Leaving the balcony used to poison subsequent interiors with black pixels.
 const keys=[...frame.views.keys()].slice(0,9).map(i=>i+1)
 for(const key of [...keys,...keys.slice(0,3)]){
   const id=frame.views[key-1][0]
   await page.keyboard.press(String(key))
   await frames()
   assert.equal(await page.locator('#room option:checked').textContent(),frame.view_labels[id].en)
   const mean=await measure(id)
   assert(mean>12 && mean<245,id+' lost scene lighting')
 }
 // A room with lamps: the kitchen if a listed view stands in one.
 const lampRooms=new Set(frame.spots.map(p=>floorAt(p)?.id))
 const lamps=frame.views.map((v,i)=>[i,floorAt(v[1])]).filter(([,r])=>lampRooms.has(r?.id))
 const night=(lamps.find(([,r])=>r.kind==='kitchen')??lamps[0])[0]
 await page.evaluate(i=>window.tourCommand('jump',i),night)
 await page.keyboard.press('l')
 await frames()
 await page.keyboard.press('l')
 await frames()
 assert.equal(await page.locator('#time').getAttribute('data-period'),'3')
 const lit=await measure('night')
 await page.keyboard.press('e')
 await frames()
 assert.equal(await page.locator('#lights').getAttribute('aria-pressed'),'false')
 const dark=await measure('night-off')
 assert(lit>dark+5,'Baked lamp pools failed to switch off at night')
 await page.keyboard.press('e')
 await frames()
 assert.equal(await page.locator('#lights').getAttribute('aria-pressed'),'true')
 assert(await measure('night-restored')>dark+5,'Lamp pools failed to recover')
 pass('L6','the lamps go out and come back at night, seen from '+frame.views[night][0])
 await page.keyboard.press('l')
 if(vessel)assert.equal(await checkHeldVessel(page,vessel,false),undefined)
 if(vessel)pass('W6','held vessel checked with touch and mouse')
 assert.deepEqual(errors,[])
 pass('W1','no console error in three visits')
 console.log('LIVE_PASS',passed.length)
}finally{await browser.close();server.close()}
