const get = id => document.getElementById(id)
const token = document.querySelector('meta[name="weft-wizard-session"]').content
const output = get('destination')
const numeric = new Intl.NumberFormat()
const bytes = value => `${numeric.format(typeof value === 'string' ? BigInt(value) : value)} bytes`
const allowedTypes = new Set(['notebook', 'pdf', 'epub'])
let previous = null
let reportKey = null
let polling = false

async function request(path, body) {
    const result = await fetch(path, {
        method: 'POST',
        headers: { 'x-weft-wizard-session': token, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
    })
    const json = await result.json()
    if (!result.ok) throw Error(json.error)
    return json
}

function itemPath(item) {
    return item.sourcePath.length ? item.sourcePath.join(' / ') : 'My files'
}

function statusOf(result) {
    if (!result) return 'Not downloaded'
    if (result.error) return `Unverified — ${result.error}`
    if (result.overUsbImportLimit) return 'Archive checked — over the 100 MB USB import limit'
    if (!allowedTypes.has(result.archiveType)) return 'Archive checked — document type is not supported by this wizard'
    if (result.document.revision == null && result.document.modified == null) {
        return 'Archive checked — tablet reported no revision to compare'
    }
    return 'Archive checked — restore still needs verification'
}

function renderInventory(state) {
    const rows = get('inventory')
    rows.replaceChildren()
    const all = state.report ? [...state.report.folders, ...state.report.documents.map(result => result.document)] : state.inventory
    const results = new Map((state.report?.documents ?? state.progress).map(result => [result.document.id, result]))
    for (const item of all) {
        const result = results.get(item.id)
        const row = rows.insertRow()
        row.insertCell().textContent = itemPath(item)
        row.insertCell().textContent = result?.archiveBytes !== undefined ? bytes(result.archiveBytes)
            : item.tabletBytes != null ? bytes(item.tabletBytes) + ' reported' : 'Unknown'
        row.insertCell().textContent = item.kind === 'folder' ? 'Folder path' : statusOf(result)
    }
    get('inventory-panel').hidden = !all.length
}

function syncSteps() {
    get('developer').hidden = get('review-row').hidden || !get('review').checked
    const restoringExisting = !get('existing-row').hidden && get('existing-reset').checked
    get('restore').hidden = !restoringExisting && (get('developer').hidden || !get('developer-done').checked)
    const checked = [...get('restore-list').querySelectorAll('input[type=checkbox]')]
    get('handoff').hidden = get('restore').hidden || !checked.length || checked.some(box => !box.checked)
}

function renderRestore(report, folder, freshBackup) {
    const key = report ? `${folder}:${report.scannedAt}:${report.saved}:${report.downloadComplete}:${freshBackup}` : null
    if (key === reportKey) return
    reportKey = key
    get('review').checked = false
    get('developer-done').checked = false
    get('existing-reset').checked = false
    const list = get('restore-list')
    list.replaceChildren()
    get('review-row').hidden = true
    get('existing-row').hidden = true
    const messages = get('restore-blocker')
    const unsupported = report?.documents.filter(result => result.overUsbImportLimit || !allowedTypes.has(result.archiveType) && !result.error) ?? []
    if (!report) messages.textContent = 'Scan and save a backup to check which archives this wizard can guide you through importing.'
    else if (!report.downloadComplete) messages.textContent = report.verificationError
        || 'This backup is incomplete. Protect the unverified files before changing the tablet.'
    else if (unsupported.length) messages.textContent =
        `${unsupported.length} checked archive(s) need a separate verified import path. This wizard cannot guide the reset or setup for this backup.`
    else {
        messages.textContent = freshBackup
            ? 'Every listed archive passed local checks and is within the documented USB import size limit. Back up again if you have edited any files or connected a different tablet since this copy.'
            : 'This verifies the saved archives on this computer. It does not check what is on the tablet today. Make a fresh USB backup before resetting.'
        get('review-row').hidden = !freshBackup
        get('existing-row').hidden = freshBackup
        get('restore-folder').textContent = folder
        for (const entry of report.documents) {
            const label = document.createElement('label')
            label.className = 'check'
            const box = document.createElement('input')
            box.type = 'checkbox'
            label.append(box, document.createTextNode(`Imported and checked ${entry.document.localPath}`))
            list.append(label)
        }
    }
    syncSteps()
}

function render(state) {
    if (!previous || previous.output !== state.output) output.value = state.output
    previous = state
    const busy = !!state.phase
    get('scan').disabled = get('verify').disabled = get('quit').disabled = output.disabled = busy
    const documentCount = state.inventory.filter(item => item.kind === 'document').length
    get('save').hidden = !documentCount || !!state.report
    get('save').disabled = busy || state.available === '0' || output.value !== state.output
    get('cancel').hidden = !busy
    get('available').textContent = state.inventory.length
        ? state.available === null ? 'Could not check free space. Check the destination drive before saving.'
            : `${bytes(state.available)} free on the destination drive. Archive sizes may differ from reported tablet sizes.`
        : ''
    get('status').textContent = state.phase === 'scan' ? 'Reading the tablet inventory…'
        : state.phase === 'backup' ? `Checking ${state.progress.length} of ${documentCount} archives…`
        : state.phase === 'verify' ? 'Checking saved archives on this computer…'
        : state.report ? `${state.report.saved} of ${state.report.documents.length} archives checked in ${state.output}.`
        : documentCount ? `Found ${documentCount} readable library entries to try exporting.`
        : state.inventory.length || state.available !== null ? 'No documents found. Nothing was backed up.' : ''
    get('error').hidden = !state.error
    get('error').textContent = state.error ?? ''
    renderInventory(state)
    renderRestore(state.report, state.output, state.freshBackup)
}

async function act(name, body) {
    try {
        const state = await request('/' + name, body)
        if (name === 'quit') {
            get('status').textContent = 'The local wizard is closed. You can close this tab.'
            for (const button of document.querySelectorAll('button')) button.disabled = true
            return
        }
        render(state)
        if (state.phase && !polling) {
            polling = true
            try {
                let latest = state
                while (latest.phase) {
                    await new Promise(resolve => setTimeout(resolve, 250))
                    latest = await request('/state')
                    render(latest)
                }
            } finally { polling = false }
        }
    } catch (error) {
        get('error').hidden = false
        get('error').textContent = error.message
    }
}

for (const operation of ['scan', 'verify', 'save', 'cancel', 'quit']) {
    get(operation).addEventListener('click', () => act(operation === 'save' ? 'backup' : operation, { output: output.value }))
}
output.addEventListener('input', () => { get('save').disabled = output.value !== previous?.output })
for (const id of ['review', 'developer-done', 'existing-reset', 'restore-list']) get(id).addEventListener('change', syncSteps)
get('handoff').querySelector('a').addEventListener('click', () => { void act('quit') })
void act('state')
