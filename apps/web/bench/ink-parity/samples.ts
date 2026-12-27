import cases from './cases.json'
import examples from './examples.json'

export const renderers = [
    ['weft', 'weft'], ['paper-pro', 'Paper Pro'],
    ['librm_lines', 'librm_lines'], ['rmc', 'rmc'],
] as const
export const labels: Record<string, string> = {
    ...Object.fromEntries(examples.map(e => [e.sample, e.label])),
    writing: 'Pencil', pencil: 'Mechanical pencil pressure', brush: 'Paintbrush',
    overlap: 'Highlighter overlap', marker: 'Marker and highlighter', shader: 'Shader pressure',
    ballpoint: 'Pencil curve', mechanical: 'Ballpoint', calligraphy: 'Calligraphy', fineliner: 'Fineliner',
    taps: 'Pen taps', stack: 'Stroke order', alpha: 'White ink', palette: 'Colour palette',
}
// In the writing fixture, coordinates are relative to the captured page.
const words: Record<string, number[]> = {
    writing: [302, 490, 525, 632],
    Ballpoint: [263, 108, 590, 270], Fineliner: [260, 270, 562, 390],
    Marker: [287, 391, 584, 493], 'Mechanical pencil': [315, 622, 668, 742],
    Paintbrush: [285, 742, 750, 879], Highlighter: [298, 879, 664, 1052],
    Calligraphy: [302, 1052, 830, 1205], 'Thin and thick': [290, 1205, 890, 1480],
}
// The fixture names predate the Paper Pro pen names for tool IDs 13–15.
export const groups = [
    { title: 'Writing Tools Test', rows: Object.keys(words) },
    { title: 'Pressure and stroke shape', rows: ['pencil', 'brush', 'shader', 'ballpoint', 'mechanical', 'calligraphy', 'fineliner', 'taps'] },
    { title: 'Colour and stroke order', rows: ['overlap', 'marker', 'stack', 'alpha', 'palette'] },
]
export const drawings = { title: 'Drawings from librm_lines', rows: examples.filter(e => !e.tablet).map(e => e.sample) }
export const captures = { title: 'The same drawings on Paper Pro', rows: examples.filter(e => e.tablet).map(e => e.sample) }
const pages = [...cases, ...examples]
export const pageFor = (id: string) => pages.find(c => c.sample === (id in words ? 'writing' : id))!
export function sourceFor(id: string) {
    const page = pageFor(id)
    if ('file' in page) {
        return 'https://github.com/RedTTGMoss/librm_lines/blob/ccdd08bfdaf46b40d481c5ca71357b1a078b874f/tests/' + page.file.split('/').map(encodeURIComponent).join('/')
    }
}
export function cropFor(id: string) {
    const page = pageFor(id)
    return words[id] ?? page.crop.map((n, i) => n - page.bounds[i % 2])
}
