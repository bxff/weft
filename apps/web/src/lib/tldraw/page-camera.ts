import type { Editor } from 'tldraw'
import { paperProRasterScale } from '@weft/rm-ink'
import type { NotesFacePhase } from './native-notes-text'

type Camera = { x: number; y: number; z: number }
function isFacePhase(value: unknown): value is NotesFacePhase {
    if (!value || typeof value !== 'object' || !('delta' in value) || !('transform' in value)) return false
    const { delta, transform } = value
    return Array.isArray(delta) && delta.length === 2 && Number.isInteger(delta[0]) &&
        delta[0] >= 0 && delta[0] < 64 && delta[1] === 0 &&
        Array.isArray(transform) && transform.length === 4 &&
        transform[0] === 65536 && transform[1] === 0 && transform[2] === 0 && transform[3] === 65536
}

export function paperProViewRaster(editor: Editor, pixelRatio: number, width: number, height: number) {
    const { x, y, z, meta } = editor.getCamera()
    const converted = paperProRasterScale(z * pixelRatio)
    const value = meta.weftNativeRaster
    const exact = value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
    const landscape = exact?.landscape === true && width === 2154 && height === 1632
    if (!exact || exact.zoom !== z || exact.pixelRatio !== pixelRatio || typeof exact.scale !== 'number' ||
        !Number.isFinite(exact.scale) || exact.scale <= 0 ||
        Math.abs(exact.scale - converted) > Number.EPSILON * converted) return { scale:converted, landscape }
    const phases = exact.x === x && exact.y === y && exact.facePhases
    return {
        scale:exact.scale,
        landscape,
        // The phase is from a particular rendered view. A normal browser pan
        // or zoom must derive its own phase after it leaves that view.
        facePhases: phases && typeof phases === 'object' && !Array.isArray(phases) &&
            Object.values(phases).every(isFacePhase) ? phases as Record<string, NotesFacePhase> : undefined,
    }
}

export function pageWidthCamera(editor: Editor, paper: { x: number; y: number; w: number }, maxZoom = Infinity,
    focus?: { x: number; y: number }): Camera {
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
    const view = {
        x: viewport.w / 2 / z - (paper.x + paper.w / 2),
        y: top / z - paper.y,
        z,
    }
    // Keep the usual page width. Pan only if the draft would open
    // outside the usable canvas or behind the floating tools.
    if (focus && Number.isFinite(focus.x) && Number.isFinite(focus.y)) {
        const x = (view.x + focus.x) * z, y = (view.y + focus.y) * z
        if (x < gutter || x > viewport.w - gutter) view.x = viewport.w / 2 / z - focus.x
        if (y < top || y > viewport.h - Math.min(128, viewport.h / 3)) view.y = viewport.h / 2 / z - focus.y
    }
    return view
}

export interface PageCamera {
    initial: Camera | undefined
    save(value: Camera): Promise<void>
    flush?: () => void
}

// Follow the fitted width through resizes until the reader moves the camera.
export function restorePageCamera(editor: Editor, view: PageCamera | undefined, fit: () => Camera) {
    editor.setCamera(view?.initial ?? fit(), { immediate: true })
    let manual = !!view?.initial
    let fitting = false
    const resize = () => {
        if (manual) return
        fitting = true
        editor.setCamera(fit(), { immediate: true })
        fitting = false
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const flush = () => {
        if (!timer || !view) return
        window.removeEventListener('beforeunload', flush)
        clearTimeout(timer)
        timer = undefined
        const { x, y, z } = editor.getCamera()
        void view.save({ x, y, z }).catch(() => {})
    }
    const unwatch = editor.store.sideEffects.registerAfterChangeHandler('camera', (a, b) => {
        if (fitting || a.x === b.x && a.y === b.y && a.z === b.z) return
        manual = true
        if (!view) return
        if (!timer) window.addEventListener('beforeunload', flush)
        clearTimeout(timer)
        timer = setTimeout(flush, 250)
    })
    if (view) view.flush = flush
    editor.on('resize', resize)
    window.addEventListener('pagehide', flush)
    return () => {
        unwatch()
        editor.off('resize', resize)
        window.removeEventListener('pagehide', flush)
        if (view) delete view.flush
        flush()
    }
}
