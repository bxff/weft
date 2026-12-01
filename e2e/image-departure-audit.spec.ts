import { test, expect } from '@playwright/test'
import { useCloudMode } from './cloud-mode'
import { RmDocument } from '../packages/rm-format/src/index'
useCloudMode()
const url='/api/documents/88888888-8888-4888-a888-888888888888/pages/99999999-9999-4999-a999-999999999999/assets/ab1e0001-0000-4000-a000-0000000000ab.png'
for(const depart of ['stay','depart','failed']) test('native image '+depart,async({page})=>{
 const doc=crypto.randomUUID(), sheet=crypto.randomUUID()
 const destinationDoc=crypto.randomUUID(), destinationSheet=crypto.randomUUID()
 const to='/app/'+destinationDoc+'/'+destinationSheet
 const pairing = await page.request.post('/api/pair', { data: { label: 'image departure' } })
 expect(pairing.ok()).toBe(true)
 expect((await page.request.put('/api/documents', { headers: { 'x-device-token': (await pairing.json()).token },
  data: { documents: [
   { id: doc, name: 'Image departure', type: 'notebook', parent: '', pages: [{ id: sheet }] },
   { id: destinationDoc, name: 'Blank destination', type: 'notebook', parent: '', pages: [{ id: destinationSheet }] },
  ] },
 })).ok()).toBe(true)
 const base='/api/documents/'+doc+'/pages/'+sheet
 const from=base.replace('/api/documents','/app').replace('/pages','')
 const expectEmptyDestination = async () => {
  await expect(page).toHaveURL(new RegExp(to+'$'))
  await page.waitForFunction(target => {
   const controller = (window as any).__weftController
   return controller?.session && `/app/${controller.opts.docId}/${controller.opts.pageId}` === target
  }, to)
  await expect(page.getByTestId('sync-status')).toHaveText('synced')
  await expect(page.locator('.tl-image')).toHaveCount(0)
 }
 let commit!: (value:{status:number,url:string})=>void
 const uploaded=new Promise<{status:number,url:string}>(r=>commit=r)
 let release!:()=>void
 const wait=new Promise<void>(r=>release=r)
 // Install interception before the editor starts its setup requests.
 await page.route('**'+base+'/placement-assets/*',async route=>{
  if(route.request().method()!=='PUT') return route.continue()
  if(depart==='failed') {
   commit({status:413,url:route.request().url()})
   await wait
   return route.fulfill({status:413}).catch(()=>{})
  }
  const response=await route.fetch()
  commit({status:response.status(),url:response.url()})
  await wait
  await route.fulfill({response}).catch(()=>{})
 })
 await page.goto(from)
 await expect(page.getByTestId('sync-status')).toHaveText('synced')
 await page.evaluate(async()=>{
  const c=(window as any).__weftController
  await c.createLayer('Drop origin')
  await c.createLayer('Other layer')
  c.setActiveLayer(c.listLayers().find((l:any)=>l.label==='Drop origin').ref)
 })
 // Wait for the two setup layers so the image is the only write under test.
 await expect(page.getByTestId('sync-status')).toHaveText('synced')
 const original=await page.evaluateHandle(()=> (window as any).__weftController)
 const dataTransfer=await page.evaluateHandle(async u=>{
  const blob=await (await fetch(u)).blob()
  const dt=new DataTransfer()
  dt.items.add(new File([blob],'drop.png',{type:'image/png'}))
  return dt
 },url)
 await page.dispatchEvent('.tl-canvas','drop',{dataTransfer})
 try {
  const accepted=await uploaded
  if(depart!=='failed') {
   expect(accepted.status).toBe(200)
   expect((await page.request.get(accepted.url.replace('/placement-assets/', '/assets/'))).status()).toBe(200)
  }
  await original.evaluate((c:any)=>c.setActiveLayer(c.listLayers().find((l:any)=>l.label==='Other layer').ref))
  if(depart!=='stay'){
   await page.evaluate(h=>{ const a=document.createElement('a'); a.href=h; document.body.appendChild(a); a.click() },to)
   // The photo and its target are already durable; leaving need not wait for the upload.
   await expectEmptyDestination()
   await expect.poll(() => original.evaluate((c:any)=>c.disposed)).toBe(true)
  }
 } finally { release() }
 if(depart!=='stay') await page.goto(from)
 if(depart==='failed') {
  await expect(page.getByTestId('held-images')).toContainText('image save needs attention')
  await page.getByTestId('held-images').locator('summary').click()
  await expect(page.getByTestId('held-image')).toContainText('Not placed')
  await expect(page.getByRole('button', {name:'Download photo'})).toBeVisible()
  await expect(page.locator('.tl-image')).toHaveCount(0)
  return
 }
 await expect(page.getByTestId('sync-status')).toHaveText('synced')
 await expect.poll(async()=>{
  const res=await page.request.get(base+'/rm')
  if(res.status()!==200) return []
  const parsed=RmDocument.parse(new Uint8Array(await res.body()) as never)
  const layers=parsed.layers()
  return parsed.blocks.filter((b:any)=> b.type==='sceneImageItem' && b.deletedLength===0).map((b:any)=>layers.find(l=>l.nodeId.part1===b.parentId.part1 && l.nodeId.part2===b.parentId.part2)?.label)
 }).toEqual(['Drop origin'])
 await expect(page.locator('.tl-image')).toHaveCount(1)
})
