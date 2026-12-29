import { expect, test } from 'bun:test'
import { nativePaste, unreadableDrawing } from './canvas-paste'
import { mermaidSource } from './paste-diagram'

test('native paste recovers JSON literals and link lists without intercepting the SDK formats', () => {
    function clipboard(text: string, html = '', files: File[] = []) {
        const getData = (type: string) => type === 'text/plain' ? text : html
        return { getData, files } as unknown as DataTransfer
    }
    for (const text of ['42', '0.12', 'false', 'null', '"quoted"', '["A", "B"]', '{"answer":42}',
        '{"example":"excalidraw/clipboard","answer":42}', '"<div data-tldraw>example</div>"',
        'https://one.invalid\nhttps://two.invalid']) {
        expect(nativePaste(clipboard(text))).toEqual({ type: 'text', text })
    }
    const files = [new File(['image'], 'preview.png', { type: 'image/png' })]
    expect(nativePaste(clipboard('', '', files))).toEqual({ type: 'files', files })
    expect(nativePaste(clipboard('labels', '<div data-tldraw>payload</div>', files))).toBeUndefined()
    expect(nativePaste(clipboard('<div data-tldraw>payload</div>'))).toBeUndefined()
    expect(nativePaste(clipboard('{"type":"excalidraw/clipboard","elements":[]}', '', files))).toBeUndefined()
    expect(nativePaste(clipboard('5', '<b>5</b>'))).toBeUndefined()
    expect(nativePaste(clipboard('Two rows\nmore text'))).toBeUndefined()
})

test('recognize a whole Mermaid diagram, leaving ordinary words and mixed Markdown alone', () => {
    for (const text of ['graph LR; A-->B', 'flowchart TD\nA-->B', '%% comment\nsequenceDiagram\nA->>B: Hi',
        'stateDiagram-v2\nA --> B', 'stateDiagram\r\nA --> B', 'mindmap\n  Root\n    Branch']) {
        expect(mermaidSource(text)).toEqual({ source: text, supported: true })
        expect(mermaidSource('```mermaid\n' + text + '\n```')).toEqual({ source: text, supported: true })
    }
    for (const text of ['graph theory', 'pie chart', 'pie recipe\nadd sugar', 'flowchart of results\nSee attached',
        'mindmap of ideas\nfor our team', 'diagram:\ngraph LR; A-->B',
        'Intro\n```mermaid\ngraph LR; A-->B\n```', 'mindmap of ideas', '```ts\nconst a = 8\n```']) {
        expect(mermaidSource(text)).toBeUndefined()
    }
})

test('unrepresentable Mermaid and inputs that can load other resources stay as source', () => {
    for (const source of ['pie\n"Blue": 3', 'pie showData title Colors\n"Blue": 3', 'classDiagram\nclass Item', 'gantt\ntitle Plan',
        '%%{init: {"theme": "dark"}}%%\ngraph TD\nA-->B', 'flowchart LR\nA[<img src="https://remote.invalid/">]',
        'flowchart TD\nA@{ img: "tile" }', 'flowchart TD\nA-->B\nclick A callback',
        'graph TD\nA[' + 'X'.repeat(50_000) + ']']) {
        expect(mermaidSource(source)?.supported).toBe(false)
    }
})

test('a preview file cannot replace a drawing wrapper left undecoded by the SDK', () => {
    const files = [new File(['image'], 'preview.png', { type: 'image/png' })]
    for (const html of ['<div data-tldraw></div>', '<div data-tldraw>one\ntwo</div>',
        '<html><div data-tldraw="">truncated', '<DIV dir="auto" DATA-TLDRAW="">data</DIV>']) {
        expect(unreadableDrawing({ type: 'text', subtype: 'html', data: html })).toBe(true)
        expect(nativePaste({ files, getData: () => html } as unknown as DataTransfer)).toBeUndefined()
    }
    expect(unreadableDrawing({ type: 'text', subtype: 'text', data: '  <div data-tldraw>broken' })).toBe(true)
    expect(unreadableDrawing({ type: 'error', data: null, reason: 'found tldraw data comment but could not parse' })).toBe(true)
    for (const data of ['<div data-tldraw-tools>toolbar</div>', '<div data-other-data-tldraw>text</div>',
        '<span>preview</span>', '&lt;div data-tldraw&gt;']) {
        expect(unreadableDrawing({ type: 'text', subtype: 'html', data })).toBe(false)
    }
    expect(unreadableDrawing({ type: 'text', subtype: 'text', data: 'Write <div data-tldraw>' })).toBe(false)
    expect(unreadableDrawing({ type: 'error', data: null, reason: 'error reading clipboard data' })).toBe(false)
})
