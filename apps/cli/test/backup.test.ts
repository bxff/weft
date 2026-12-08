import { expect, test } from 'bun:test'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import { nativeImage, filename as imageName } from './native-image'
import { HEADER_V6 } from '../../../packages/rm-format/src'
import { backupLibrary, verifyStockBackup } from '../src/backup'
import { startBackupWizard } from '../src/desktop'

const journal = '00d41001-0053-4602-96e9-264c976f1d48'
const pdf = '00d41002-0053-4602-96e9-264c976f1d48'
const folder = '00d41003-0053-4602-96e9-264c976f1d48'
const second = '00d41004-0053-4602-96e9-264c976f1d48'

function entry(id: string, name: string, extra = {}) {
    return { ID: id, VissibleName: name, Parent: '', Type: 'DocumentType', Version: 1, ...extra }
}

// Tiny synthetic deflated stock-shaped ZIPs; no user's notes or OS ZIP tool.
function archive(id: string, original?: 'pdf' | 'epub' | 'missing-pdf', failCrc = false, page: string | Uint8Array = '{}', asset?: string) {
    const local: Buffer[] = []
    const central: Buffer[] = []
    let offset = 0
    const members = [`${id}.metadata`, `${id}.content`, `${id}/old-page.rm`]
    if (asset) members.push(asset)
    if (original && original !== 'missing-pdf') members.push(`${id}.${original}`)
    for (const name of members) {
        const filename = Buffer.from(name)
        const data = Buffer.from(name.endsWith('.metadata') ? '{"type":"DocumentType"}'
            : name.endsWith('.content') ? JSON.stringify({ fileType: original === 'missing-pdf' ? 'pdf' : original ?? 'notebook' })
            : name.endsWith('.rm') ? page : '{}')
        const compressed = deflateRawSync(data)
        const header = Buffer.alloc(30)
        header.writeUInt32LE(0x04034b50)
        header.writeUInt16LE(20, 4)
        header.writeUInt16LE(8, 8)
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

function cliCommand(options: string[]) {
    return [
        process.execPath, '--preload', join(import.meta.dir, 'backup-fixture-preload.ts'),
        join(import.meta.dir, '../src/cli.ts'), 'backup', ...options,
    ]
}

async function runCliWithFixture(origin: string, fixture: Record<string, string>, ...options: string[]) {
    const child = Bun.spawn(cliCommand(options), {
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
        await expect(backupLibrary({ output }, origin)).rejects.toThrow('Choose a new folder')
        expect(await readFile(join(output, report.documents[0].document.localPath))).toEqual(noteBytes)
    })
})

test('keeps both complete and incomplete native image archives and verifies old backups', async () => {
    const image = nativeImage(10).scene.serialize()
    const good = archive(journal, undefined, false, image, journal + '/old-page/' + imageName)
    const missing = archive(second, undefined, false, image, second + '/another-page/' + imageName)
    await withTablet(path => path === '/documents/' ? Response.json([entry(journal, 'A'), entry(second, 'B')])
        : new Response(path.includes(journal) ? good : missing), async (origin, output) => {
        expect(await backupLibrary({ output, confirm: async () => true }, origin)).toBe('incomplete')
        const manifest = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'))
        expect(manifest.saved).toBe(2)
        expect(manifest.verificationError).toContain(imageName)
        const damaged = manifest.documents.find((d: any) => d.document.id === second)
        expect(await readFile(join(output, damaged.document.localPath))).toEqual(missing)
        manifest.downloadComplete = true // produced by an older verifier
        delete manifest.verificationError
        delete damaged.archiveIssue
        await writeFile(join(output, 'manifest.json'), JSON.stringify(manifest))
        const verified = await verifyStockBackup(output)
        expect(verified.downloadComplete).toBe(false)
        expect(verified.documents.find(d => d.document.id === journal)?.archiveIssue).toBeUndefined()
        expect(verified.documents.find(d => d.document.id === second)?.archiveIssue).toContain(imageName)
    })
})

test('streams large image-free pages and flags incomplete v6 frames', async () => {
    const block = Buffer.alloc(8 + 32 * 1024 * 1024)
    block.writeUInt32LE(block.length - 8)
    const page = Buffer.concat([HEADER_V6, block])
    const large = archive(journal, undefined, false, page)
    const truncated = archive(second, undefined, false, Buffer.concat([page, Buffer.of(1)]))
    await withTablet(path => path === '/documents/' ? Response.json([entry(journal, 'A'), entry(second, 'B')])
        : new Response(path.includes(journal) ? large : truncated), async (origin, output) => {
        expect(await backupLibrary({ output, confirm: async () => true }, origin)).toBe('incomplete')
        const report = await verifyStockBackup(output)
        expect(report.documents.find(d => d.document.id === journal)?.archiveIssue).toBeUndefined()
        expect(report.documents.find(d => d.document.id === second)?.archiveIssue).toContain('Truncated')
    })
})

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
        expect(result.stderr).toContain('NOT backed up')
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
