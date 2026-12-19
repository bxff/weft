export function testLabel(authorUuid: string, clock: number) {
    return {
        shapeId: 'shape:a', kind: 'text' as const, version: { ts: 1, actor: authorUuid }, state: 'live' as const,
        props: { autoSize: true, color: 'black', size: 'm', font: 'draw', textAlign: 'start', w: 40, scale: 1,
            richText: { type: 'doc', attrs: { dir: 'auto' }, content: [{ type: 'paragraph',
                attrs: { dir: 'auto', deviceStyle: null, deviceIndent: null }, content: [{ type: 'text', text: 'A' }] }] } },
        x: 1, y: 2, rotation: 0, renderRevision: 'abc12', browserIndex: 'a1',
        rendered: [{ partKey: 'glyph:0', contentHash: '2:a18f', items: [{ authorUuid, clock }] }],
    }
}
