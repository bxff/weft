import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import type { Page, Request } from '@playwright/test'
import { APPEND_TYPE, unpackAppend } from '../apps/cloud/src/pack-codec'
import { button } from './notebook'

export const commit = '**/api/encrypted/v3/commit'

export function appendedSaves(request: Request): { writer: string; seq: number; generation: number; commitment: string }[] {
    return request.headers()['content-type'] === APPEND_TYPE
        ? unpackAppend(request.postDataBuffer()!) : request.postDataJSON().saves
}

export function directoryId(page: Page) {
    const id = new URL(page.url()).hash.slice(1).split('/')[0]
    if (!id || !/^[0-9a-f]{32}$/.test(id)) throw Error('Expected an open notebook')
    return id
}

// Ignore resource staging and the encrypted directory
// last-opened update. Only a notebook save can satisfy an edit assertion.
export function notebookAppend(request: Request, directory: string) {
    const match = /^\/api\/encrypted\/v3\/([0-9a-f]{32})\/append$/.exec(new URL(request.url()).pathname)
    return request.method() === 'POST' && !!match && match[1] !== directory
}

type Action = 'covers' | 'nested-covers' | 'photo' | 'blank-paper' | 'status' | 'search' | 'untag'
    | 'edit-pasted-diagram' | 'erase-photo-arrow' | 'photo-arrow-target'
    | 'erase-page' | 'erase-page-native-only'
    | 'cover-scope' | 'prior-raster' | 'old-browser-raster' | 'later-photo' | 'replace-paper' | 'large-text-history' | 'eraser-strokes' | 'redirect-cover' | 'note-cover'
export type LabelErase = ['pierce-label'] | ['erase-glyphs', number, ...number[]]

// Hand the disposable profile to a separate Bun process. Keep the owner
// token and key out of the test arguments, diagnostics and browser storage.
export async function tabletFixture(page: Page, origin: string, generatedLabels = false) {
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw Error('Expected a disposable local relay')
    await page.getByRole('link', { name: 'Settings' }).click()
    await button(page, 'Add tablet').click()
    const save = page.waitForEvent('download')
    await button(page, 'Save tablet profile').click()
    const file = await (await save).path()
    return async (...[action, ...offsets]: [Action] | LabelErase | ['prior-tag' | 'oversized-tag', string]) => {
        const env: NodeJS.ProcessEnv = { HOME: homedir() }
        if (generatedLabels && (action === 'erase-glyphs' || action === 'pierce-label')
            && process.env.WEFT_TEST_PAGE_READER !== undefined)
            env.WEFT_TEST_PAGE_READER = process.env.WEFT_TEST_PAGE_READER
        const { stdout } = await promisify(execFile)(homedir() + '/.bun/bin/bun',
            ['--no-env-file', 'e2e/tablet-fixture.ts', action, origin, file, ...offsets.map(String)], { env })
        return stdout.trim()
    }
}
