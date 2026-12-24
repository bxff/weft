// Invalidations carry no document identifier. A matching card can finish
// its already-started cache-safe work; coalesce new checks behind it,
// without installing an obsolete generation's result.
type Attempt = { scope: string; generation: string; rendering: boolean; cancel(): void }
export class CoverRefresh {
    private active?: Attempt | undefined
    private wanted = ''

    request(scope: string, generation: string) {
        this.wanted = generation
        if (this.active?.scope === scope && (this.active.generation === generation || this.active.rendering)) return false
        this.cancel()
        return true
    }

    begin(scope: string, generation: string, cancel: () => void) {
        const attempt = { scope, generation, cancel, rendering: false }
        this.active = attempt
        return attempt
    }

    startRender(attempt: Attempt) {
        if (!this.publish(attempt)) return false
        attempt.rendering = true
        return true
    }

    publish(attempt: Attempt) {
        return this.active === attempt && this.wanted === attempt.generation
    }

    finish(attempt: Attempt) {
        if (this.active !== attempt) return false
        this.active = undefined
        return this.wanted !== attempt.generation
    }

    cancel() {
        const attempt = this.active
        this.active = undefined
        attempt?.cancel()
    }
}
