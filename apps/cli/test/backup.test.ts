import { expect, test } from 'bun:test'
import { constants } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { copyFile, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import { fromBufferPromise } from 'yauzl'
import { Pen, PenColor, RmDocument, crdtId, isLine } from '../../../packages/rm-format/src/index'
import { polylineToPoints } from '../../../packages/rm-ink/src/points'
import { backupLibrary, usbImportBlocker, verifyStockBackup } from '../src/backup'
import { startBackupWizard } from '../src/desktop'
import { restoreUsbBackup } from '../src/usb-restore'

const journal = '00d41001-0053-4602-96e9-264c976f1d48'
const pdf = '00d41002-0053-4602-96e9-264c976f1d48'
const folder = '00d41003-0053-4602-96e9-264c976f1d48'
const second = '00d41004-0053-4602-96e9-264c976f1d48'

function entry(id: string, name: string, extra = {}) {
    return { ID: id, VissibleName: name, Parent: '', Type: 'DocumentType', Version: 1, ...extra }
}

// Tiny synthetic deflated stock-shaped ZIPs; no user's notes or OS ZIP tool.
function archive(id: string, original?: 'pdf' | 'epub' | 'missing-pdf', failCrc = false, page: string | Uint8Array = '{}', source = Buffer.from('{}'), catalogue?: { pageId: string; content: object }) {
    const local: Buffer[] = []
    const central: Buffer[] = []
    let offset = 0
    const members = [`${id}.metadata`, `${id}.content`, `${id}/${catalogue?.pageId ?? 'old-page'}.rm`]
    if (original && original !== 'missing-pdf') members.push(`${id}.${original}`)
    for (const name of members) {
        const filename = Buffer.from(name)
        const data = name.endsWith('.pdf') || name.endsWith('.epub') ? source : Buffer.from(name.endsWith('.metadata') ? '{"type":"DocumentType"}'
            : name.endsWith('.content') ? JSON.stringify({ fileType: original === 'missing-pdf' ? 'pdf' : original ?? 'notebook', ...catalogue?.content })
            : name.endsWith('.rm') ? page : '{}')
        const stored = data.length >= 100_000_000
        const compressed = stored ? data : deflateRawSync(data)
        const header = Buffer.alloc(30)
        header.writeUInt32LE(0x04034b50)
        header.writeUInt16LE(20, 4)
        header.writeUInt16LE(stored ? 0 : 8, 8)
        header.writeUInt32LE(crc32(data) + Number(failCrc), 14)
        header.writeUInt32LE(compressed.length, 18)
        header.writeUInt32LE(data.length, 22)
        header.writeUInt16LE(filename.length, 26)
        local.push(header, filename, compressed)
        const index = Buffer.alloc(46)
        index.writeUInt32LE(0x02014b50)
        header.copy(index, 6, 4, 30)
        index.writeUInt32LE(offset, 42)
        central.push(index, filename)
        offset += header.length + filename.length + compressed.length
    }
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50)
    end.writeUInt16LE(members.length, 8)
    end.writeUInt16LE(members.length, 10)
    end.writeUInt32LE(Buffer.concat(central).length, 12)
    end.writeUInt32LE(offset, 16)
    return Buffer.concat([...local, ...central, end])
}

async function withTablet(
    respond: (path: string) => Response,
    run: (origin: string, path: string, requests: string[]) => Promise<void>,
) {
    const dir = await mkdtemp(join(tmpdir(), 'weft-usb-test-'))
    const requests: string[] = []
    const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(request) {
            expect(request.method).toBe('GET')
            expect(request.headers.get('authorization')).toBeNull()
            expect(request.headers.get('cookie')).toBeNull()
            const path = new URL(request.url).pathname
            requests.push(path)
            return respond(path)
        },
    })
    try {
        await run(server.url.origin, join(dir, 'backup'), requests)
    } finally {
        server.stop(true)
        await rm(dir, { recursive: true, force: true })
    }
}

function cliCommand(options: string[], command = 'backup') {
    return [
        process.execPath, '--preload', join(import.meta.dir, 'backup-fixture-preload.ts'),
        join(import.meta.dir, '../src/cli.ts'), command, ...options,
    ]
}

function runCliWithFixture(origin: string, fixture: Record<string, string>, ...options: string[]) {
    return runCommand(origin, 'backup', options, fixture)
}

async function runCommand(origin: string, command: string, options: string[], fixture: Record<string, string> = {}) {
    const child = Bun.spawn(cliCommand(options, command), {
        env: { ...process.env, ...fixture, WEFT_TEST_USB_FIXTURE: origin }, stdout: 'pipe', stderr: 'pipe',
    })
    const [code, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ])
    return { code, stdout, stderr }
}

function runCli(origin: string, ...options: string[]) {
    return runCliWithFixture(origin, {}, ...options)
}

async function runCliAtTerminal(origin: string, input: string, ...options: string[]) {
    let transcript = ''
    let replied = false
    const child = Bun.spawn(cliCommand(options), {
        env: { ...process.env, WEFT_TEST_USB_FIXTURE: origin, WEFT_TEST_USB_AVAILABLE_BLOCKS: '4096' },
        terminal: {
            data(terminal, data) {
                transcript += new TextDecoder().decode(data)
                if (!replied && transcript.includes('[Y/n]')) {
                    replied = true
                    terminal.write(input)
                }
            },
        },
    })
    const timeout = setTimeout(() => child.kill(), 4_000)
    try {
        const code = await child.exited
        return { code, transcript, replied }
    } finally {
        clearTimeout(timeout)
        child.terminal.close()
    }
}

test('scans recursively without downloading or writing files', async () => {
    await withTablet((path) => {
        if (path === '/documents/') return Response.json([entry(folder, 'nested', { Type: 'CollectionType' })])
        if (path === `/documents/${folder}`) return Response.json([
            entry(journal, 'Old notebook', { Parent: folder, sizeInBytes: '1234' }),
            entry(pdf, 'Missing size', { Parent: folder, sizeInBytes: '' }),
        ])
        throw Error('Scan unexpectedly downloaded a document')
    }, async (origin, output, requests) => {
        const result = await runCli(origin, '--dry-run', '--output', output)
        expect(result.code).toBe(0)
        expect(result.stderr).toBe('')
        expect(result.stdout).toContain('1,234 bytes (size unknown for 1 file(s))')
        expect(result.stdout).toContain('Scan only: no archives downloaded.')
        expect(requests).toEqual(['/documents/', `/documents/${folder}`])
        await expect(readdir(output)).rejects.toThrow('ENOENT')
    })
})

test('saves native documents byte-for-byte, handles names and does not overwrite old backups', async () => {
    const noteBytes = archive(journal)
    const pdfBytes = archive(pdf, 'pdf')
    const secondBytes = archive(second)
    await withTablet((path) => {
        if (path === '/documents/') return Response.json([
            entry(folder, 'AUX', { Type: 'CollectionType' }),
            entry(journal, 'old/name'),
            entry(second, 'OLD\\NAME'),
        ])
        if (path === `/documents/${folder}`) return Response.json([
            entry(pdf, '../annotated', { Parent: folder, fileType: 'pdf' }),
        ])
        if (path === `/download/${journal}/rmdoc`) return new Response(noteBytes)
        if (path === `/download/${pdf}/rmdoc`) return new Response(pdfBytes)
        if (path === `/download/${second}/rmdoc`) return new Response(secondBytes)
        throw Error('unexpected request')
    }, async (origin, output, requests) => {
        const result = await runCli(origin, '--output', output)
        expect(result.code).toBe(0)
        expect(result.stderr).toBe('')
        expect(result.stdout).toContain('Saved 3 of 3 file(s)')
        const report = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'))
        expect(report.downloadComplete).toBe(true)
        expect(report.saved).toBe(3)
        expect(report.totalArchiveBytes).toBe(noteBytes.length + pdfBytes.length + secondBytes.length)
        expect(report.folders[0].sourcePath).toEqual(['AUX'])
        expect(report.folders[0].localPath).toBe('library/_AUX')
        expect(report.documents.map((x: any) => x.document.sourcePath)).toEqual([
            ['old/name'], ['OLD\\NAME'], ['AUX', '../annotated'],
        ])
        expect(await readFile(join(output, report.documents[0].document.localPath))).toEqual(noteBytes)
        expect(await readFile(join(output, report.documents[1].document.localPath))).toEqual(secondBytes)
        expect(await readFile(join(output, report.documents[2].document.localPath))).toEqual(pdfBytes)
        expect(requests.filter((p) => p === '/documents/')).toHaveLength(2)
        // The Paper Pro accepts 99,999,999 bytes and rejects 100,000,000.
        // Weft's multipart fields add 194 bytes plus the UTF-8 filename.
        report.documents[2].document.localPath = 'library/AUX/筆.rmdoc'
        report.documents[2].archiveBytes = 99_999_999 - 194 - Buffer.byteLength('筆.rmdoc')
        expect(usbImportBlocker(report)).toBeUndefined()
        report.documents[2].archiveBytes++
        for (const flat of [true, false]) expect(usbImportBlocker(report, flat)).toContain('"AUX" / "../annotated"')
        await expect(backupLibrary({ output }, origin)).rejects.toThrow('Choose a new folder')
        expect(await readFile(join(output, report.documents[0].document.localPath))).toEqual(noteBytes)
    })
})

test('previous backup stays independent after a rename, unchanged revision, shorter file and damaged prior', async () => {
    const large = randomBytes(2_000_000)
    let previous = true
    const old = archive(pdf, 'pdf', false, '{}', large)
    const replacement = archive(pdf, 'pdf', false, '{}', Buffer.from('new source'))
    const same = archive(journal, undefined, false, large)
    await withTablet(path => {
        if (path === '/documents/') return Response.json([
            entry(journal, previous ? 'First' : 'Moved'), entry(pdf, 'Source', { fileType: 'pdf' }),
        ])
        if (path === `/download/${journal}/rmdoc`) return new Response(same)
        if (path === `/download/${pdf}/rmdoc`) return new Response(previous ? old : replacement)
        throw Error('Unexpected request')
    }, async (origin, output, requests) => {
        expect((await runCli(origin, '--output', output)).code).toBe(0)
        previous = false
        const alias = output + '-alias'
        await symlink(output, alias, 'dir')
        for (const root of [output, alias]) {
            const blocked = await runCli(origin, '--previous', output, '--output', join(root, 'nested'))
            expect(blocked.code).toBe(1)
            expect(blocked.stderr).toContain('outside the previous backup')
        }
        const next = output + '-next'
        const result = await runCli(origin, '--previous', output, '--output', next)
        expect(result.code, result.stderr).toBe(0)
        const clone = await copyFile(join(output, 'library/First.rmdoc'), output + '-probe', constants.COPYFILE_FICLONE_FORCE)
            .then(() => true, () => false)
        if (clone) expect(result.stdout).toMatch(/bytes left unchanged in cloned files: [1-9]/)
        expect(requests.filter(url => url.startsWith('/download/'))).toHaveLength(4)
        expect(await readFile(join(output, 'library/Source.rmdoc'))).toEqual(old)
        expect(await readFile(join(next, 'library/Source.rmdoc'))).toEqual(replacement)
        expect(await readFile(join(next, 'library/Moved.rmdoc'))).toEqual(same)
        await writeFile(join(output, 'library/First.rmdoc'), 'broken')
        expect((await verifyStockBackup(next)).downloadComplete).toBe(true)
        const damaged = await runCli(origin, '--previous', output, '--output', output + '-third')
        expect(damaged.code).toBe(1)
        expect(damaged.stderr).toContain('Previous backup failed verification')
        await rm(output, { recursive: true })
        expect((await verifyStockBackup(next)).downloadComplete).toBe(true)
    })
})

test('the CLI keeps a large annotated PDF and blocks reset and import even with old limit flags', async () => {
    const id = crypto.randomUUID()
    const ink = RmDocument.empty(id)
    ink.appendLine({
        kind: 'line', tool: Pen.MARKER_2, color: PenColor.BLACK, thicknessScale: 2,
        startingLength: 0, timestamp: crdtId(0, 1), moveId: null,
        points: polylineToPoints([{ x: 100, y: 120 }, { x: 150, y: 210 }], { width: 40 }),
    }, { authorUuid: id })
    const source = Buffer.alloc(100_000_000, 32)
    disposablePdf().copy(source)
    const book = archive(pdf, 'pdf', false, ink.serialize(), source, { pageId: id, content: { pages: [id] } })
    const notes = archive(journal)
    await withTablet(path => {
        if (path === '/documents/') return Response.json([entry(journal, 'Small'), entry(pdf, '筆', { fileType: 'pdf' })])
        if (path === `/download/${pdf}/rmdoc`) return new Response(book)
        if (path === `/download/${journal}/rmdoc`) return new Response(notes)
        throw Error('Unexpected request')
    }, async (origin, output, requests) => {
        const saved = await runCli(origin, '--output', output)
        expect(saved.code).toBe(1)
        expect(saved.stderr).toContain('Do not reset')
        expect(saved.stderr).toContain('"筆"')
        const report = await verifyStockBackup(output)
        expect(report.downloadComplete).toBe(true)
        expect(report.saved).toBe(2)
        expect(report.overUsbImportLimit).toBe(1)
        expect((await readFile(join(output, 'library/筆.rmdoc'))).equals(book)).toBe(true)
        report.overUsbImportLimit = 0
        for (const doc of report.documents) delete doc.overUsbImportLimit
        await writeFile(join(output, 'manifest.json'), JSON.stringify(report))
        requests.length = 0
        for (const args of [['--before-reset'], ['--dry-run'], ['--yes', '--to-root']]) {
            const result = await runCommand(origin, 'restore', ['--input', output, ...args])
            expect(result.code).toBe(1)
            expect(result.stderr).toContain('100 MB')
            expect(result.stderr).toContain('"筆"')
        }
        expect(requests).toEqual([])
    })
}, 30_000)

test('rejects ZIPs with corrupt data, missing PDF assets or wrong document IDs; never follows redirects', async () => {
    await withTablet((path) => {
        if (path === '/documents/') return Response.json([
            entry(journal, 'bad checksum'), entry(pdf, 'missing PDF'),
            entry(second, 'wrong archive'), entry('00d41005-0053-4602-96e9-264c976f1d48', 'redirect'),
        ])
        if (path === `/download/${journal}/rmdoc`) return new Response(archive(journal, undefined, true))
        if (path === `/download/${pdf}/rmdoc`) return new Response(archive(pdf, 'missing-pdf'))
        if (path === `/download/${second}/rmdoc`) return new Response(archive(journal))
        return new Response('not local', { status: 302, headers: { Location: '/must-not-follow' } })
    }, async (origin, output, requests) => {
        expect(await backupLibrary({ output }, origin)).toBe('incomplete')
        const report = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'))
        expect(report.downloadComplete).toBe(false)
        expect(report.documents.map((x: any) => x.error)).toEqual([
            'Archive checksum did not match',
            'Archive is missing the original document',
            'Archive is missing native document metadata or content',
            'USB interface returned HTTP 302',
        ])
        expect(requests).not.toContain('/must-not-follow')
        expect(await readdir(join(output, 'library'))).toEqual([])
    })
})

test('keeps duplicate long Unicode names valid on decomposing filesystems', async () => {
    const name = '👩'.repeat(60)
    await withTablet((path) => {
        if (path === '/documents/') return Response.json([entry(journal, name), entry(pdf, name)])
        return new Response(archive(path.split('/')[2]!))
    }, async (origin, output) => {
        expect(await backupLibrary({ output }, origin)).toBe('complete')
        const files = await readdir(join(output, 'library'))
        expect(files).toHaveLength(2)
        expect(files.every((file) => Buffer.byteLength(file.normalize('NFD')) <= 255)).toBe(true)
        const report = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'))
        expect(report.documents.map((row: any) => row.document.sourcePath)).toEqual([[name], [name]])
    })
})

test('fails closed on an inaccessible folder or an empty root', async () => {
    for (const rows of [[], [entry(folder, 'unavailable', { Type: 'CollectionType' })]]) {
        await withTablet((path) => path === '/documents/' ? Response.json(rows) : new Response('Offline', { status: 503 }),
            async (origin, output) => {
                await expect(backupLibrary({ output }, origin)).rejects.toThrow(rows.length ? 'Could not list "unavailable"' : 'No documents found')
                await expect(readdir(output)).rejects.toThrow('ENOENT')
            },
        )
    }
})

test('a file changing while the USB export runs prevents a complete backup report', async () => {
    let version = 0
    await withTablet((path) => path === '/documents/' ? Response.json([entry(journal, 'edited', { Version: ++version })])
        : new Response(archive(journal)), async (origin, output) => {
        expect(await backupLibrary({ output }, origin)).toBe('incomplete')
        const report = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'))
        expect(report.downloadComplete).toBe(false)
        expect(report.verificationError).toContain('changed during backup')
        expect(report.saved).toBe(1)
    })
})

test('a cut-off USB response does not leave a published or partial archive', async () => {
    const data = archive(journal)
    await withTablet((path) => {
        if (path === '/documents/') return Response.json([entry(journal, 'interrupted')])
        return new Response(new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(data.subarray(0, 32))
                setTimeout(() => controller.error(Error('fixture disconnected')), 20)
            },
        }), { headers: { 'Content-Length': String(data.length + 10_000) } })
    }, async (origin, output) => {
        const result = await runCli(origin, '--output', output)
        expect(result.code).toBe(1)
        expect(result.stderr).toContain('Not saved: "interrupted"')
        const report = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'))
        expect(report.downloadComplete).toBe(false)
        expect(report.saved).toBe(0)
        expect(await readdir(join(output, 'library'))).toEqual([])
    })
})

test.each([
    ['Enter selects the recommended backup', '\r', true],
    ['No declines', 'n\r', false],
    ['EOF is not consent', '\x04', false],
] as const)('interactive backup: %s', async (_description, input, accepted) => {
    const note = archive(journal)
    await withTablet(path => path === '/documents/'
        ? Response.json([entry(journal, 'notebook', { sizeInBytes: 1234 })])
        : new Response(note),
    async (origin, output, requests) => {
        const result = await runCliAtTerminal(origin, input, '--output', output)
        expect(result.code).toBe(0)
        expect(result.replied).toBe(true)
        expect(result.transcript).toContain('Reported on-device size: 1,234 bytes. Archive sizes may differ.')
        expect(result.transcript).toContain('Available on the destination drive: 2,097,152 bytes.')
        expect(result.transcript).toContain('Back up before enabling Developer Mode? (Recommended) [Y/n]')
        expect(result.transcript.indexOf('Available on the destination drive')).toBeLessThan(result.transcript.indexOf('[Y/n]'))
        if (accepted) {
            expect(result.transcript).toContain('Saved 1 of 1 file(s)')
            expect(requests).toEqual(['/documents/', `/download/${journal}/rmdoc`, '/documents/'])
            expect(await readFile(join(output, 'library', 'notebook.rmdoc'))).toEqual(note)
        } else {
            expect(result.transcript).toContain('Backup skipped. No files were saved.')
            expect(result.transcript).toContain('Do not enable Developer Mode without a verified backup.')
            expect(result.transcript).not.toContain('Saved 1 of 1 file(s)')
            expect(requests).toEqual(['/documents/'])
            await expect(readdir(output)).rejects.toThrow('ENOENT')
        }
    })
})

test.each([
    ['insufficient estimate', '2', true],
    ['unavailable lookup', 'unknown', true],
    ['zero free bytes', '0', false],
] as const)('scripted backup: presents capacity without claiming archives will fit (%s)', async (_label, available, acceptsWrites) => {
    await withTablet(path => path === '/documents/' ? Response.json([
        entry(journal, 'known', { sizeInBytes: 1234 }), entry(second, 'unknown'),
    ]) : new Response(archive(path.split('/')[2]!)),
    async (origin, output, requests) => {
        const result = await runCliWithFixture(origin, { WEFT_TEST_USB_AVAILABLE_BLOCKS: available }, '--output', output)
        expect(result.code).toBe(acceptsWrites ? 0 : 1)
        const outputText = result.stdout + result.stderr
        expect(outputText).toContain(`Backup destination: ${output}`)
        expect(outputText).toContain('1,234 bytes (size unknown for 1 file(s)). Archive sizes may differ.')
        expect(outputText).not.toContain('[Y/n]')
        if (available === 'unknown') expect(result.stderr).toContain('Could not check available space')
        if (available === '2') {
            expect(result.stdout).toContain('Available on the destination drive: 1,024 bytes.')
            expect(result.stderr).toContain('The drive has less free space than the tablet reports.')
        }
        if (acceptsWrites) {
            expect(result.stdout).toContain('Saved 2 of 2 file(s)')
            expect(requests).toEqual(['/documents/', `/download/${journal}/rmdoc`, `/download/${second}/rmdoc`, '/documents/'])
        } else {
            expect(result.stderr).toContain('No free space on the destination drive. Nothing was backed up.')
            expect(requests).toEqual(['/documents/'])
            await expect(readdir(output)).rejects.toThrow('ENOENT')
        }
    })
})

test('running out of space mid-export stops downloads and keeps only finished archives', async () => {
    await withTablet(path => path === '/documents/' ? Response.json([
        entry(journal, 'saved'), entry(second, 'disk full'), entry(pdf, 'not attempted'),
    ]) : new Response(archive(path.split('/')[2]!)),
    async (origin, output, requests) => {
        const result = await runCliWithFixture(origin, { WEFT_TEST_USB_DISK_FULL_FOR: second }, '--output', output)
        expect(result.code).toBe(1)
        expect(result.stderr).toContain('The destination ran out of space. Stopped downloading')
        expect(result.stderr).toContain('Backup incomplete. Do not enable Developer Mode')
        expect(requests).toEqual(['/documents/', `/download/${journal}/rmdoc`, `/download/${second}/rmdoc`])
        expect(await readdir(join(output, 'library'))).toEqual(['saved.rmdoc'])
        expect((await readdir(output)).some(name => name.endsWith('.partial'))).toBe(false)
        const report = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'))
        expect(report.downloadComplete).toBe(false)
        expect(report.saved).toBe(1)
        expect(report.documents[2].error).toBe('Not attempted: the destination ran out of space.')
    })
})

test('running out of space on the final report leaves the original incomplete manifest', async () => {
    await withTablet(path => path === '/documents/' ? Response.json([entry(journal, 'saved')])
        : new Response(archive(journal)),
    async (origin, output) => {
        const result = await runCliWithFixture(origin, { WEFT_TEST_USB_DISK_FULL_FOR: 'manifest' }, '--output', output)
        expect(result.code).toBe(1)
        expect(result.stderr).toContain('The destination ran out of space. Backup incomplete')
        expect(result.stdout).not.toContain('Saved 1 of 1 file(s)')
        expect(await readdir(join(output, 'library'))).toEqual(['saved.rmdoc'])
        const report = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'))
        expect(report.downloadComplete).toBe(false)
    })
})

test('desktop backup requires its loopback origin and session and verifies saved bytes', async () => {
    const note = archive(journal)
    await withTablet(path => path === '/documents/' ? Response.json([entry(journal, 'Notebook')]) : new Response(note),
        async (origin, output, requests) => {
            const wizard = startBackupWizard(origin)
            const base = wizard.url.origin
            try {
                const html = await fetch(base).then(response => response.text())
                const token = html.match(/name="weft-wizard-session" content="([a-f0-9]{64})"/)![1]!
                const post = (path: string, body?: object, selectedOrigin = base, key = token) => fetch(base + path, {
                    method: 'POST',
                    headers: { origin: selectedOrigin, 'x-weft-wizard-session': key, 'content-type': 'application/json' },
                    body: body ? JSON.stringify(body) : undefined,
                })
                expect((await post('/scan', { output }, 'http://other.invalid')).status).toBe(403)
                expect((await post('/scan', { output }, base, '0'.repeat(64))).status).toBe(403)
                expect((await post('/backup')).status).toBe(409)
                expect(requests).toEqual([])
                const finished = async () => {
                    for (let attempt = 0; attempt < 100; attempt++) {
                        const state = await (await post('/state')).json()
                        if (!state.phase) return state
                        await Bun.sleep(20)
                    }
                    throw Error('Timed out waiting for the local backup fixture')
                }
                expect((await post('/scan', { output })).status).toBe(202)
                expect((await finished()).inventory).toHaveLength(1)
                expect(requests).toEqual(['/documents/'])
                expect((await post('/backup')).status).toBe(202)
                const done = await finished()
                expect(done.freshBackup).toBe(true)
                expect(done.report.downloadComplete).toBe(true)
                expect(done.report.documents[0].archiveType).toBe('notebook')
                expect(done.report.documents[0].archiveSha256).toMatch(/^[a-f0-9]{64}$/)
                expect(await readFile(join(output, 'library/Notebook.rmdoc'))).toEqual(note)
                expect((await post('/verify', { output })).status).toBe(202)
                const saved = await finished()
                expect(saved.report.downloadComplete).toBe(true)
                expect(saved.freshBackup).toBe(false)

                const manifestPath = join(output, 'manifest.json')
                const original = await readFile(manifestPath, 'utf8')
                const manifest = JSON.parse(original)
                for (const mismatch of [{ saved: 2 }, { totalArchiveBytes: note.length + 1 }, { overUsbImportLimit: 1 }]) {
                    await writeFile(manifestPath, JSON.stringify({ ...manifest, ...mismatch }))
                    await expect(verifyStockBackup(output)).rejects.toThrow('inconsistent archive counts or sizes')
                }
                await writeFile(manifestPath, original)

                const edited = Buffer.from(note)
                edited[12] ^= 1
                await writeFile(join(output, 'library/Notebook.rmdoc'), edited)
                expect((await post('/verify', { output })).status).toBe(202)
                const verified = await finished()
                expect(verified.report.downloadComplete).toBe(false)
                expect(verified.report.documents[0].error).toContain('checksum')
                expect(requests).toEqual(['/documents/', `/download/${journal}/rmdoc`, '/documents/'])
            } finally { wizard.stop(true) }
        })
})

test('saved verification rejects an archive replaced between the checksum and ZIP checks', async () => {
    const note = archive(journal)
    const replacement = archive(journal, undefined, false, '[]')
    expect(replacement).toHaveLength(note.length)
    await withTablet(path => path === '/documents/' ? Response.json([entry(journal, 'Notebook')]) : new Response(note),
        async (origin, output) => {
            expect(await backupLibrary({ output }, origin)).toBe('complete')
            const archivePath = join(output, 'library/Notebook.rmdoc')
            const replacementPath = join(output, 'replacement.rmdoc')
            await writeFile(replacementPath, replacement)
            const result = Bun.spawn([
                process.execPath, '--preload', join(import.meta.dir, 'backup-fixture-preload.ts'), '--eval',
                `import { verifyStockBackup } from ${JSON.stringify(join(import.meta.dir, '../src/backup.ts'))};
                console.log(JSON.stringify(await verifyStockBackup(${JSON.stringify(output)})));`,
            ], {
                env: { ...process.env, WEFT_TEST_REPLACE_SAVED_ARCHIVE: replacementPath }, stdout: 'pipe', stderr: 'inherit',
            })
            const report = await new Response(result.stdout).json()
            expect(await result.exited).toBe(0)
            expect(await readFile(archivePath)).toEqual(replacement)
            expect(report.downloadComplete).toBe(false)
            expect(report.documents[0].error).toContain('changed while it was being checked')
        })
})

function disposablePdf() {
    const marks = '0.5 G 1 w 72 650 m 540 650 l S\n'
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 4 0 R >>',
        `<< /Length ${marks.length} >>\nstream\n${marks}endstream`,
    ]
    let body = '%PDF-1.4\n'
    const offsets = objects.map((object, index) => {
        const offset = body.length
        body += `${index + 1} 0 obj\n${object}\nendobj\n`
        return offset
    })
    const xref = body.length
    return Buffer.from(body + `xref\n0 5\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`)
}

test.each([1, 2])('CLI restores editable annotations when stock rekeys a format v%s PDF', async (version) => {
    const root = await mkdtemp(join(tmpdir(), 'weft-test-restore-'))
    const output = join(root, 'backup')
    const original = disposablePdf()
    const author = 'f324a5e8-0594-4fca-a10a-220ee2b53d81'
    const ink = RmDocument.empty(author)
    const stroke = ink.appendLine({
        kind: 'line', tool: Pen.MARKER_2, color: PenColor.BLACK, thicknessScale: 2,
        startingLength: 0, timestamp: crdtId(0, 1), moveId: null,
        points: polylineToPoints([{ x: 100, y: 120 }, { x: 150, y: 210 }], { width: 40 }),
    }, { authorUuid: author })
    const sourcePage = 'a2413260-583e-4252-953f-0af8ac35291d'
    const restoredPage = '25754da4-2b5f-475d-baae-893cf09fdc04'
    const content = (id: string, redirection = 0) => version === 1
        ? { formatVersion: version, pages: [id], redirectionPageMap: [redirection] }
        : { formatVersion: version, cPages: {
            lastOpened: { value: id }, pages: [{ id, redir: { value: redirection } }],
            uuids: [{ first: author, second: 1 }],
        } }
    const sourceCatalogue = { pageId: sourcePage, content: content(sourcePage) }
    const restoredCatalogue = { pageId: restoredPage, content: content(restoredPage) }
    const stockBytes = archive(pdf, 'pdf', false, ink.serialize(), original, sourceCatalogue)
    let current = stockBytes
    const name = 'Disposable annotated PDF'
    let haveFolder = true
    let savedId = pdf
    let cursor = ''
    let posts = 0
    let uploadResponse = 200
    let immediatelyVisible = true
    let readback = archive(second, 'pdf', false, ink.serialize(), original, restoredCatalogue)
    const server = Bun.serve({
        hostname: '127.0.0.1', port: 0,
        async fetch(req) {
            const path = new URL(req.url).pathname
            if (path === '/documents/') {
                cursor = ''
                return Response.json(haveFolder ? [entry(folder, 'Restored folder', { Type: 'CollectionType' })] : [])
            }
            if (path === `/documents/${folder}`) {
                cursor = folder
                return Response.json(savedId ? [entry(savedId, name, { Parent: folder, fileType: 'pdf' })] : [])
            }
            if (path === `/download/${pdf}/rmdoc`) return new Response(current)
            if (path === `/download/${second}/rmdoc`) return new Response(readback)
            if (path === '/upload') {
                posts++
                expect(cursor).toBe(folder)
                expect(req.headers.get('origin')).toBe('http://10.11.99.1')
                const file = (await req.formData()).get('file')
                if (!(file instanceof File) || file.name !== `${name}.rmdoc`) return new Response(null, { status: 400 })
                expect(Buffer.from(await file.arrayBuffer())).toEqual(stockBytes)
                if (immediatelyVisible) savedId = second
                return new Response(null, { status: uploadResponse })
            }
            return new Response(null, { status: 404 })
        },
    })
    const runRestore = async (...args: string[]) => {
        const cmd = cliCommand(['--input', output, ...args], 'restore')
        const child = Bun.spawn(cmd, {
            env: { ...process.env, WEFT_TEST_USB_FIXTURE: server.url.origin }, stdout: 'pipe', stderr: 'pipe',
        })
        const [status, err] = await Promise.all([child.exited, new Response(child.stderr).text()])
        return { status, err }
    }
    try {
        expect((await runCli(server.url.origin, '--output', output)).code).toBe(0)
        expect(await runRestore('--before-reset')).toEqual({ status: 0, err: '' })
        // The USB inventory can stay unchanged while the PDF annotations change.
        current = archive(pdf, 'pdf', false, RmDocument.empty(author).serialize(), original, sourceCatalogue)
        expect(await runRestore('--before-reset')).toMatchObject({ status: 1, err: expect.stringContaining('Do not reset') })
        current = stockBytes
        expect(await runRestore('--yes')).toEqual({ status: 0, err: '' })
        expect(posts).toBe(0)
        savedId = ''
        haveFolder = false
        expect((await runRestore('--dry-run')).err).toContain('Create a uniquely named folder')
        haveFolder = true
        expect(await runRestore('--dry-run')).toEqual({ status: 0, err: '' })
        expect(await runRestore()).toMatchObject({ status: 1 })
        expect(posts).toBe(0)
        const path = join(output, 'library', 'Restored folder', `${name}.rmdoc`)
        await writeFile(path, Buffer.concat([stockBytes, Buffer.from('changed')]))
        expect((await runRestore('--yes')).err).toContain('archive size changed')
        expect(posts).toBe(0)
        await writeFile(path, stockBytes)
        expect(await runRestore('--yes')).toEqual({ status: 0, err: '' })
        expect(posts).toBe(1)
        const marker = join(output, `.weft-restore-${pdf}.pending`)
        expect(await Bun.file(marker).exists()).toBe(false)
        expect(await runRestore('--yes')).toEqual({ status: 0, err: '' })
        expect(posts).toBe(1)

        const response = await fetch(`${server.url.origin}/download/${second}/rmdoc`)
        const zip = await fromBufferPromise(Buffer.from(await response.arrayBuffer()), { autoClose: false })
        try {
            const members = new Map<string, Buffer>()
            for await (const member of zip.eachEntry()) {
                const stream = await zip.openReadStreamPromise(member)
                members.set(member.fileName, Buffer.from(await new Response(stream).arrayBuffer()))
            }
            expect(members.get(`${second}.pdf`)).toEqual(original)
            const restored = RmDocument.parse(members.get(`${second}/${restoredPage}.rm`)!)
            expect([...restored.tree().walk()].filter(([, shape]) => isLine(shape))).toHaveLength(1)
            expect(restored.tombstone(stroke.itemId)).toBe(true)
            const edited = RmDocument.parse(restored.serialize())
            expect([...edited.tree().walk()].filter(([, shape]) => isLine(shape))).toHaveLength(0)
        } finally {
            zip.close()
        }

        // The device imports the archive but never acknowledges it. A retry
        // stops while the first copy is invisible, then verifies it when it appears.
        savedId = ''
        uploadResponse = 503
        immediatelyVisible = false
        expect((await runRestore('--yes')).err).toContain('this upload may have completed')
        expect(posts).toBe(2)
        expect((await runRestore('--yes')).err).toContain('earlier upload is unconfirmed')
        expect(posts).toBe(2)
        savedId = second
        expect(await runRestore('--yes')).toEqual({ status: 0, err: '' })
        expect(posts).toBe(2)
        // Reconnect the original tablet before a reset. This marker would
        // stop the first upload to a newly emptied tablet.
        savedId = pdf
        expect((await runRestore('--before-reset')).err).toContain('Do not reset')
        savedId = ''
        expect((await runRestore('--dry-run')).err).toContain('earlier upload is unconfirmed')
        expect(posts).toBe(2)
        await rm(marker)

        // The listing can report a successful import even if it lost the ink.
        savedId = ''
        uploadResponse = 200
        immediatelyVisible = true
        readback = archive(second, 'pdf', false, RmDocument.empty(author).serialize(), original, restoredCatalogue)
        expect((await runRestore('--yes')).err).toContain('native contents did not match the backup')
        expect(posts).toBe(3)
        expect((await runRestore('--yes')).err).toContain('native contents differ')
        expect(posts).toBe(3)
        await rm(marker)

        savedId = ''
        readback = archive(second, 'missing-pdf', false, ink.serialize())
        expect((await runRestore('--yes')).err).toContain('missing the original document')
        expect(posts).toBe(4)

        await rm(marker)
        savedId = ''
        readback = archive(second, 'pdf', false, ink.serialize(), original, { pageId: restoredPage, content: content(restoredPage, -1) })
        expect((await runRestore('--yes')).err).toContain('native contents did not match the backup')
        expect(posts).toBe(5)
    } finally {
        server.stop(true)
        await rm(root, { recursive: true, force: true })
    }
})

test('same-title sibling folders keep both backups but stop USB restore before tablet access', async () => {
    const parent = crypto.randomUUID()
    const notes = archive(journal)
    const book = archive(pdf, 'pdf')
    let empty = false
    await withTablet(path => {
        if (path === '/documents/') return Response.json(empty ? [] : [entry(parent, 'Work', { Type: 'CollectionType' })])
        if (path === `/documents/${parent}`) return Response.json([folder, second].map(id =>
            entry(id, 'Drafts', { Type: 'CollectionType', Parent: parent })))
        if (path === `/documents/${folder}`) return Response.json([entry(journal, 'Notes', { Parent: folder })])
        if (path === `/documents/${second}`) return Response.json([entry(pdf, 'Book', { Parent: second, fileType: 'pdf' })])
        if (path === `/download/${journal}/rmdoc`) return new Response(notes)
        if (path === `/download/${pdf}/rmdoc`) return new Response(book)
        throw Error('Unexpected tablet request')
    }, async (origin, output, requests) => {
        const saved = await runCli(origin, '--output', output)
        expect(saved.code).toBe(1)
        expect(saved.stderr).toContain('"Work" / "Drafts" (2 folders)')
        expect(saved.stderr).toContain('Do not reset')
        const report = await verifyStockBackup(output)
        expect(report.downloadComplete).toBe(true)
        expect(report.saved).toBe(2)
        expect(report.folders).toHaveLength(3)
        expect(await readFile(join(output, 'library/Work/Drafts/Notes.rmdoc'))).toEqual(notes)
        expect(await readFile(join(output, `library/Work/Drafts [${second}]/Book.rmdoc`))).toEqual(book)

        requests.length = 0
        const restore = (...args: string[]) => runCommand(origin, 'restore', ['--input', output, ...args])
        for (const flag of ['--before-reset', '--dry-run', '--yes']) {
            const result = await restore(flag)
            expect(result.code).toBe(1)
            expect(result.stderr).toContain('"Work" / "Drafts" (2 folders)')
        }
        expect(requests).toEqual([])
        empty = true
        const flat = await restore('--to-root', '--dry-run')
        expect(flat.code).toBe(0)
        expect(flat.stdout).toContain('Would import 2 native document(s) into My files')
        expect(requests).toEqual(['/documents/'])
    })
})

test('restores same-title documents one for one, preferring exact original IDs', async () => {
    const title = 'Same title'
    const newId = folder
    let ids = [journal, pdf]
    let posts = 0
    const root = await mkdtemp(join(tmpdir(), 'weft-duplicate-restore-'))
    const output = join(root, 'backup')
    const server = Bun.serve({
        hostname: '127.0.0.1', port: 0,
        async fetch(request) {
            const path = new URL(request.url).pathname
            if (path === '/documents/') return Response.json(ids.map(id => entry(id, title)))
            if (path === '/upload') {
                const file = (await request.formData()).get('file')
                expect(file).toBeInstanceOf(File)
                expect((file as File).name).toBe(`${title} [${pdf}].rmdoc`)
                ids.unshift(newId)
                posts++
                return new Response(null, { status: 201 })
            }
            const id = path.split('/')[2]!
            return ids.includes(id) ? new Response(archive(id)) : new Response(null, { status: 404 })
        },
    })
    try {
        const origin = server.url.origin
        expect((await runCli(origin, '--output', output)).code).toBe(0)
        ids = [journal]
        const log = { log() {} }
        await restoreUsbBackup({ input: output, origin, log, confirm: async () => true })
        expect(ids).toEqual([newId, journal])
        await restoreUsbBackup({ input: output, origin, log, confirm: async () => true })
        expect(posts).toBe(1)
    } finally {
        server.stop(true)
        await rm(root, { recursive: true, force: true })
    }
})

test('pre-reset compares the whole tablet before and after reading, without uploading', async () => {
    const initial = entry(journal, 'Notes')
    const extra = entry(second, 'New document')
    let rows = [initial], changeDuringCheck = false
    await withTablet(path => {
        if (path === '/documents/') return Response.json(rows)
        if (path === '/documents/' + folder) return Response.json([])
        if (changeDuringCheck) rows = [initial, extra]
        return new Response(archive(journal))
    }, async (origin, output) => {
        expect((await runCli(origin, '--output', output)).code).toBe(0)
        const check = (...args: string[]) => runCommand(origin, 'restore', ['--input', output, '--before-reset', ...args])
        expect((await check()).code).toBe(0)
        expect((await check('--yes')).code).toBe(1)
        for (rows of [[initial, extra], [initial, entry(folder, 'Extra', { Type: 'CollectionType' })], [], [entry(second, 'Notes')]]) {
            expect((await check()).stderr).toContain('Do not reset')
        }
        rows = [initial]
        changeDuringCheck = true
        expect((await check()).stderr).toContain('Do not reset')
        changeDuringCheck = false
        rows = [initial, entry(folder, 'Notes', { Type: 'CollectionType' })]
        const blocked = await runCli(origin, '--output', output + '-conflict')
        expect(blocked.code).toBe(1)
        expect(blocked.stderr).toContain('A folder and a document')
    })
})

test.each(['pdf', 'epub', null])('an empty archive type cannot hide a missing %s source in a mixed backup', async fileType => {
    const missing = archive(pdf, undefined, false, '{}', Buffer.from('{}'), {
        pageId: crypto.randomUUID(), content: { fileType: '' },
    })
    await withTablet(path => {
        if (path === '/documents/') return Response.json([entry(journal, 'Good'), entry(pdf, 'Missing', { fileType })])
        if (path === `/download/${journal}/rmdoc`) return new Response(archive(journal))
        if (path === `/download/${pdf}/rmdoc`) return new Response(missing)
        throw Error('Unexpected tablet request')
    }, async (origin, output, requests) => {
        const backup = await runCli(origin, '--output', output)
        expect(backup.code).toBe(1)
        expect(backup.stderr).toContain(fileType ? 'missing the original document' : 'cannot verify the document type')
        requests.length = 0
        expect((await runCommand(origin, 'restore', ['--input', output, '--dry-run'])).code).toBe(1)
        expect(requests).toEqual([])
    })
})
