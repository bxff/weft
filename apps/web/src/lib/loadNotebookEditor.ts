function importNotebookEditor() {
    return Promise.all([
        import('react'),
        import('react-dom/client'),
        import('./tldraw/TldrawApp'),
    ])
}

let runtime: ReturnType<typeof importNotebookEditor> | undefined

/** Share the runtime load between library navigation and the mounted editor. */
export function loadNotebookEditor() {
    return runtime ??= importNotebookEditor().catch(error => {
        runtime = undefined
        throw error
    })
}
