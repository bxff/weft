// Xochitl keeps the adjacent page warm. Only an immediate reversal can
// reuse it. Refreshing the current page is not a turn.
export class PageTurns {
    private current: string | undefined
    private previous: string | undefined
    private returned = false

    visit(pages: readonly string[], index: number) {
        const page = pages[index]
        if (page === this.current) return this.returned
        const adjacent = this.current !== undefined &&
            (pages[index - 1] === this.current || pages[index + 1] === this.current)
        this.returned = adjacent && this.previous === page
        this.previous = adjacent ? this.current : undefined
        this.current = page
        return this.returned
    }
}
