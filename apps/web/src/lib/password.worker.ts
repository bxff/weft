import { argon2id } from 'hash-wasm'

self.onmessage = async ({ data: [password, salt] }) => {
    try {
        const raw = await argon2id({
            password, salt, memorySize: 65_536, iterations: 3, parallelism: 4, hashLength: 32, outputType: 'binary',
        })
        self.postMessage(await crypto.subtle.importKey('raw', raw.slice(), 'AES-GCM', false, ['encrypt', 'decrypt']))
    } catch { self.postMessage(null) }
}
