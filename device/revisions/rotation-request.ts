import type { Save } from './browser'
import type { Enrollment } from './client'
import { post } from './stream'

// Match the relay's limit for /api/account/library. Every stream must be
// checked and rotated in one transaction, including archived branches.
const limit = 8 << 20
const tooLarge = () => Object.assign(Error('Key change exceeds the relay size limit'), { status: 413 })

export class RotationRequest {
    private readonly expected: { stream: string; tag: string }[] = []
    private readonly additional: { stream: string; save: Save }[] = []
    private remaining = limit

    // Bound allocations while notebooks are opened one by one. These rows
    // are ASCII. The final packet also includes the directory and envelope.
    private collect<T>(list: T[], item: T) {
        this.remaining -= JSON.stringify(item).length
        if (this.remaining < 0) throw tooLarge()
        list.push(item)
    }

    expect(item: { stream: string; tag: string }) { this.collect(this.expected, item) }
    addCatalogue(stream: string, save: Save) { this.collect(this.additional, { stream, save }) }

    finish(access: Enrollment, save: Save, signal?: AbortSignal) {
        if (this.remaining < 0) throw tooLarge()
        const { expected, additional } = this
        const request = post({ ...access, rotate: true, expected, save, additional }, signal)
        if (typeof request.body !== 'string' || new TextEncoder().encode(request.body).length > limit) throw tooLarge()
        return { request, scopes: expected.map(item => item.stream) }
    }
}
