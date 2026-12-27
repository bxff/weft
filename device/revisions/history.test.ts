import { beforeAll, expect, test } from 'bun:test'
import { testDatabase } from '../../apps/cloud/test/postgres'
import { startCloud } from '../../apps/cloud/src/server'
import { RmDocument, crdtId, Pen, PenColor } from '../../packages/rm-format/src/index'
import { polylineToPoints } from '../../packages/rm-ink/src/points'
import { editPageText, pageText, parseTextPage } from '../../packages/sync-engine/src/page-text'
import type { Save } from './browser'
import { blankNotebook, init, MemoryStorage, newNotebookKey, Notebook, EditSet, ScriptSession } from './client'
import { collect, randomKey, Stream, unpack, withBlobs } from './stream'
import { Branches } from './branches'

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

test('equivalent restores share native record IDs even when one copy saw an unrelated mark', async () => {
    const profile = newNotebookKey('http://127.0.0.1:1')
    const open = (key = profile) => new Stream(key, {
        store: new MemoryStorage(), token: async () => { throw Error('offline') }, generation: 1,
    })
    const ink = p + '/ink'
    const accept = (s: Stream, save: Save) =>
        withBlobs(new Map(), b => s.log.receive(JSON.stringify(save),b))
    const write = (s: Stream, changes: EditSet, kind: string) => {
        const {save} = s.prepare(changes,kind)
        accept(s,save)
        return save
    }
    const put = async (s: Stream, files: [string,Uint8Array][]) =>
        write(s,(await s.edits(new Map(files)))(),'edit')
    const restore = (s: Stream, from: Save) =>
        write(s,withBlobs(new Map(), b => s.log.restore(from.commitment,p,b)),'restore')
    const read = async (s: Stream) => RmDocument.parse((await s.read(s.version(),ink))!)
    const stroke = async (s: Stream, x: number) => {
        const doc = await read(s)
        doc.appendLine({
            kind:'line', tool:Pen.MARKER_2, color:PenColor.BLACK, thicknessScale:2, startingLength:0,
            timestamp:crdtId(0,1), moveId:null,
            points:polylineToPoints([{x,y:0},{x:x+10,y:10}],{width:40}),
        },{authorUuid:crypto.randomUUID()})
        return put(s,[[ink,doc.serialize()]])
    }
    const marks = async (s: Stream) => (await read(s)).blocks.flatMap(block =>
        block.type === 'sceneLineItem' && block.line ? [block.line.points[0]!.x] : [])
    for (const kind of ['ink','text']) {
        const a = open(), b = open()
        try {
            const original = await put(a,[['content',sheet()],[ink,blank(p)],[q+'/ink',blank(q)]])
            const edit = async (value: string) => {
                const doc = parseTextPage((await a.read(a.version(),ink))!)
                editPageText(await read(a),doc,value,crypto.randomUUID())
                return put(a,[[ink,doc.serialize()]])
            }
            const first = kind === 'text' ? await edit('A') : await stroke(a,20)
            const target = kind === 'text' ? await edit('AB') : await stroke(a,44)
            const gone = restore(a,first)
            for (const save of [original,first,target,gone]) accept(b,save)
            // Only A has previously revived the second item. Both peers
            // will independently restore the first item for the first time.
            const partial = restore(a,target), blankA = restore(a,original), x = restore(a,target)
            const blankB = restore(b,original), y = restore(b,target)
            for (const packet of [x,blankA,partial,x]) accept(b,packet)
            for (const packet of [blankB,y]) accept(a,packet)
            for (const s of [a,b]) {
                if (kind === 'text') expect(pageText(await read(s))).toBe('AB')
                else expect(await marks(s)).toEqual([20,44])
                expect(s.log.pending()).toHaveLength(0)
            }
            expect(a.log.state_hash()).toBe(b.log.state_hash())
        } finally { a.close(); b.close() }
    }
    // Both browsers edit the same native run. One erases the whole
    // word, the other keeps part of it. The replacement origins must agree.
    for (const [full, retained] of [['ABC','A'], ['X🌱Z','X'], ['A\nB','A'], ['A\uFEFFB','A\uFEFF'], ['A\uFEFFB','B']] as const) {
        const a = open(), b = open()
        try {
            const original = await put(a,[['content',sheet()],[ink,blank(p)],[q+'/ink',blank(q)]])
            const target = await put(a,[[ink,annotated(p,full)]])
            for (const save of [original,target]) accept(b,save)
            const shorten = async (s: Stream, value: string) => {
                const doc = parseTextPage((await s.read(s.version(),ink))!)
                editPageText(await read(s),doc,value,crypto.randomUUID())
                return put(s,[[ink,doc.serialize()]])
            }
            const blanked = await shorten(a,''), shortened = await shorten(b,retained)
            const x = restore(a,target), y = restore(b,target)
            for (const save of [shortened,y]) accept(a,save)
            for (const save of [x,blanked,x]) accept(b,save)
            for (const s of [a,b]) {
                expect(pageText(await read(s))).toBe(full)
                expect(s.log.pending()).toHaveLength(0)
                expect(s.log.separate()).toHaveLength(0)
            }
            expect(a.log.state_hash()).toBe(b.log.state_hash())
        } finally { a.close(); b.close() }
    }
    for (const [prefix, value] of [['A','AB'], ['X🌱','X🌱Z'], ['Z','Z🌱B']] as const) {
        const a = open(), b = open()
        try {
            const original = await put(a,[['content',sheet()],[ink,blank(p)],[q+'/ink',blank(q)]])
            const first = await put(a,[[ink,annotated(p,prefix)]])
            const doc = parseTextPage((await a.read(a.version(),ink))!)
            editPageText(await read(a),doc,value,crypto.randomUUID())
            const target = await put(a,[[ink,doc.serialize()]])
            const gone = restore(a,first)
            for (const save of [original,first,target,gone]) accept(b,save)
            const blanked = restore(a,original)
            const x = restore(a,target), y = restore(b,target)
            accept(a,y)
            for (const save of [x,blanked,x]) accept(b,save)
            for (const s of [a,b]) {
                expect(pageText(await read(s))).toBe(value)
                expect(s.log.pending()).toHaveLength(0)
                expect(s.log.separate()).toHaveLength(0)
            }
            expect(a.log.state_hash()).toBe(b.log.state_hash())
        } finally { a.close(); b.close() }
    }
    for (const textFirst of [false,true]) {
        const a = open(), b = open()
        try {
            const original = await put(a,[['content',sheet()],[ink,blank(p)],[q+'/ink',blank(q)]])
            const first = textFirst ? await put(a,[[ink,annotated(p,'A🌱B')]]) : await stroke(a,20)
            const doc = parseTextPage((await a.read(a.version(),ink))!)
            if (!textFirst) editPageText(await read(a),doc,'A🌱B',crypto.randomUUID())
            const second = textFirst ? await stroke(a,20) : await put(a,[[ink,doc.serialize()]])
            const target = await stroke(a,44)
            // Either the text or the first line survives on just one copy.
            const gone = restore(a,first)
            for (const save of [original,first,second,target,gone]) accept(b,save)
            const blanked = restore(a,original)
            const x = restore(a,target), y = restore(b,target)
            accept(a,y)
            for (const save of [x,blanked,x]) accept(b,save)
            for (const s of [a,b]) {
                expect(await marks(s)).toEqual([20,44])
                expect(pageText(await read(s))).toBe('A🌱B')
                expect(s.log.pending()).toHaveLength(0)
            }
            expect(a.log.state_hash()).toBe(b.log.state_hash())
        } finally { a.close(); b.close() }
    }
    for (const eraseFirst of [false,true]) {
        const a = open(), b = open(), other = open()
        try {
            const original = await put(a,[['content',sheet()],[ink,blank(p)],[q+'/ink',blank(q)]])
            const first = await stroke(a,20), target = await stroke(a,44)
            const gone = restore(a,first)
            for (const s of [b,other]) for (const save of [original,first,target,gone]) accept(s,save)
            // One copy still has the first line. The other must recreate both.
            const blanked = restore(a,original)
            const x = restore(a,target), y = restore(b,target)
            const erased = eraseFirst && restore(a,original)
            const incoming = await stroke(other,70)
            for (const s of [a,b]) expect(await marks(s)).toEqual(s === a && erased ? [] : [20,44])
            accept(a,y)
            if (erased) accept(b,erased)
            for (const save of [x,blanked,x]) accept(b,save)
            for (const s of [a,b]) {
                expect(await marks(s)).toEqual(eraseFirst ? [] : [20,44])
                accept(s,incoming)
                expect((await marks(s)).sort((a,b)=>a-b)).toEqual(eraseFirst ? [70] : [20,44,70])
                expect(s.log.pending()).toHaveLength(0)
                expect(s.log.separate()).toHaveLength(0)
            }
            expect(a.log.state_hash()).toBe(b.log.state_hash())
        } finally { a.close(); b.close(); other.close() }
    }
    for (const eraseFirst of [false,true]) {
        const a = open(), b = open()
        try {
            const original = await put(a,[['content',sheet()],[ink,blank(p)],[q+'/ink',blank(q)]])
            const text = await put(a,[[ink,annotated(p,'A🌱B')]])
            const one = await stroke(a,20), two = await stroke(a,20), target = await stroke(a,44)
            const gone = restore(a,original)
            for (const save of [original,text,one,two,target,gone]) accept(b,save)
            const extra = await stroke(a,90)
            const x = restore(a,target), y = restore(b,target)
            const erased = eraseFirst && restore(a,original)
            accept(a,y)
            if (erased) accept(b,erased)
            for (const save of [x,extra,x]) accept(b,save)
            expect(a.log.state_hash()).toBe(b.log.state_hash())
            for (const s of [a,b]) {
                expect(await marks(s)).toEqual(eraseFirst ? [] : [20,20,44])
                expect(pageText(await read(s))).toBe(eraseFirst ? '' : 'A🌱B')
            }
            if (!eraseFirst) accept(b,restore(a,original))
            accept(a,restore(b,target))
            expect(await marks(a)).toEqual([20,20,44])
            expect(a.log.state_hash()).toBe(b.log.state_hash())
        } finally { a.close(); b.close() }
    }
})

test('stale text and layout edits cannot follow a reused page ID into its replacement', async () => {
    for (const kind of ['ink', 'catalogue', 'both', 'unchanged']) {
        const profile = newNotebookKey('http://127.0.0.1:1')
        const book = await Notebook.open(profile, async () => { throw Error('offline') },
            new MemoryStorage(), undefined, 'local', {generation:1})
        // The local log already contains every save the next pull would see.
        book.pull = async () => {}
        book.publish = async id => id
        try {
            const write = async (files: [string, Uint8Array | null][]) => {
                const edits = await book.main.edits(new Map(files))
                return book.main.append(() => ({batch: edits()}))
            }
            const first = await write([['content',sheet()],[p+'/ink',blank(p)],[q+'/ink',blank(q)]])
            const pin = (await book.editorPage(p)).revision
            const drop = kind === 'ink' || kind === 'both'
            const retire = kind === 'catalogue' || kind === 'both'
            if (drop || retire) {
                const files: [string, Uint8Array | null][] = []
                if (drop) files.push([p+'/ink',null])
                if (retire) files.push(['content',sheet(true)])
                await write(files)
            }
            const files: [string, Uint8Array][] = [[p+'/ink',annotated(p,'replacement')]]
            if (retire) files.push(['content',sheet()])
            if (kind === 'unchanged') files.push(['page-'+p+'/name',new TextEncoder().encode('Peer')])
            await write(files)
            const current = book.main.version(), pending = await book.pending()
            expect(await book.text(current,p)).toBe('replacement')
            if (kind === 'unchanged') {
                const named = await book.renamePage(pin,p,'Local')
                expect((await book.pageNames(named))[p]).toBe('Local')
                const {text} = await book.updateText(pin,p,'offline')
                expect(text).toContain('replacement')
                expect(text).toContain('offline')
                continue
            }
            for (const version of [pin,first])
                await expect(book.updateText(version,p,'offline')).rejects.toMatchObject({status:409})
            await expect(book.renamePage(pin,p,'Wrong page')).rejects.toThrow('Page changed')
            await expect(book.setTemplate(pin,p,'Grid')).rejects.toThrow('Page changed')
            await expect(book.saveOrder(pin,[q,p])).rejects.toThrow('Page changed')
            await expect(book.saveOrder(pin,[q],{retire:p})).rejects.toThrow('Page changed')
            expect(book.main.version()).toBe(current)
            expect(await book.pending()).toEqual(pending)
            expect((await book.updateText(pin,q,'still here')).text).toBe('still here')
        } finally { book.close() }
    }
})

test('queued layout edits stay with the retired sheet in either delivery order', async () => {
    const profile = newNotebookKey('http://127.0.0.1:1')
    const open = () => Notebook.open(profile, async () => { throw Error('offline') },
        new MemoryStorage(), undefined, 'local', {generation:1})
    const deliver = (book: Notebook, saves: Save[]) => {
        for (const save of saves)
            withBlobs(new Map(), b => book.main.log.receive(JSON.stringify(save), b))
    }
    const start = await open()
    const first = await start.stage(profile.library,'new',blankNotebook(crypto.randomUUID(),'Layout','',p))
    await start.saveOrder(first,[p,q],{add:q})
    const root = await start.main.cache.pending()
    start.close()
    for (const mode of ['ink','catalogue','both']) {
        const peer = await open()
        deliver(peer,root)
        const content = JSON.parse(new TextDecoder().decode(await peer.read(peer.main.version(),'content')))
        const entry = content.cPages.pages.find((v: {id: string}) => v.id === p)
        for (const retired of [true,false]) {
            const files = new Map<string,Uint8Array|null>()
            if (mode !== 'ink') {
                entry.deleted = {value:retired ? 1 : 0, timestamp:retired ? '1:50' : '1:51'}
                files.set('content',encode(content))
            }
            if (!retired || mode !== 'catalogue') files.set(p+'/ink',retired ? null : annotated(p,'replacement'))
            const edits = await peer.main.edits(files)
            await peer.main.append(() => ({batch:edits()}))
        }
        const replacement = await peer.main.cache.pending()
        peer.close()
        for (const edit of ['ink','name','template','move','retire']) {
            const local = await open(), reverse = await open(), resumed = await open()
            try {
                deliver(local,root)
                const pin = (await local.editorPage(p)).revision, base = local.main.version()
                const id = edit === 'ink' ? await local.saveText(pin,p,'queued')
                    : edit === 'name' ? await local.renamePage(pin,p,'Old name')
                    : edit === 'template' ? await local.setTemplate(pin,p,'Grid')
                    : edit === 'move' ? await local.saveOrder(pin,[q,p])
                    : await local.saveOrder(pin,[q],{retire:p})
                // The next template may rely on the previous save's native author slot.
                await local.setTemplate(id,q,'Lines')
                const mine = await local.main.cache.pending(), early = local.main.version()
                await local.pageNames(local.main.version())
                deliver(local,replacement)
                deliver(reverse,[...root,...replacement,...mine].reverse())
                const snapshot = local.main.log.checkpoint(randomKey(),local.main.generation)
                const tag = JSON.parse(snapshot.info()).id, contents = snapshot.blobs()
                try { resumed.main.log.resume(tag,contents) }
                finally { contents.free() }
                for (const book of [local,reverse,resumed]) {
                    const tip = book.main.version()
                    expect(book.main.log.state_hash()).toBe(local.main.log.state_hash())
                    expect(book.main.log.separate()).toEqual([id])
                    expect(await book.pages(tip)).toEqual([p,q])
                    expect((await book.pageNames(tip))[p]).toBeUndefined()
                    expect((await book.editorPage(p,tip)).template).toBe('Blank')
                    expect((await book.editorPage(q,tip)).template).toBe('Lines')
                    expect(await book.text(tip,p)).toBe('replacement')
                    expect((await book.editorHistory(p)).separate).toEqual([id])
                    expect((await book.editorHistory(q)).separate).toEqual([])
                }
                const draft = () => Notebook.open(newNotebookKey(profile.relay),async () => { throw Error('offline') },
                    new MemoryStorage(), undefined, 'local', {generation:1})
                const inherited = await draft()
                try {
                    // An earlier fork already contains the now-separated edit.
                    deliver(inherited,[inherited.main.prepare(local.main.log.fork(early),'branch').save])
                    inherited.main.log.link(local.main.log)
                    const change = new EditSet()
                    try {
                        expect(() => withBlobs(new Map(), b => inherited.main.log.include(
                            change,local.main.log,local.main.version(),false,b
                        ))).toThrow('Review the previously published page layout')
                    } finally { change.free() }
                } finally { inherited.close() }
                const branch = await draft()
                try {
                    const fork = branch.main.prepare(local.main.log.fork(base),'branch')
                    deliver(branch,[fork.save])
                    branch.main.log.link(local.main.log)
                    for (let i=0; i<2; i++) {
                        const change = new EditSet()
                        withBlobs(new Map(), b => branch.main.log.include(change,local.main.log,local.main.version(),false,b))
                        if (i) {
                            expect(change.is_empty()).toBe(true)
                            change.free()
                        } else deliver(branch,[branch.main.prepare(change,'update').save])
                    }
                    const tip = branch.main.version()
                    expect(branch.main.log.same_page_lifetime(local.main.log,p)).toBe(true)
                    expect(await branch.pages(tip)).toEqual([p,q])
                    expect((await branch.pageNames(tip))[p]).toBeUndefined()
                    expect((await branch.editorPage(p,tip)).template).toBe('Blank')
                    expect((await branch.editorPage(q,tip)).template).toBe('Lines')
                    expect(await branch.text(tip,p)).toBe('replacement')
                } finally { branch.close() }
            } finally { local.close(); reverse.close(); resumed.close() }
        }
    }
})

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
                if (store !== disk) {
                    // Simulate a checkpoint that needs the older import markers.
                    // The complete signed versions remain browsable without a token.
                    const log = offline.main.log
                    const previous = log.history_needs_originals
                    log.history_needs_originals = () => true
                    try {
                        const cached = await offline.editorHistory(q, [], undefined, 'local')
                        expect(cached.removed).toEqual([{revision:id,page:p,number:1}])
                        expect(cached.versions.length).toBeGreaterThan(0)
                        expect(log.reduced()).toBe(true)
                        await expect(offline.editorHistory(q)).rejects.toThrow('offline')
                    } finally { log.history_needs_originals = previous }
                }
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

test('an offline draft reopens with pending edits after Main resumes a checkpoint', async () => {
    const profile = newNotebookKey('http://127.0.0.1:1')
    const disk = new MemoryStorage()
    let requests = 0
    const token = async () => { requests++; throw Error('Offline') }
    const open = () => Notebook.open(profile, token, disk, undefined, 'local')
    const owner = await open()
    const key = newNotebookKey(profile.relay)
    const draft = new Stream(key, { store: disk, token, lineage: owner.main })
    const cache = async (stream: Stream, batch: EditSet, kind = 'edit') => {
        const tx = stream.prepare(batch, kind)
        await stream.cache.receive([tx.save], tx.objects)
        await stream.local()
    }
    const label = 'page-' + p + '/name'
    try {
        const initial = new EditSet()
        initial.put('content', undefined, sheet())
        initial.put(p+'/ink', undefined, blank(crypto.randomUUID()))
        await cache(owner.main, initial)
        const version = owner.main.version()
        await cache(draft, owner.main.log.fork(version), 'branch')
        draft.log.link(owner.main.log)
        const entry = new EditSet()
        entry.put('branch/' + draft.scope, undefined, encode({
            stream: draft.scope, key: key.key, base: owner.main.pin(version), name: 'Draft',
        }))
        await cache((await owner.branchLog()).catalogue, entry)
        const local = await draft.edits(new Map([[label, new TextEncoder().encode('Offline')]]))
        await draft.append(() => ({ batch: local() }))
        const later = new EditSet()
        later.put(label, undefined, new TextEncoder().encode('Later on Main'))
        await cache(owner.main, later)
        const cp = owner.main.log.checkpoint(randomKey(), owner.main.generation)
        const id = JSON.parse(cp.info()).id, parts = collect(cp.blobs()), manifest = parts.get(id)!
        parts.delete(id)
        await owner.main.cache.checkpoint(id, manifest, parts)
    } finally { draft.close(); owner.close() }
    for (const evicted of [false, true]) {
        if (evicted) {
            for (const file of await disk.keys('v3/' + profile.library + '/save/')) await disk.delete(file)
        }
        const book = await open()
        try {
            expect(book.main.log.reduced()).toBe(true)
            const log = await book.branchLog(), branches = new Branches(log)
            if (evicted) await expect(branches.switch(key.library, true)).rejects.toThrow('Reconnect')
            else {
                await branches.switch(key.library, true)
                expect(await book.pending()).toHaveLength(1)
                expect(new TextDecoder().decode(await log.current.read(log.current.version(), label))).toBe('Offline')
            }
            expect(requests).toBe(0)
        } finally { book.close() }
    }
})

test('conditional writes survive gaps and restored counters without publishing rejected changes', async () => {
    const key = newNotebookKey('http://127.0.0.1:1')
    const disk = new MemoryStorage()
    const open = () => Notebook.open(key, async () => { throw Error('offline') }, disk, undefined, 'local')
    const a = await open(), b = await open()
    try {
        const save = async (book: Notebook) => {
            const changes = new EditSet()
            changes.put('content', undefined, sheet())
            return book.main.propose(changes, 'edit', '')
        }
        const writerKey = 'v3/' + key.library + '/writer'
        const first = await save(a)
        const one = (await disk.get(writerKey))!
        const [second, rejected] = await Promise.all([save(b), save(a)])
        const last = await save(b)
        const writer = first.save.writer
        expect([first, second, rejected, last].map(x => x.save.writer)).toEqual(Array(4).fill(writer))
        expect([first, second, rejected, last].map(x => x.save.seq)).toEqual([1,2,3,4])
        expect(await a.main.cache.pending()).toEqual([])
        expect(await b.main.cache.saved()).toEqual([])
        for (const tx of [last, second, first])
            withBlobs(tx.objects ?? new Map(), blobs => a.main.log.receive(JSON.stringify(tx.save), blobs))
        expect(JSON.parse(a.main.log.have())).toEqual([{writer, ranges:[[1,2],[4,4]]}])
        await disk.set(writerKey, one)
        const recovered = await save(a)
        expect(recovered.save.writer).not.toBe(writer)
        expect(recovered.save.seq).toBe(1)
        expect(await a.main.cache.pending()).toEqual([])
        expect(a.main.log.count()).toBe(3)
    } finally { a.close(); b.close() }
})

test('a script switching notebooks releases page data but retains writer and native positions', async () => {
    const key = newNotebookKey('http://127.0.0.1:1')
    const client = new ScriptSession()
    const write = (id: string) => client.use(id, async disk => {
        const book = await Notebook.open(key, async () => { throw Error('offline') }, disk, undefined, 'local')
        try {
            expect(await disk.get('large-body')).toBeNull()
            await disk.set('large-body', new Uint8Array(512))
            const author = await book.main.cache.author()
            const edits = new EditSet()
            edits.put('content', undefined, sheet())
            const { save } = await book.main.propose(edits, 'edit', '')
            return [author, save.writer, save.seq] as const
        } finally { book.close() }
    })
    const [author, writer] = await write(p)
    expect(await write(q)).toEqual([author, writer, 2])
    expect(await write(p)).toEqual([author, writer, 3])
    expect(await write('new')).toEqual([author, writer, 4])
    expect(await write('new')).toEqual([author, writer, 5])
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

test('PDF replay hands the selected verified file to the first read once and checkpoints its references', async () => {
    await using db = await testDatabase()
    const previous = process.env.WEFT_PASSWORD
    const clerk = process.env.CLERK_SECRET_KEY
    const password = crypto.randomUUID()
    process.env.WEFT_PASSWORD = password
    delete process.env.CLERK_SECRET_KEY
    const app = await startCloud({ db: db.url, port: 0, testLocal: true }).finally(() => {
        if (previous === undefined) delete process.env.WEFT_PASSWORD
        else process.env.WEFT_PASSWORD = previous
        if (clerk !== undefined) process.env.CLERK_SECRET_KEY = clerk
    })
    const url = 'http://127.0.0.1:' + app.port
    const profile = newNotebookKey(url)
    const login = await fetch(url + '/api/login', { method: 'POST', body: JSON.stringify({ password }) })
    const { token: key } = await login.json()
    const disk = new MemoryStorage()
    const open = () => Notebook.open(profile, async () => key, disk, undefined, { pdf: 'local' })
    const owner = await Notebook.open(profile, async () => key, new MemoryStorage())
    const source = new Uint8Array((4 << 20) + 2).fill(65)
    source.set(encode('%PDF-1.7'))
    try {
        await owner.main.commit(new Map([['pdf', source]]))
        const imported = await Notebook.open(profile, async () => key, disk, undefined, { pdf: 'online' })
        try {
            const stream = imported.main
            const tip = stream.version()
            const read = stream.cache.object.bind(stream.cache)
            let visits = 0
            stream.cache.object = id => { visits++; return read(id) }
            expect(await stream.read(tip, 'pdf')).toEqual(source)
            expect(visits).toBe(0)
            expect(await stream.read(tip, 'pdf')).toEqual(source)
            expect(visits).toBe(2)
            await stream.checkpoint()
            const checkpoints = await stream.cache.checkpoints()
            expect(checkpoints).toHaveLength(1)
            const manifest = (await stream.cache.checkpointObject(checkpoints[0]!))!
            const refs = stream.log.checkpoint_objects(checkpoints[0]!, manifest)
            expect(refs.some(id => stream.log.read_objects(tip, 'pdf').includes(id))).toBe(false)
        } finally { imported.close() }
        const resumed = await open()
        try {
            expect(resumed.main.log.reduced()).toBe(true)
            expect(await resumed.main.read(resumed.main.version(), 'pdf')).toEqual(source)
        } finally { resumed.close() }
    } finally { owner.close(); await app.stop(); app.store.close() }
}, 60_000)

test('only editor maintenance opens historical backup objects, even from a local checkpoint', async () => {
    const profile = newNotebookKey('http://127.0.0.1:1')
    const doc = crypto.randomUUID()
    const text = new TextEncoder()
    const path = text.encode(doc+'/'+p+'.rm.clean')
    const data = new Uint8Array(await Bun.file(new URL('../../fixtures/ferrari-poc-append-history.rm', import.meta.url)).arrayBuffer())
    const raw = new Uint8Array(37+path.length+data.length)
    raw[0] = 1
    new DataView(raw.buffer).setUint32(1,path.length,true)
    raw.set(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),5)
    raw.set(path,37)
    raw.set(data,37+path.length)
    const key='native/'+Buffer.from(await crypto.subtle.digest('SHA-256',path)).toString('hex')
    const open = (editor: boolean) => new Stream(profile, {
        editor,store: new MemoryStorage(), token: async () => { throw Error('offline') }, generation: 1,
    })
    const owner=open(true)
    try {
        const make=await owner.edits(new Map([
            ['document',text.encode(doc)],['content',sheet()],[p+'/ink',blank(p)],[key,raw],
        ]))
        const packet=owner.prepare(make(),'edit')
        withBlobs(packet.objects!,b=>owner.log.receive(JSON.stringify(packet.save),b))
        expect(owner.log.pending()).toEqual([])
        const cp=owner.log.checkpoint(randomKey(),1)
        const id=JSON.parse(cp.info()).id, parts=collect(cp.blobs()), manifest=parts.get(id)!
        parts.delete(id)
        for (const editor of [false,true]) {
            const stream=open(editor)
            try {
                await stream.cache.checkpoint(id,manifest,parts)
                const get=stream.objects.bind(stream)
                let asks=0
                const paused=Promise.withResolvers<void>()
                stream.objects=async (...args)=>{
                    if (args[0].some(k=>packet.objects!.has(k))) {
                        asks++
                        expect(args[2]).toBe(false)
                        expect(args[5]).toBe(true)
                        await paused.promise
                        return new Map(packet.objects!)
                    }
                    return get(...args)
                }
                await stream.local()
                expect(stream.log.reduced()).toBe(true)
                expect(stream.log.pending()).toEqual([key])
                expect(asks).toBe(0)
                stream.maintain()
                await Bun.sleep(1350)
                expect(asks).toBe(editor?1:0)
                // An optional proof must not serialize foreground reads.
                expect(await stream.read('',p+'/ink')).toBeDefined()
                paused.resolve()
                for(let i=0;editor && i<80 && stream.log.pending().length;i++) await Bun.sleep(10)
                expect(stream.log.pending()).toEqual(editor?[]:[key])
                expect(stream.log.state_hash()).toBe(owner.log.state_hash())
            } finally {stream.close()}
        }
    } finally {owner.close()}
},15_000)

test('a PDF decoded during opening cannot substitute a different revision or survive a rejected save', async () => {
    const profile = newNotebookKey('http://127.0.0.1:1')
    const stream = new Stream(profile, { store: new MemoryStorage(), token: async () => { throw Error('offline') }, generation: 1 })
    try {
        const add = async (byte: number) => {
            const contents = new Uint8Array(64 << 10).fill(byte)
            const edit = await stream.edits(new Map([['pdf', contents]]))
            const packet = stream.prepare(edit(), 'edit')
            const receive = (objects: ReadonlyMap<string, Uint8Array>) =>
                withBlobs(objects, b => stream.log.receive_for_pdf(JSON.stringify(packet.save), b))
            expect(() => receive(new Map())).toThrow()
            expect(stream.log.take_pdf(stream.version())).toBeUndefined()
            expect(receive(packet.objects!)).toBe(true)
            for (const [id, bytes] of packet.objects!) await stream.cache.cache(id, bytes)
            return stream.version()
        }
        const first = await add(1)
        expect(stream.log.take_pdf(first)?.[0]).toBe(1)
        const second = await add(2)
        expect(stream.log.take_pdf(first)).toBeUndefined()
        expect((await stream.read(first, 'pdf'))?.[0]).toBe(1)
        expect((await stream.read(second, 'pdf'))?.[0]).toBe(2)
    } finally { stream.close() }
})

function offlineReaders() {
    const profile = newNotebookKey('http://127.0.0.1:1')
    return () => new Stream(profile, {
        store: new MemoryStorage(), generation: 1,
        token: async () => { throw Error('offline') },
    })
}

// A content address can be shared by keys with different interpretations.
// The PDF fast path must never swallow a native column needed by a later save.
test('opening a PDF and an old page that reuse one object works in either order', async () => {
    const open = offlineReaders()
    const ink = p + '/ink'
    const text = 'A🌱B' + 'z'.repeat(36_000)
    const doc = parseTextPage(annotated(p, 'A'))
    const row = doc.rootTextBlock!.textItems[0]!
    row.value = text
    // An early writer counted the supplementary character as one native clock.
    const { part1: author, part2: start } = row.itemId
    const next = start + [...text].length
    doc.rootTextBlock!.textItems.push({
        ...row, itemId: crdtId(author, next), leftId: crdtId(author, next - 1), value: 'X',
    })
    const raw = doc.serialize()
    for (const [a, b] of [['pdf', ink], [ink, 'pdf']] as const) {
        const authoring = open()
        try {
            const write = async (key: string) => {
                const change = await authoring.edits(new Map([[key, raw]]))
                return authoring.prepare(change(), 'edit')
            }
            const first = await write(a)
            const objects = new Map(first.objects)
            withBlobs(objects, b => authoring.log.receive(JSON.stringify(first.save), b))
            const second = await write(b)
            for (const [id, bytes] of second.objects!) objects.set(id, bytes)
            expect(first.save.objects.some(id => second.save.objects.includes(id))).toBe(true)
            for (const order of [[first, second], [second, first]]) {
                const reader = open(), resumed = open()
                try {
                    for (const packet of order) {
                        expect(withBlobs(objects, b => reader.log.receive_for_pdf(JSON.stringify(packet.save), b))).toBe(true)
                    }
                    const checkpoint = reader.log.checkpoint(randomKey(), reader.generation)
                    const id = JSON.parse(checkpoint.info()).id, blobs = checkpoint.blobs()
                    try { resumed.log.resume(id, blobs, reader.log.have()) }
                    finally { blobs.free() }
                    expect(resumed.log.state_hash()).toBe(reader.log.state_hash())
                    for (const current of [reader, resumed]) {
                        const tip = current.version()
                        expect(current.log.pending()).toEqual([])
                        expect(current.log.take_pdf(tip)).toBeUndefined()
                        expect(withBlobs(objects, b => current.log.read(tip, ink, b))).toEqual(raw)
                        expect(withBlobs(objects, b => current.log.read(tip, 'pdf', b))).toEqual(raw)
                    }
                } finally { reader.close(); resumed.close() }
            }
        } finally { authoring.close() }
    }
})

test('a missing attachment discards an already verified PDF until the entire save arrives', async () => {
    const open = offlineReaders()
    const sender = open(), ordinary = open(), opening = open()
    try {
        const pdf = new Uint8Array(64 << 10).fill(1)
        // Keys are checked in lexical order. Withhold the last attachment only.
        const changes = await sender.edits(new Map([['pdf', pdf], ['z-asset', new Uint8Array(pdf.length).fill(2)]]))
        const packet = sender.prepare(changes(), 'edit'), save = JSON.stringify(packet.save)
        withBlobs(packet.objects!, b => sender.log.receive(save, b))
        const [last] = sender.log.read_objects(sender.version(), 'z-asset')
        const incomplete = new Map(packet.objects)
        expect(incomplete.delete(last!)).toBe(true)
        for (const reader of [ordinary, opening]) {
            const before = reader.log.have()
            expect(() => withBlobs(incomplete, b => reader.log.receive_for_pdf(save, b))).toThrow()
            expect(reader.log.have()).toBe(before)
        }
        // At a matching version a stale prepared PDF would now be observable.
        expect(withBlobs(packet.objects!, b => ordinary.log.receive(save, b))).toBe(true)
        expect(ordinary.log.take_pdf(ordinary.version())).toBeUndefined()
        expect(withBlobs(packet.objects!, b => opening.log.receive_for_pdf(save, b))).toBe(true)
        expect(opening.log.take_pdf(opening.version())).toEqual(pdf)
        expect(opening.log.take_pdf(opening.version())).toBeUndefined()
    } finally { sender.close(); ordinary.close(); opening.close() }
})

test('the sync notice counts retained original files separately from competing saves', async () => {
    await using db = await testDatabase()
    const cloud = await startCloud({ db: db.url, port: 0, testLocal: true })
    try {
        const { key } = await cloud.store.mintApiKey('user', 'script')
        const profile = newNotebookKey('http://127.0.0.1:' + cloud.port)
        const open = () => Notebook.open(profile, async () => key, new MemoryStorage())
        const a = await open(), b = await open()
        const ink = p + '/ink', other = q + '/ink'
        try {
            await a.main.commit(new Map([['content', sheet()], [ink, encode('unsupported')]]))
            const first = await a.exchangeEditor()
            expect(a.retainedPages(first)).toEqual([p])
            await a.main.commit(new Map([[ink, encode('updated')]]))
            const second = await a.exchangeEditor()
            expect(second.length).toBeGreaterThan(1)
            expect(a.retainedPages(second)).toEqual([p])
            await a.main.commit(new Map([[ink, encode('latest')], [other, encode('also unsupported')]]))
            expect(a.retainedPages(await a.exchangeEditor()).sort()).toEqual([p, q].sort())
            await b.exchangeEditor()
            const from = b.main.version()
            const changes = await b.main.edits(new Map([[ink, encode('offline peer')]]), from)
            await b.main.append(() => ({ batch: changes() }), 'edit', from)
            await a.main.commit(new Map([[ink, encode('another change')]]))
            await b.exchangeEditor()
            const held = await a.exchangeEditor()
            expect(held.length).toBeGreaterThan(1)
            expect(a.retainedPages(held)).toEqual([])
            expect(a.main.log.pending()).toContain(ink)
        } finally { a.close(); b.close() }
    } finally { await cloud.stop(); cloud.store.close() }
}, 30_000)

test('late signed batches survive lost replies and an offline peer keeps its pinned fork', async () => {
    await using db = await testDatabase()
    const cloud = await startCloud({ db: db.url, port: 0, testLocal: true })
    const profile = newNotebookKey('http://127.0.0.1:' + cloud.port), branch = newNotebookKey(profile.relay)
    const { key } = await cloud.store.mintApiKey('user', 'compact')
    const token = async () => key
    const disk = new MemoryStorage(), remote = new MemoryStorage()
    const open = () => new Stream(profile, { store: disk, token })
    const sender = open()
    let offline = false
    const peerToken = async () => {
        if (offline) throw Error('offline')
        return key
    }
    const peer = new Stream(profile, { store: remote, token: peerToken })
    const write = async (stream: Stream, name: string, n: number) => {
        const make = await stream.edits(new Map([[name, encode(n)]]))
        await stream.append(() => ({ batch: make() }))
    }
    try {
        await sender.pull()
        for (let i = 1; i <= 32; i++) await write(sender, 'api/count', i)
        const edits = (await sender.cache.pending()).sort((a, b) => a.seq - b.seq)
        expect(edits.map(e => e.seq)).toEqual(Array.from({ length: 32 }, (_, i) => i + 1))
        await sender.send(edits.slice(0, 8))
        await peer.pull()
        const base = peer.pin(peer.version())
        offline = true
        const draft = new Stream(branch, { store: remote, token: peerToken, lineage: peer, generation: peer.generation })
        try {
            await draft.append(() => ({ batch: peer.log.fork(peer.version()) }), 'branch')
            draft.log.link(peer.log)
            await write(draft, 'api/draft', 42)
            await write(peer, 'api/peer', 99)
        } finally { draft.close() }

        // 9, 17 and 25 arrive late. Accept 25 but lose its HTTP receipt.
        await sender.send(edits.slice(8).filter(e => e.seq % 8 !== 1))
        for (const seq of [9, 17]) await sender.send([edits[seq - 1]!])
        const request = sender.request.bind(sender)
        sender.request = async (path, init) => {
            const result = await request(path, init)
            if (path.endsWith('/append')) {
                await result.body?.cancel()
                throw Error('lost append reply')
            }
            return result
        }
        await expect(sender.sync()).rejects.toThrow('lost append reply')
        expect(await sender.cache.pending()).toHaveLength(32)
        sender.close()
        const retry = open()
        try {
            await retry.sync()
            expect(await retry.cache.pending()).toEqual([])
            expect(await retry.read(retry.version(), 'api/count')).toEqual(encode(32))
        } finally { retry.close() }
        const packs = await db.sql`SELECT n FROM pack_runs WHERE stream=${profile.library} AND prior=0`
        expect([...packs]).toEqual([{ n: 32 }])

        offline = false
        await peer.sync()
        expect(await peer.read(peer.version(), 'api/count')).toEqual(encode(32))
        expect(await peer.read(peer.version(), 'api/peer')).toEqual(encode(99))
        expect(await peer.read(peer.log.remember(base), 'api/count')).toEqual(encode(8))
        offline = true
        const reopened = new Stream(branch, { store: remote, token: peerToken, lineage: peer, generation: peer.generation })
        try {
            await reopened.local()
            reopened.log.link(peer.log)
            expect(await reopened.read(reopened.version(), 'api/count')).toEqual(encode(8))
            expect(await reopened.read(reopened.version(), 'api/draft')).toEqual(encode(42))
            expect(await reopened.cache.pending()).toHaveLength(2)
        } finally { reopened.close() }
        const fresh = new Stream(profile, { store: new MemoryStorage(), token })
        try {
            await fresh.pull()
            expect(fresh.log.tag()).toBe(peer.log.tag())
            expect(await fresh.read(fresh.log.remember(base), 'api/count')).toEqual(encode(8))
            expect(await fresh.read(fresh.version(), 'api/peer')).toEqual(encode(99))
        } finally { fresh.close() }
    } finally {
        sender.close()
        peer.close()
        await cloud.stop()
        cloud.store.close()
    }
}, 30_000)
