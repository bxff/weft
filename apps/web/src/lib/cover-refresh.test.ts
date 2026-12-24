import { expect, test } from 'bun:test'
import { CoverRefresh } from './cover-refresh'

test('global invalidations coalesce behind a same-scope render', () => {
    const work = new CoverRefresh()
    let cancelled = 0
    expect(work.request('near/online', '1')).toBe(true)
    const a = work.begin('near/online', '1', () => cancelled++)
    expect(work.startRender(a)).toBe(true)
    expect(work.publish(a)).toBe(true)
    expect(work.request('near/online', '2')).toBe(false)
    expect(work.request('near/online', '3')).toBe(false)
    expect(cancelled).toBe(0)
    expect(work.publish(a)).toBe(false)
    expect(work.finish(a)).toBe(true)
    expect(work.request('near/online', '3')).toBe(true)
    const b = work.begin('near/online', '3', () => cancelled++)
    expect(work.publish(b)).toBe(true)
    expect(work.finish(b)).toBe(false)
})

test('leaving scope or losing ownership cancels immediately', () => {
    const work = new CoverRefresh()
    let cancelled = 0
    work.request('near/online', '1')
    const a = work.begin('near/online', '1', () => cancelled++)
    expect(work.request('far/offline', '')).toBe(true)
    expect(cancelled).toBe(1)
    expect(work.publish(a)).toBe(false)
    const b = work.begin('far/offline', '', () => cancelled++)
    expect(work.finish(a)).toBe(false)
    expect(work.publish(b)).toBe(true)
    work.cancel()
    expect(cancelled).toBe(2)
    expect(work.publish(b)).toBe(false)
})

test('a queued or probing cover is cancelled before obsolete rendering starts', () => {
    const work = new CoverRefresh()
    let cancelled = 0
    work.request('near/online', '1')
    const queued = work.begin('near/online', '1', () => cancelled++)
    expect(work.request('near/online', '2')).toBe(true)
    expect(cancelled).toBe(1)
    expect(work.startRender(queued)).toBe(false)
})
