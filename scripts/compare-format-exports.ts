// Run with Bun. The Paper Pro exports supply the expected characters
// and styles independently of the browser renderer and signed replay.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { linearizeRootText, RmDocument } from '../packages/rm-format/src/index'

type Column = [name: string, page: string, glyphs: [string, number][]]

export function exportedColumns(file: string, count: number): Column[] {
    const bytes = readFileSync(new URL('../fixtures/' + file + '.json.gz', import.meta.url))
    const cases: Column[] = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(bytes)))
    assert.equal(cases.length, count)
    assert.equal(new Set(cases.map(([name]) => name)).size, count)
    return cases
}

export function letters(doc: RmDocument) {
    return linearizeRootText(doc.rootTextBlock!.text).flatMap(p => p.spans.flatMap(s =>
        Array.from(s.text, c => [c, Number(s.bold) + 2 * Number(s.italic)])))
}

// Report every difference, including known ones. A successful two-way
// replay can preserve an incorrect interpretation across every peer.
if (import.meta.main) {
    const cases = [...exportedColumns('format-boundaries', 272), ...exportedColumns('format-neighbours', 40)]
    let mismatches = 0
    for (const [name, encoded, expected] of cases) {
        const actual = letters(RmDocument.parse(Buffer.from(encoded, 'base64')))
        if (Bun.deepEquals(actual, expected)) continue
        console.error(JSON.stringify({ name, expected, actual }))
        mismatches++
    }
    console.log(mismatches, 'differences in', cases.length, 'Paper Pro examples')
    if (mismatches) process.exitCode = 1
}
