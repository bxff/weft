import { beforeAll, expect, test } from 'bun:test'
import { testDatabase } from '../../apps/cloud/test/postgres'
import { startCloud } from '../../apps/cloud/src/server'
import { RmDocument } from '../../packages/rm-format/src/index'
import { editPageText, parseTextPage } from '../../packages/sync-engine/src/page-text'
import { init, MemoryStorage, newNotebookKey, Notebook, EditSet } from './client'
import { collect, randomKey, unpack, withBlobs } from './stream'

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
const p = crypto.randomUUID(), q = crypto.randomUUID()
const blank = (id: string) => RmDocument.empty(id).serialize()
const sheet = (retired = false) => encode({fileType:'notebook', formatVersion:2, cPages:{pages:[
    {id:p,idx:{value:'aa'},...retired && {deleted:{value:1}}},
    {id:q,idx:{value:'bb'}},
]}})
function annotated(id: string, text: string) {
    const page = parseTextPage(blank(id))
    editPageText(parseTextPage(blank(id)),page,text,crypto.randomUUID())
    return page.serialize()
}

test('a checkpoint can split a two-page save after another device retires only the first page', async () => {
    await using db = await testDatabase()
    const app = await startCloud({ db: db.url, port: 0, testLocal: true })
    const profile = newNotebookKey('http://127.0.0.1:'+app.port)
    const {key} = await app.store.mintApiKey('owner','sheets')
    const open = (store = new MemoryStorage()) => Notebook.open(profile,async()=>key,store,undefined,'local')
    const one = await open(), disk = new MemoryStorage(), two = await open(disk)
    try {
        await one.main.commit(new Map([['content',sheet()],[p+'/ink',blank(p)],[q+'/ink',blank(q)]]))
        await two.main.pull()
        const remove = await one.main.edits(new Map([['content',sheet(true)]]))
        const removal = await one.main.append(()=>({batch:remove()}))
        const id = await two.main.commit(new Map([[p+'/ink',annotated(p,'first')],[q+'/ink',annotated(q,'second')]]))
        await two.main.commit(new Map([['metadata',encode({visibleName:'renamed'})]]))
        const summary = two.main.log.checkpoint(randomKey(),two.main.generation)
        const tag = JSON.parse(summary.info()).id
        const files = collect(summary.blobs())
        const manifest = files.get(tag)!
        files.delete(tag)
        await one.main.sync()
        const retirement = (await one.main.cache.saved()).find(s => s.commitment === removal)!
        expect(retirement.objects).toEqual([])
        for (const store of [disk,new MemoryStorage()]) {
            const ready = await open(store)
            await ready.main.cache.checkpoint(tag,manifest,files)
            await ready.main.cache.receive([retirement])
            ready.close()
            const offline = await Notebook.open(profile, async()=>{ throw Error('offline') },store,undefined,'local')
            try {
                const version = offline.main.version()
                expect((await offline.navigation(version)).pages).toEqual([q])
                expect(await offline.text(version,q)).toBe('second')
                expect((await offline.editorHistory(q)).removed).toEqual([{revision:id,page:p,number:1}])
            } finally { offline.close() }
            const fresh = await open(store)
            try {
                expect(fresh.main.log.reduced()).toBe(true)
                const held = await fresh.exchangeEditor()
                expect(held).toEqual([id])
                expect(fresh.main.log.reduced()).toBe(false)
                const preview = await fresh.editorHistory(q,held)
                expect(preview.separate).toEqual([])
                expect(preview.removed).toEqual([{ revision:id, page:p, number:1 }])
                expect(await fresh.text(id,p)).toBe('first')
                expect(await fresh.text(preview.parent,q)).toBe('second')
                expect(fresh.main.log.state_hash()).toBe(one.main.log.state_hash())
            } finally { fresh.close() }
        }
    } finally { one.close(); two.close(); await app.stop(); app.store.close() }
})

test('History groups one writer through 90 seconds and pins the next page across a late arrival', async () => {
    const key = newNotebookKey('http://127.0.0.1:1')
    const book = await Notebook.open(key,async()=>{ throw Error('offline') },new MemoryStorage(),undefined,'local')
    try {
        const log = book.main.log
        const save = (writer: string, seq: number, now: number, basis: string) => {
            const edits = new EditSet()
            if (!log.count()) edits.put('content',undefined,sheet())
            const path = p+'/ink'
            const prior = withBlobs(new Map(), b=>log.read(basis,path,b))
            edits.put(path,prior,annotated(p,writer+seq))
            const tx = unpack(log.prepare(JSON.stringify({
                seed:writer, seq, now, previous:[0,0], generation:book.main.generation, kind:'edit',
            }),edits,basis))
            return () => withBlobs(tx.objects??new Map(),b=>log.receive(JSON.stringify(tx.save),b))
        }
        const writer = randomKey()
        expect(save(writer,1,10,'')()).toBe(true)
        const late = save(randomKey(),1,100,'')
        for(let i=2;i<=31;i++) expect(save(writer,i,10+90_000*(i-1),'')()).toBe(true)
        expect(save(writer,32,11+90_000*31,'')()).toBe(true)
        expect(save(writer,33,2,'')()).toBe(true)
        const initial = await book.editorHistory(p)
        expect(initial.versions.length).toBe(30)
        expect(initial.groups.map(g=>[g.start,g.skew])).toEqual([[0,true],[1,false],[2,false]])
        const old = initial.earlier!().versions
        expect(old.length).toBe(33)
        expect(late()).toBe(true)
        expect(initial.earlier!().versions).toEqual(old)
        expect(book.pageVersions(initial.parent, p).map(row => row.id)).toEqual(old)
        const updated = await book.editorHistory(p)
        expect(updated.earlier!().versions.length).toBe(34)
        expect(book.pageVersions(updated.parent, p).map(row => row.id)).toEqual(updated.earlier!().versions)
    } finally { book.close() }
})
