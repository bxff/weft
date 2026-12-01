import { expect, test } from '@playwright/test'

const DOC = '11111111-1111-4111-a111-111111111111'
const PAGE = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const SUBJECT = 'user_device_text_recovery'
const ISSUER = 'https://notebook-recovery.example.invalid'
const PROVIDER = 'pk_test_device_text_recovery'

test('a delayed account selection restores its existing native text draft', async ({ page, baseURL }) => {
    const relay = new URL(baseURL!).origin
    const claims = Buffer.from(JSON.stringify({
        iss: ISSUER, sub: SUBJECT, exp: Math.floor(Date.now() / 1000) + 600,
    })).toString('base64url')
    const token = `e2e.${claims}.mock`
    await page.route(relay + '/api/**', route => {
        const headers = route.request().headers()
        if (headers.authorization !== `Bearer ${token}`) return route.continue()
        return route.continue({ headers: { ...headers, authorization: 'Bearer dev:e2e' } })
    })
    await page.addInitScript(({ relay, token, subject, provider }) => {
        localStorage.setItem('weft-server-url', relay)
        localStorage.setItem('weft-clerk-pk', provider)
        let confirm!: () => void
        const confirmed = new Promise<void>(resolve => { confirm = resolve })
        let owner = false
        Object.assign(window, {
            confirmDeviceTextOwner: () => { owner = true; confirm() },
            __WEFT_CLERK_MOCK__: {
                get user() { return owner ? { id: subject } : undefined },
                session: { id: 'synthetic-recovery', getToken: async () => { await confirmed; return token } },
                addListener() {},
            },
        })
    }, { relay, token, subject: SUBJECT, provider: PROVIDER })
    await page.goto('/api/health')
    const scope = encodeURIComponent(JSON.stringify([relay, PROVIDER, JSON.stringify(['clerk', ISSUER, SUBJECT])]))
    const legacyScope = encodeURIComponent(JSON.stringify([relay, `clerk:${SUBJECT}`]))
    const otherScope = encodeURIComponent(JSON.stringify([
        relay, 'pk_test_other', JSON.stringify(['clerk', 'https://other-issuer.example.invalid', SUBJECT]),
    ]))
    const key = `device-text-draft/${scope}/${DOC}/${PAGE}/existing-draft`
    const legacy = `device-text-draft/${legacyScope}/${DOC}/${PAGE}/unknown-owner-draft`
    const other = `device-text-draft/${otherScope}/${DOC}/${PAGE}/other-provider-draft`
    await page.evaluate(async ([key, legacy, other]) => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const open = indexedDB.open('weft', 1)
            open.onupgradeneeded = () => open.result.createObjectStore('pages')
            open.onsuccess = () => resolve(open.result)
            open.onerror = () => reject(open.error)
        })
        try {
            const bytes = (text: string) => new TextEncoder().encode(JSON.stringify({
                type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
            }))
            await new Promise<void>((resolve, reject) => {
                const write = db.transaction('pages', 'readwrite')
                const store = write.objectStore('pages')
                store.put(bytes('Recovered text draft'), key!)
                store.put(bytes('Unattributed old draft'), legacy!)
                store.put(bytes('Different issuer draft'), other!)
                write.oncomplete = () => resolve()
                write.onabort = () => reject(write.error)
            })
        } finally { db.close() }
    }, [key, legacy, other])

    await page.goto(`/app/${DOC}/${PAGE}`)
    const conflict = page.getByTestId('device-text-conflict')
    for (let open = 0; open < 2; open++) {
        if (open) await page.reload()
        await page.waitForFunction(() => Boolean(Reflect.get(window, '__weftController')?.session))
        await expect(conflict).toHaveCount(0)
        await page.evaluate(() => Reflect.get(window, 'confirmDeviceTextOwner')())
        await expect(conflict.getByRole('textbox')).toHaveValue('Recovered text draft')
    }
    await conflict.getByRole('button', { name: 'Discard my draft' }).click()
    await expect(conflict).toHaveCount(0)
    expect(await page.evaluate(async keys => {
        const storage = Reflect.get(window, '__weftController').session.storage
        return Promise.all(keys.map(async key => Boolean(await storage.get(key))))
    }, [key, legacy, other])).toEqual([false, true, true])
})
