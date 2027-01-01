import { expect, test } from 'bun:test'
import { Mat, b64Vecs } from 'tldraw'
import { RmDocument } from '@weft/rm-format'
import { OfflineSession, layerIdToRef, type OverlayDocument, type PageJournal } from '@weft/sync-engine'
import { applyOps } from '../../../../../packages/sync-engine/src/apply-ops'
import { StudioController } from './controller'
const authorUuid = 'c8050a7c-9999-4999-a999-000000000001'
const path = b64Vecs.encodePoints([{ x: 1, y: 1, z: 0.5 }, { x: 8, y: 8, z: 0.5 }])
const draw = (index: number) => ({
    id: 'shape:paste'+index, type:'draw', parentId:'page:one', x:index*10, y:0, rotation:0,index:'a'+(100+index),meta:{},
    props:{size:'m',fill:'none',dash:'solid',isComplete:true,segments:[{type:'free',path}]},
})
const controllerFor = (shapes: any[]) => {
    const doc = RmDocument.empty(authorUuid)
    const layer = layerIdToRef(doc,doc.defaultLayerId()!)
    let commits=0, result:any
    const states:string[]=[]
    const journal: PageJournal = {
        revision:'1',authorUuid,doc,overlay:{shapes:[]},
        async commit(parent,ops) {
            expect(parent).toBe('1');commits++
            const saved=RmDocument.parse(doc.serialize()),overlay:OverlayDocument={shapes:[]}
            const summary=applyOps(saved,overlay,ops,{authorUuid})
            result={revision:'2',doc:saved,overlay,...summary}
            return result
        }
    }
    const c=Object.assign(Object.create(StudioController.prototype),{
        session:new OfflineSession(journal,()=>{}),opts:{clientId:'local',notebook:{journal,status:(s:string)=>states.push(s)}},
        editor:{getShape:(id:string)=>shapes.find(s=>s.id===id),getCurrentPageId:()=> 'page:one',
            getSelectedShapes:()=>shapes,getEditingShapeId:()=>undefined,
            getShapePageTransform:(s:any)=>Mat.Translate(s.x,s.y),getCurrentPageShapesSorted:()=>shapes,
            store:{_flushHistory(){}},inputs:{getIsPointing:()=>false}},
        activeLayer:layer,pending:new Map(),issuedShapeVersions:new Map(),projectedShapeIds:new Set(),
        orderedInk:new Set(),overlayLayers:new Map(),reconcileToSessionState:()=>{},rebuildSceneWhenIdle:()=>{},
    })
    for(const shape of shapes)c.editOverlay(shape.id).projection='content'
    return {c,states,commits:()=>commits,result:()=>result}
}
test('fresh 22-stroke paste uses one existing completed-draw transaction with equivalent native geometry',async()=>{
    const fast=controllerFor(Array.from({length:22},(_,i)=>draw(i))),normal=controllerFor(Array.from({length:22},(_,i)=>draw(i)))
    expect(fast.c.commitCompletedDrawPaste(22,new Set())).toBe(true)
    await fast.c.flushing; await normal.c.flush()
    expect(fast.commits()).toBe(1);expect(normal.commits()).toBe(1)
    const native=(r:any)=>[...r.doc.tree().walk()].flatMap(([id,item]:any)=>item.kind==='line'?[{id,color:item.color,tool:item.tool,points:item.points,width:item.thicknessScale}]:[])
    expect(native(fast.result())).toEqual(native(normal.result()))
    expect(native(fast.result())).toHaveLength(22)
    expect(fast.result().overlay.shapes.map((s:any)=>({id:s.shapeId,rendered:s.rendered,props:s.props}))).toEqual(normal.result().overlay.shapes.map((s:any)=>({id:s.shapeId,rendered:s.rendered,props:s.props})))
    expect(fast.states).toContain('saving')
})
test('non-exact paste batches preserve the established deferred path',()=>{
    const cases:Array<(x:any,s:any[])=>void>=[
        (x)=>x.c.disposed=true,(x)=>x.c.flushing=Promise.resolve(),(x)=>x.c.drawStagePending=true,
        (x)=>x.c.editor.inputs.getIsPointing=()=>true,(x)=>x.c.editor.getEditingShapeId=()=> 'shape:editing',
        (x,s)=>s[0].parentId='shape:container',(x,s)=>s[0].type='image',
        (x,s)=>s[0].props.isComplete=false,(x,s)=>s[0].meta.rmBrush='native',
        (x,s)=>x.c.projectedShapeIds.add(s[0].id),(x)=>x.c.pending.set('shape:other',{kind:'delete'}),
        (x,s)=>x.c.pending.get(s[0].id).projection='drawing',
    ]
    for(const change of cases){
        const shapes=[draw(0),draw(1)],x=controllerFor(shapes);change(x,shapes)
        expect(x.c.commitCompletedDrawPaste(2,new Set())).toBe(false)
        expect(x.commits()).toBe(0)
    }
    const x=controllerFor([draw(0),draw(1)])
    expect(x.c.commitCompletedDrawPaste(1,new Set())).toBe(false)
    expect(x.c.commitCompletedDrawPaste(2,new Set(['shape:paste0']))).toBe(false)
})
