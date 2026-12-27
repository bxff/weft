import { expect, spyOn, test } from 'bun:test'
import { resolveObjectURL } from 'node:buffer'
import type { Editor, IndexKey, TLAssetId, TLContent, TLUiActionsContextType, TLUiOverrideHelpers } from 'tldraw'
import { photoActions, unresolvedPhoto } from './image-actions'
import { PENDING_PHOTO, type ImageLoads } from './image-load'

const asset = (src: string, name = 'native.png') => ({ type: 'image', props: { src, name } })
const content = (src: string) => ({ assets: [asset(src)] } as unknown as TLContent)

test('downloading mixed native and inline images keeps both original names and sources', async () => {
    const files = [
        { ...asset('asset:weft/source'), id: 'asset:native' },
        { ...asset('data:image/png;base64,AQID', 'inline.png'), id: 'asset:inline' },
    ]
    const clicks: [string, string][] = []
    let delegated = 0
    const editor = {
        getSelectedShapes: () => files.map(file => ({ type: 'image', props: { assetId: file.id } })),
        getAsset: (id: string) => files.find(file => file.id === id),
        resolveAssetUrl: async (id: string, options: unknown) => {
            expect(options).toEqual({ shouldResolveToOriginal: true })
            return id === 'asset:native' ? 'blob:original' : files.find(file => file.id === id)!.props.src
        },
        getContainer: () => ({ ownerDocument: {
            createElement: () => ({ href: '', download: '', click() { clicks.push([this.download, this.href]) } }),
        } }),
    } as unknown as Editor
    const actions = { 'download-original': { onSelect() { delegated++ } } } as unknown as TLUiActionsContextType
    photoActions(editor, actions, { addToast: () => { throw Error('unexpected warning') } } as unknown as TLUiOverrideHelpers)
    await actions['download-original']!.onSelect('menu')
    expect(clicks).toEqual([['native.png', 'blob:original'], ['inline.png', 'data:image/png;base64,AQID']])
    expect(delegated).toBe(0)
    files.shift()
    await actions['download-original']!.onSelect('menu')
    expect(delegated).toBe(1)
})

test('debug copy resolves the original and never shares a pending, revoked or failed photo', async () => {
    const native = content('asset:weft/local')
    const inline = content('data:image/png;base64,AQID')
    expect(unresolvedPhoto(inline)).toBe(false)
    for (const source of [PENDING_PHOTO, 'asset:weft/expired', 'blob:photo'])
        expect(unresolvedPhoto(content(source))).toBe(true)

    for (const useItem of [true, false]) {
        const written: string[] = [], warnings: unknown[] = [], requests: string[][] = []
        const original = () => written.push('original')
        let selection: string[] = []
        let input = native, output = inline
        const win = {
            ClipboardItem: class { constructor(readonly value: { 'text/plain': Promise<Blob> }) {} },
            navigator: { clipboard: {
                writeText: (text: string) => written.push(text),
                write: useItem ? async ([item]: { value: { 'text/plain': Promise<Blob> } }[]) => {
                    written.push(await (await item!.value['text/plain']).text())
                } : undefined,
            } },
        }
        const editor = {
            getSelectedShapeIds: () => selection,
            getCurrentPageShapeIds: () => new Set(['all']),
            getContentFromCurrentPage: (ids: string[]) => { requests.push(ids); return input },
            resolveAssetsInContent: async (value: TLContent) => { expect(value).toBe(native); return output },
            getContainer: () => ({ ownerDocument: { defaultView: win } }),
        } as unknown as Editor
        const actions = { 'copy-as-json': { onSelect: original } } as unknown as TLUiActionsContextType
        photoActions(editor, actions, { addToast: (toast: unknown) => warnings.push(toast) } as unknown as TLUiOverrideHelpers)
        const copy = () => actions['copy-as-json']!.onSelect('menu')
        await copy()
        expect(JSON.parse(written[0]!)).toEqual(inline)
        selection = ['selected']
        output = native
        await copy()
        expect(written).toHaveLength(1)
        expect(warnings).toHaveLength(1)
        input = inline
        await copy()
        expect(written[1]).toBe('original')
        expect(requests).toEqual([['all'], ['selected'], ['selected']])
    }
})

test('remote replacement releases each old file after the last placement changes, even with its asset retained', async () => {
    const { StudioController } = await import('./controller')
    const { createTLStore, createShapeId, ImageShapeUtil, PageRecordType } = await import('tldraw')
    const store = createTLStore()
    const notebook = {
        preview: true, current: () => true, journal: {},
        asset: async (name: string) => new TextEncoder().encode(name),
    }
    const controller = new StudioController({ notebook } as unknown as ConstructorParameters<typeof StudioController>[0])
    Object.assign(controller, { renderInitial() {}, settleDeviceFonts() {} })
    const editor = {
        store, sideEffects: store.sideEffects, getAsset: store.get.bind(store), createAssets: store.put.bind(store),
        registerExternalContentHandler() {}, registerExternalAssetHandler() {}, updateInstanceState() {},
    } as unknown as Editor
    const api = controller as unknown as {
        createNativeImageAsset(name: string, w: number, h: number): TLAssetId
        loadNativeImage(id: string, name: string): Promise<void>
    }
    const parentId = PageRecordType.createId()
    const one = createShapeId(), two = createShapeId()
    const place = (id: typeof one, assetId: TLAssetId) => store.mergeRemoteChanges(() => {
        store.put([{
            id, typeName: 'shape', type: 'image', parentId, index: 'a1' as IndexKey,
            x: 0, y: 0, rotation: 0, isLocked: false, opacity: 1, meta: {},
            props: { ...ImageShapeUtil.prototype.getDefaultProps(), assetId },
        }])
    })
    const url = (id: TLAssetId) => controller.assets.resolve!(editor.getAsset(id)!, {
        screenScale: 1, steppedScreenScale: 1, dpr: 1, networkEffectiveType: null, shouldResolveToOriginal: true,
    }) as string
    try {
        await controller.start(editor)
        const old = api.createNativeImageAsset('old.png', 32, 32)
        place(one, old)
        place(two, old)
        await api.loadNativeImage(old, 'old.png')
        const original = url(old)
        expect(await resolveObjectURL(original)?.text()).toBe('old.png')
        const fresh = api.createNativeImageAsset('new.png', 32, 32)
        await api.loadNativeImage(fresh, 'new.png')
        place(one, fresh)
        await Promise.resolve()
        expect(url(old)).toBe(original)
        expect(await resolveObjectURL(url(fresh))?.text()).toBe('new.png')
        place(two, fresh)
        await Promise.resolve()
        expect(store.has(old)).toBe(true)
        expect(resolveObjectURL(original)).toBeUndefined()
        expect(url(old)).toBeNull()
        expect(await resolveObjectURL(url(fresh))?.text()).toBe('new.png')
    } finally {
        controller.dispose()
        store.dispose()
    }
})

test('a changed attachment drops stale draft bytes but preserves the shared clipboard source across both token changes', async () => {
    const { StudioController } = await import('./controller')
    const id = 'asset:photo', name = 'native.png', source = 'shape:original'
    let live = asset('asset:weft/draft')
    const bytes = Promise.withResolvers<Uint8Array>()
    const notebook = {
        current: () => true, assetFingerprint: () => 'changed', asset: () => bytes.promise,
    }
    const controller = new StudioController({ notebook } as unknown as ConstructorParameters<typeof StudioController>[0])
    const api = controller as unknown as {
        editor: unknown
        clipboardImages: WeakMap<typeof live, string>
        nativeImages: ImageLoads<string>
        loadNativeImage(id: string, name: string, refresh: boolean): Promise<void>
    }
    api.editor = {
        getAsset: () => live,
        store: {
            mergeRemoteChanges: (fn: () => void) => fn(),
            put: ([record]: [typeof live]) => { live = record },
        },
    }
    api.clipboardImages.set(live, source)
    api.nativeImages.stage(id, name, live.props.src, new Blob(['draft']), 'original')
    const url = () => api.nativeImages.resolve(id, name, live.props.src)
    const draft = url()!
    try {
        const loading = api.loadNativeImage(id, name, true)
        expect(live.props.src).toBe(PENDING_PHOTO)
        expect(resolveObjectURL(draft)).toBeUndefined()
        expect(url()).toBeNull()
        expect(api.clipboardImages.get(live)).toBe(source)
        bytes.resolve(new TextEncoder().encode('replacement'))
        await loading
        expect(await resolveObjectURL(url()!)?.text()).toBe('replacement')
        expect(api.clipboardImages.get(live)).toBe(source)
    } finally {
        bytes.resolve(Uint8Array.of())
        controller.dispose()
    }
})

test('a late asset creation event does not reread a failed paste before a real refresh', async () => {
    const { StudioController } = await import('./controller')
    const id = 'asset:photo'
    const bytes = Uint8Array.of(1, 2, 3)
    const local = { filename: 'native.png', bytes, fingerprint: 'matching' }
    let live = asset(PENDING_PHOTO), reads = 0, warnings = 0
    const notebook = {
        current: () => true, assetFingerprint: () => local.fingerprint,
        asset: async () => { reads++; return bytes },
        status: () => { warnings++ },
    }
    const controller = new StudioController({ notebook } as unknown as ConstructorParameters<typeof StudioController>[0])
    const api = controller as unknown as {
        editor: unknown
        photoPlacements: Map<string, number>
        loadNativeImage(id: string, filename: string, refresh?: boolean, photo?: typeof local): Promise<void>
        restorePhoto(id: string): void
    }
    api.photoPlacements.set(id, 1)
    api.editor = {
        getAsset: () => live,
        store: {
            mergeRemoteChanges: (fn: () => void) => fn(),
            put: ([record]: [typeof live]) => { live = record },
        },
    }
    const create = spyOn(URL, 'createObjectURL').mockImplementationOnce(() => { throw Error('no Blob URLs') })
    try {
        await api.loadNativeImage(id, local.filename, false, local)
        expect(live.props.src).toBe(PENDING_PHOTO)
        expect(warnings).toBe(1)
        api.restorePhoto(id)
        expect(reads).toBe(0)
        await api.loadNativeImage(id, local.filename, true)
        expect(reads).toBe(1)
        expect(live.props.src).not.toBe(PENDING_PHOTO)
        expect(warnings).toBe(1)
    } finally {
        create.mockRestore()
        controller.dispose()
    }
})

test('native copy requests a write during the gesture and never emits a late or unresolved reference', async () => {
    const { handleNativeOrMenuCopy } = await import('tldraw')
    for (const outcome of ['ok', 'closed', 'missing', 'cut']) {
        const ready = Promise.withResolvers<TLContent>()
        const writes: string[] = []
        let requests = 0
        const clipboard = {
            write: async ([item]: { entries: Record<string, Promise<Blob>> }[]) => {
                requests++
                const html = await item!.entries['text/html']!
                writes.push(await html.text())
            },
        }
        const view = {
            navigator: { clipboard },
            ClipboardItem: class { constructor(readonly entries: Record<string, Promise<Blob>>) {} },
        }
        const editor = {
            isDisposed: false, getContainerWindow: () => view,
            getContentFromCurrentPage: () => content('asset:weft/source'),
            getSelectedShapeIds: () => ['image'],
            resolveAssetsInContent: () => ready.promise,
            options: { onBeforeCopyToClipboard: ({ content }: { content: TLContent }) =>
                outcome === 'cut' || unresolvedPhoto(content) ? false : content },
        }
        const copying = handleNativeOrMenuCopy(editor as unknown as Editor,
            { operation: outcome === 'cut' ? 'cut' : 'copy', source: 'native' }).catch(() => false)
        const immediate = requests
        expect(writes).toEqual([])
        if (outcome === 'closed') editor.isDisposed = true
        ready.resolve({ ...content(outcome === 'missing' ? PENDING_PHOTO : 'data:image/png;base64,AQID'), shapes: [] })
        expect(await copying).toBe(outcome === 'ok')
        expect(immediate).toBe(outcome === 'cut' ? 0 : 1)
        expect(requests).toBe(immediate)
        if (outcome === 'ok') {
            expect(writes).toHaveLength(1)
            expect(writes[0]).toContain('data:image/png;base64,AQID')
            expect(writes[0]).not.toContain('asset:weft')
        } else expect(writes).toEqual([])
    }
})
