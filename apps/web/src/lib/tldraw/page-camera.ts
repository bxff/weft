import type { Editor } from 'tldraw'
import { localPreferenceOwner } from '../auth'
import { connection } from '../settings'

type Camera = { x: number; y: number; z: number }
type SavedView = { page: string; camera: Camera }

const storageKey = 'weft-page-views-v1'
const maxViews = 32
const activeCameras = new WeakMap<Editor, () => void>()

function readViews(): SavedView[] {
    try {
        const rows: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
        if (!Array.isArray(rows)) return []
        return rows.filter((row): row is SavedView =>
            typeof row?.page === 'string' && Number.isFinite(row.camera?.x)
            && Number.isFinite(row.camera?.y) && Number.isFinite(row.camera?.z) && row.camera.z > 0)
    } catch {
        return []
    }
}

function preferencePage(relay: string, docId: string, pageId: string): string | null {
    try {
        if (connection().cloudUrl !== relay) return null
        const owner = localPreferenceOwner()
        return owner ? JSON.stringify([relay, owner, docId, pageId]) : null
    } catch {
        return null
    }
}

export function pageWidthCamera(editor: Editor, paper: { x: number; y: number; w: number }, maxZoom = Infinity): Camera {
    const viewport = editor.getViewportScreenBounds()
    const gutter = 16
    const z = Math.min(maxZoom, Math.max(1, viewport.w - gutter * 2) / paper.w)
    const left = viewport.x + (viewport.w - paper.w * z) / 2
    const right = left + paper.w * z
    let top = gutter
    const notebook = editor.getContainer().closest('.wf-notebook')
    for (const control of notebook?.querySelectorAll('.wf-notebook-header, .wf-dock') ?? []) {
        const rect = control.getBoundingClientRect()
        if (rect.left < right && rect.right > left) top = Math.max(top, rect.bottom - viewport.y + 8)
    }
    return {
        x: viewport.w / 2 / z - (paper.x + paper.w / 2),
        y: top / z - paper.y,
        z,
    }
}

/** Restore once at open and observe the SDK's local camera records. */
export function restorePageCamera(editor: Editor, relay: string, docId: string, pageId: string, initial: () => Camera) {
    activeCameras.get(editor)?.()
    let page = preferencePage(relay, docId, pageId)
    const saved = page ? readViews().find(row => row.page === page) : undefined
    editor.setCamera(saved?.camera ?? initial(), { immediate: true })
    let followsDefault = !saved
    let fitting = false
    const onResize = () => {
        if (!followsDefault) return
        fitting = true
        editor.setCamera(initial(), { immediate: true })
        fitting = false
    }
    editor.on('resize', onResize)
    let pending: SavedView | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const save = () => {
        clearTimeout(timer)
        timer = undefined
        const view = pending
        if (!view) return
        try {
            const views = readViews().filter(row => row.page !== view.page)
            views.unshift(view)
            localStorage.setItem(storageKey, JSON.stringify(views.slice(0, maxViews)))
        } catch {
            // The editor stays usable when local preferences cannot be saved.
        }
        pending = undefined
    }
    const unwatch = editor.store.sideEffects.registerAfterChangeHandler('camera', (_before, after) => {
        if (fitting) return
        followsDefault = false
        const currentPage = preferencePage(relay, docId, pageId)
        if (!currentPage || (page && page !== currentPage)) return
        // If the account became known after opening, only save new movement.
        page = currentPage
        pending = { page, camera: { x: after.x, y: after.y, z: after.z } }
        clearTimeout(timer)
        timer = setTimeout(save, 250)
    })
    window.addEventListener('pagehide', save)

    const stop = () => {
        if (activeCameras.get(editor) !== stop) return
        activeCameras.delete(editor)
        unwatch()
        editor.off('resize', onResize)
        window.removeEventListener('pagehide', save)
        save()
    }
    activeCameras.set(editor, stop)
    return stop
}
