import type { Editor, TLContent, TLUiActionsContextType, TLUiOverrideHelpers } from 'tldraw'
import { nativeSource } from './image-load'

// The SDK leaves the original reference in place if inlining fails.
export function unresolvedPhoto(content: TLContent) {
    return content.assets.some(asset => asset.type === 'image' && /^(asset|blob):/i.test(asset.props.src ?? ''))
}

export function photoActions(editor: Editor, actions: TLUiActionsContextType, { addToast }: TLUiOverrideHelpers) {
    // The SDK substitutes "download" for the filename of asset: references.
    const download = actions['download-original']!
    actions['download-original'] = {
        ...download,
        async onSelect(source) {
            const media = editor.getSelectedShapes().flatMap(shape => {
                if (shape.type !== 'image' && shape.type !== 'video') return []
                const asset = shape.props.assetId && editor.getAsset(shape.props.assetId)
                return asset && (asset.type === 'image' || asset.type === 'video') ? [asset] : []
            })
            if (!media.some(asset => nativeSource(asset.props.src))) return download.onSelect(source)
            for (const asset of media) {
                const url = await editor.resolveAssetUrl(asset.id, { shouldResolveToOriginal: true }).catch(() => null)
                if (editor.isDisposed) return
                const inline = url === asset.props.src && url?.startsWith('data:')
                if (!url || (!inline && !url.startsWith('blob:')) || editor.getAsset(asset.id) !== asset) {
                    addToast({ title: 'Couldn’t download this image.', severity: 'warning' })
                    continue
                }
                const link = editor.getContainer().ownerDocument.createElement('a')
                link.href = url
                link.download = asset.props.name
                link.click()
            }
        },
    }

    // Debug JSON copy bypasses the normal clipboard hook and serializes
    // editor records directly. Resolve photos before sharing those records.
    const json = actions['copy-as-json']!
    actions['copy-as-json'] = {
        ...json,
        async onSelect(source) {
            const ids = editor.getSelectedShapeIds()
            const content = editor.getContentFromCurrentPage(ids.length ? ids : [...editor.getCurrentPageShapeIds()])
            if (!content || !unresolvedPhoto(content)) return json.onSelect(source)
            try {
                const win = editor.getContainer().ownerDocument.defaultView!
                const clipboard = win.navigator.clipboard
                if (!clipboard) throw Error('Clipboard unavailable')
                const text = editor.resolveAssetsInContent(content).then(resolved => {
                    if (!resolved || unresolvedPhoto(resolved) || editor.isDisposed) throw Error('Image unavailable')
                    return JSON.stringify(resolved, null, '\t')
                })
                // Preserve user activation while the original is being read.
                if (clipboard.write && win.ClipboardItem) {
                    const data = text.then(value => new Blob([value], { type: 'text/plain' }))
                    const write = async () => clipboard.write([new win.ClipboardItem({ 'text/plain': data })])
                    await Promise.all([data, write()])
                } else await clipboard.writeText(await text)
            } catch {
                addToast({ title: 'Couldn’t copy this selection.', severity: 'warning' })
            }
        },
    }
}
