type LibraryEntry = {
    doc: string
    page: string
    scope: string
    cover?: { url: string, aspect: number }
}

// Only the next client navigation can use this preview. No image or account
// information is written to history, local storage or the shared server shell.
let pending: LibraryEntry | undefined

export function rememberLibraryEntry(entry?: LibraryEntry) {
    pending = entry
}

export function takeLibraryEntry(doc: string, page: string, scope: string | null): LibraryEntry | undefined {
    const entry = pending
    pending = undefined
    if (entry?.doc === doc && entry.page === page && entry.scope === scope) return entry
}

/** Screen-space frame shared by a library cover and the first editable sheet. */
export function librarySheetFrame(width: number, height: number, pageAspect: number) {
    const top = width < 1280 ? 66 : 24
    const usableHeight = Math.max(1, height - top - 80)
    const sheetWidth = Math.min(Math.max(1, width - 32), usableHeight * pageAspect)
    return { top, width: sheetWidth, height: sheetWidth / pageAspect }
}
