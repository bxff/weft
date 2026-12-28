// Run with Bun from the repository root. The output is a Markdown audit.
import { readFileSync, writeFileSync } from 'node:fs'
import { snapshot as s } from './inventory'
const rows: string[] = []
const code = (v: string) => '`' + v.replaceAll('|', '&#124;') + '`'
const list = (v: unknown[]) => v.length ? v.map(a => code(String(a))).join(', ') : '—'
const table = (names: string[], items: string[][]) => {
    const row = (cells: string[]) => '| ' + cells.join(' | ') + ' |'
    rows.push('', row(names), row(names.map(() => '---')), ...items.map(row), '')
}
const label = (v: unknown) => typeof v === 'string' && v ? v : JSON.stringify(v)
const { records, styles, actions, tools } = s
const shapes = records.filter(r => r.kind === 'shape')
rows.push('# Installed tldraw ' + s.version + ' and Weft editor inventory', '',
    'This is an offline SDK and source inventory. It does not show that an action is enabled for any particular selection or that the tablet renders it correctly.',
    '', '## Record properties', '',
    'All records have id, typeName, type, props and meta. A new shape has x and y of 0, rotation 0, opacity 1 and isLocked false. Editors supply parentId and index. Bindings also require fromId and toId.',
    'A question mark indicates an optional property. An empty document is one paragraph. The line default below omits generated point indices. Binding terminal is caller-supplied.')
table(['Kind', 'Type', 'Utility', 'Property defaults'], records.map(r => [r.kind, code(r.type), code(r.util), r.fields.map(p => {
    const value = p.key === 'richText' ? 'empty document' : label(p.value)
    return code(p.key + (p.required ? '' : '?') + (value === undefined ? '' : '=' + value))
}).join(', ') || '—']))
for (const [k, v] of Object.entries(s.nested)) rows.push('- ' + code(k) + ' fields include ' + list(v))
for (const [k, v] of Object.entries(s.choices)) rows.push('- ' + code(k) + ' accepts ' + list(v))
rows.push('', 'The binding validator accepted all ' + s.bindingCases + ' terminal × snap × isExact × isPrecise combinations. Each free or straight segment also accepted a missing dimension. Dimension 4 failed for both draw and highlight.',
    '', '## Style values and ordinary pickers', '',
    'Values come from SDK validators. The final column lists values missing from the corresponding standard picker. Some have shortcuts. A shape’s actual default can differ from the style default.')
table(['Style ID', 'Default', 'Applies to', 'Schema values', 'Absent from picker'], Object.entries(styles).map(([k, v]) => [
    code(k), code(v.default), v.shapes.join(', '), v.values.join(', '), v.values.filter(x => !v.picker.includes(x)).join(', ') || '—']))
rows.push('The opacity presets are ' + list(s.opacity) + '. Weft hides the slider and labels the command palette setting as browser only.',
    '', '## Numeric validator probes', '', 'Test inputs were ' + list(s.probes) + '. Only tested values are reported.')
const accepted = new Map<string, string[]>()
for (const [k, v] of Object.entries(s.constraints)) {
    const key = v.join(', ')
    accepted.set(key, [...(accepted.get(key) ?? []), k.replace(/^shape\./, '')])
}
table(['Accepted samples', 'Fields'], [...accepted].map(([k, v]) => [k, v.join(', ')]))
rows.push('## Light theme', '', 'These are browser tokens. Highlight uses separate overlay and underlay passes. The Pro display and RM2 have distinct palettes.')
const colors = ['solid', 'semi', 'fill', 'linedFill', 'pattern', 'noteFill', 'noteText', 'highlightSrgb']
table(['ID', ...colors], Object.entries(s.colors).map(([k, v]) => [k, ...colors.map(name => v[name])]))
rows.push('### Actual fill colors', '', 'The fill name and token name can differ. Semi uses the paper color. Solid uses the semi token. Pattern below is the tile ink before compositing.')
const modes = styles['tldraw:fill']!.values
table(['ID', ...modes], Object.entries(s.fills).map(([k, v]) => [k, ...modes.map(name => v[name])]))
rows.push('## SDK display values at unit scale', '', 'Measurements use getDefaultDisplayValues with default props for each size. Renderer geometry, pen pressure and zoom can change the resulting painted area.')
const sizes = styles['tldraw:size']!.values
table(['Shape', 'Metric', ...sizes], Object.entries(s.metrics).flatMap(([type, m]) => Object.keys(m.s).map(k =>
    [type, k, ...sizes.map(size => String(+m[size][k].toFixed(5)))])))
for (const [k, v] of Object.entries(s.fonts)) rows.push('- ' + code(k) + ' uses ' + code(v))
rows.push('', '## Utility methods', '', 'Each row lists shape utilities returning true on an unlocked default record. The bind row also requires an arrow source. Child checks use a geo child. These are raw utility results. The controller applies additional restrictions such as disabling crop for a native image.')
table(['Method or predicate', 'True on'], [...new Set(shapes.flatMap(r => r.flags))].map(f => [code(f), shapes.filter(r => r.flags.includes(f)).map(r => r.type).join(', ')]))
rows.push('## Utility configuration', '', 'Scalar and per-size options come from each effective ShapeUtil. The note utility hides resize handles and its default resizeMode makes onResize return undefined.')
table(['Shape', 'Settings'], Object.entries(s.settings).map(([type, v]) => [type, Object.entries(v).map(([k, n]) => code(k + '=' + label(n))).join(', ')]))
table(['Alt', 'Ctrl', 'Exact endpoint', 'Ignore targets'], s.modifiers.map(m => [m.alt, m.ctrl, m.exact, m.ignore].map(String)))
rows.push('## Text extensions and controls')
table(['Surface', 'Names'], [
    ['Nodes', list(Object.keys(s.text.nodes))], ['Marks', list(Object.keys(s.text.marks))],
    ['Shape toolbar', list(s.text.shapeControls)], ['Device toolbar', list(s.text.deviceControls)],
    ['Device input and paste rules', list(s.text.deviceRules)], ['Device headings', list(s.text.deviceHeadings)],
])
rows.push('## Entry points', '', 'SDK shortcut declarations use SDK notation. The lists include context-dependent actions. Weft overrides and tool removals have been applied. The JSON retains each original declaration and selection predicate.', '')
const item = (a: typeof tools[number]) => code(a.id + (a.kbd ? ' (' + a.kbd + ')' : ''))
const groups = new Map<string, string[]>()
for (const a of actions.filter(a => !s.removed.actions.includes(a.id))) {
    const name = a.group ?? 'custom'
    groups.set(name, [...(groups.get(name) ?? []), item(a) + (a.gate ? ' if ' + a.gate : '')])
}
const registered = tools.filter(a => !s.removed.tools.includes(a.id))
rows.push('- The overlay dispatcher accepts ' + list(s.syncable) + '.',
    '- The media picker accepts ' + list(s.mimes.images) + '. The video allowlist is empty.',
    '- The editor allows ' + s.maxPages + ' SDK page and ' + s.maxShapes + ' shapes per page.',
    '- Toolbar order is ' + list(s.bar) + '.',
    '- Registered tools are ' + registered.map(item).join(', ') + '.',
    '- The SDK command palette skips ' + list(s.skipTools) + ' in the tools group.',
    '- The general SDK shortcut hook skips ' + list(s.skipKeyboard) + '. Other handlers can service those keys.',
    '- Weft removes tools ' + list(s.removed.tools) + ' and actions ' + list(s.removed.actions) + '. Guests also lose ' + list(s.removed.guest) + '.',
    '', 'The excluded group contains actions with commandPalette false. Some still have shortcuts.')
table(['Palette group', 'Action and shortcut'], [...groups].map(([k, v]) => [k, v.join(', ')]))
rows.push('## Shortcut help', '', 'The shortcut dialog also prints these labels outside the action and tool registries. These strings document key hints. They do not prove native support or successful key handling.')
table(['Dialog entry', 'SDK shortcut text'], Object.entries(s.help.hints).map(([k, v]) => [code(k), code(v)]))
const output = rows.join('\n').trimEnd() + '\n'
if (process.argv[2] === '--check') {
    const expected = readFileSync(process.argv[3]!, 'utf8').split('\n')
    const actual = output.split('\n')
    const i = Array.from({ length: Math.max(expected.length, actual.length) }, (_, i) => i).find(n => expected[n] !== actual[n])
    if (i !== undefined) throw Error('Option inventory drift at line ' + (i + 1) + '\n- ' + expected[i] + '\n+ ' + actual[i])
} else writeFileSync(1, output)
process.exit(0)
