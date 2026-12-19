import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { DeviceTextDraft } from './DeviceTextDraft'

const draft = {
    text: 'one\ntwo', richText: { type: 'doc' as const, content: [] },
    problem: 'Couldn’t save device text', editable: true,
}
const noop = () => {}

test('the owner can copy or explicitly discard a rejected draft while the canvas is locked', () => {
    const html = renderToStaticMarkup(<DeviceTextDraft draft={draft} copied={false} copy={noop} discard={noop} />)
    expect(html).toContain(draft.text)
    expect(html).toContain('read-only')
    expect(html).toMatch(/<textarea[^>]*readOnly/i)
    expect(html.match(/<button/g)).toHaveLength(2)
    expect(html).toContain('Copy draft')
    expect(html).toContain('Discard my draft')
    expect(html).not.toContain('Edit draft')
})

test('the live canvas offers correction only for a correctable draft', () => {
    const panel = (editable: boolean) => renderToStaticMarkup(
        <DeviceTextDraft draft={{ ...draft, editable }} copied copy={noop} discard={noop} edit={noop} />)
    expect(panel(true)).toContain('Edit draft')
    expect(panel(true)).toContain('Copied')
    expect(panel(false)).not.toContain('Edit draft')
})
