// Run from the checkout root with Bun. No network, editor window, credentials or document.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import type { Node, Expression } from 'typescript'

const web = resolve('apps/web')
const load = createRequire(resolve(web, 'package.json'))
const ts: typeof import('typescript') = load('typescript')
const sdk = await import(Bun.resolveSync('tldraw', web))
const version: string = load('./node_modules/tldraw/package.json').version
const { STYLES, getColorStyleItems, getFontStyleItems } = await import(resolve(web, 'node_modules/tldraw/src/lib/styles.tsx'))
const { weftRendererOptions: opts } = await import(resolve(web, 'src/lib/tldraw/renderer-options.ts'))
const lib = 'node_modules/tldraw/src/lib/'
const ui = lib + 'ui/'
const weft = 'src/lib/tldraw/'
const read = (file: string) => readFileSync(resolve(web, file), 'utf8')
const src = (file: string) => ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true)
const sdkActions = src(ui + 'context/actions.tsx')
const sdkTools = src(ui + 'hooks/useTools.tsx')
const app = src(weft + 'TldrawApp.tsx')
const palette = src(ui + 'components/CommandPalette/CommandPaletteGroups.tsx')
const string = (expr: Expression) => { assert(ts.isStringLiteralLike(expr), expr.getText()); return expr.text }
const array = (expr: Expression) => { assert(ts.isArrayLiteralExpression(expr), expr.getText()); return expr.elements }
function walk(node: Node, visit: (n: Node) => void) {
    visit(node)
    ts.forEachChild(node, child => walk(child, visit))
}
function variable(file: Node, id: string) {
    let value: Expression | undefined
    walk(file, n => { if (ts.isVariableDeclaration(n) && n.name.getText() === id) value = n.initializer })
    assert(value, 'Missing declaration ' + id)
    return value
}
function list(file: Node, id: string) {
    let v = variable(file, id)
    if (ts.isAsExpression(v)) v = v.expression
    if (ts.isNewExpression(v)) v = v.arguments![0]!
    return array(v).map(n => ts.isNumericLiteral(n) ? Number(n.text) : string(n))
}
function prop(obj: Expression, key: string) {
    assert(ts.isObjectLiteralExpression(obj), obj.getText())
    const pair = obj.properties.find(p => p.name?.getText() === key)
    if (pair) { assert(ts.isPropertyAssignment(pair)); return pair.initializer }
}

// Read the declaration, not every 'id:' string in the UI translation catalogue.
type Item = { id: string } & Partial<Record<'kbd' | 'group' | 'enabled' | 'available' | 'gate' | 'readonlyOk', string | undefined>>
function entry(obj: Expression, geo?: string): Item {
    const id = geo ?? string(prop(obj, 'id')!)
    let keys = prop(obj, 'kbd')
    while (keys && ts.isConditionalExpression(keys)) {
        const test = keys.condition
        assert(ts.isBinaryExpression(test) && test.left.getText() === 'geo' && test.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken)
        keys = string(test.right) === geo ? keys.whenTrue : keys.whenFalse
    }
    const group = prop(obj, 'commandPalette')
    const compact = (name: string) => prop(obj, name)?.getText().replace(/\s+/g, ' ')
    return {
        id, kbd: keys && keys.getText() !== 'undefined' ? string(keys) : undefined,
        group: !group ? undefined : group.kind === ts.SyntaxKind.FalseKeyword ? 'excluded' : string(prop(group, 'group')!),
        enabled: compact('isEnabled'), available: compact('isAvailable'), readonlyOk: compact('readonlyOk'),
    }
}
const tools = array(variable(sdkTools, 'toolsArray')).flatMap(n => {
    if (!ts.isSpreadElement(n)) return [entry(n)]
    assert(n.getText().includes('GeoShapeGeoStyle.values') && ts.isCallExpression(n.expression))
    const cb = n.expression.arguments[0]!
    assert(ts.isArrowFunction(cb) && ts.isParenthesizedExpression(cb.body))
    const obj = cb.body.expression
    return (sdk.GeoShapeGeoStyle.values as string[]).map(id => entry(obj, id))
})
const actions = array(variable(sdkActions, 'actionItems')).map(n => entry(n))
walk(sdkActions, n => {
    if (!ts.isCallExpression(n) || n.expression.getText() !== 'actionItems.push') return
    let scope: Node = n
    while (!ts.isIfStatement(scope)) scope = scope.parent
    for (const obj of n.arguments) actions.push({ ...entry(obj), gate: scope.expression.getText() })
})
const removed = { tools: new Set<string>(), actions: new Set<string>(), guest: new Set<string>() }
for (const kind of ['uiOverrides', 'guestOverrides'] as const) walk(variable(app, kind), n => {
    if (ts.isDeleteExpression(n)) {
        const v = n.expression
        assert(ts.isElementAccessExpression(v) || ts.isPropertyAccessExpression(v))
        const key = v.expression.getText()
        assert(key === 'tools' || key === 'actions')
        const set = kind === 'guestOverrides' ? removed.guest : removed[key]
        if (ts.isPropertyAccessExpression(v)) set.add(v.name.text)
        else if (ts.isStringLiteral(v.argumentExpression)) set.add(v.argumentExpression.text)
        else {
            let scope: Node = n
            while (!ts.isForOfStatement(scope)) scope = scope.parent
            const items = ts.isIdentifier(scope.expression) ? list(app, scope.expression.text) : array(scope.expression).map(string)
            for (const id of items) { assert(typeof id === 'string'); set.add(id) }
        }
    }
    if (ts.isBinaryExpression(n) && ts.isElementAccessExpression(n.left) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const item = entry(n.right)
        assert.equal(item.id, string(n.left.argumentExpression))
        ;(n.left.expression.getText() === 'tools' ? tools : actions).push({ ...item, gate: 'Weft' })
    }
})
for (const items of [tools, actions]) assert.equal(items.length, new Set(items.map(a => a.id)).size)
const skipKeyboard = list(src(ui + 'hooks/useKeyboardShortcuts.ts'), 'SKIP_KBDS')
const skipTools = list(palette, 'EXCLUDED_TOOLS')
// The shortcut help includes display-only entries with no action registry ID.
const dialog = read(ui + 'components/KeyboardShortcutsDialog/DefaultKeyboardShortcutsDialogContent.tsx')
    + read(weft + 'TldrawApp.tsx').split('function WeftKeyboardShortcutsDialog(')[1]!.split('</DefaultKeyboardShortcutsDialog>')[0]!
const help = {
    actions: [...dialog.matchAll(/<TldrawUiMenuActionItem\s+actionId="([^"]+)"/g)].map(m => m[1]!),
    tools: [...dialog.matchAll(/<TldrawUiMenuToolItem\s+toolId="([^"]+)"/g)].map(m => m[1]!),
    hints: Object.fromEntries([...dialog.matchAll(/<TldrawUiMenuItem\s+id="([^"]+)"[^>]*?kbd="([^"]+)"/g)].map(m => [m[1]!, m[2]!] as const)),
}
const toolbar = read(ui + 'components/Toolbar/DefaultToolbarContent.tsx')
const buttons = new Map([...toolbar.matchAll(/function (\w+ToolbarItem)\(\) \{[^}]*?tool(?:Id)?="([^"]+)"/g)].map(m => [m[1], m[2]]))
const custom = read(weft + 'TldrawApp.tsx').split('function WeftToolbar()')[1]!.split('</DefaultToolbar>')[0]!
const bar = [...custom.matchAll(/<(\w+ToolbarItem)\b|<TldrawUiMenuToolItem toolId="([^"]+)"/g)].map(m => {
    const id = m[2] ?? buttons.get(m[1])
    assert(id && tools.some(t => t.id === id), 'Unresolved toolbar item ' + m[0])
    return id
})
const styles: Record<string, string[]> = Object.fromEntries(Object.entries({
    ...STYLES, color: getColorStyleItems(sdk.DEFAULT_THEME.colors.light), font: getFontStyleItems(sdk.DEFAULT_THEME),
}).map(([key, values]) => [key, (values as {value: string}[]).map(v => v.value)]))
styles.fill = [...styles.fill!, ...styles.fillExtra!]
styles.geo = Object.keys(sdk.defaultGeoTypeDefinitions)
const maxPages = prop(variable(app, 'editorOptions'), 'maxPages')!
assert(ts.isNumericLiteral(maxPages))
const opacity = list(src(ui + 'components/CommandPalette/CommandPaletteStylesGroup.tsx'), 'OPACITIES')
assert.deepEqual(opacity, list(src(ui + 'components/StylePanel/DefaultStylePanelContent.tsx'), 'tldrawSupportedOpacities'))


// Exercise the SDK utilities without mounting an editor. Probe shapes are new,
// isolated, unlocked records. Hooks such as canEdit are context-sensitive.
type Def = { id?: string; values?: string[]; defaultValue?: string; validate(value: unknown): unknown }
type Props = Record<string, Def>
type Ctor = { type: string; props?: Props; new (editor: unknown): any }
const ctor = (vals: Ctor[]) => new Map(vals.map(c => [c.type, c]))
const editor = { getCurrentTheme: () => sdk.DEFAULT_THEME, getBindingsFromShape: () => [] }
const arrow = new sdk.ArrowShapeUtil(editor)
const recordTypes = sdk.createTLSchema().types
const baseDefaults = Object.fromEntries(['shape', 'asset', 'binding'].map(kind => {
    const { id, typeName, ...defaults } = recordTypes[kind].create({ id: kind + ':probe' })
    return [kind, defaults]
}))
const probes = [-1, 0, 0.5, 1, 2]
const numeric = (v: Def) => probes.filter(value => { try { v.validate(value); return true } catch { return false } })
const constraints: Record<string, number[]> = { opacity: numeric(sdk.opacityValidator) }
const schemaStyle = new Map<string, { default: string; values: string[]; picker: string[]; shapes: string[] }>()
function describe(kind: string, util: Ctor, defs: Props = {}) {
    const type = util.type
    const instance = new util(editor)
    const defaults = instance.getDefaultProps()
    const base = kind === 'shape' ? { parentId: 'page:a', index: 'a1' }
        : kind === 'binding' ? { fromId: 'shape:a', toId: 'shape:b' } : {}
    const props = kind === 'binding' ? { ...defaults, terminal: 'end' } : defaults
    const record = recordTypes[kind].create({ id: kind + ':b', ...base, type, props })
    sdk.T.object(defs).validate(props)
    if (kind !== 'shape' || type in sdk.defaultShapeSchemas) recordTypes[kind].validate(record)
    const fields = Object.keys(defs).map(key => {
        const v = defs[key]!
        if (v.id && v.values) {
            const short = v.id.replace(/^tldraw:/, '')
            if (!schemaStyle.has(v.id)) schemaStyle.set(v.id, {
                default: v.defaultValue!, values: [...v.values], picker: styles[short] ?? [], shapes: [],
            })
            const style = schemaStyle.get(v.id)!
            assert.deepEqual(style.values, [...v.values])
            style.shapes.push(type + '.' + key)
            for (const allowed of style.values) v.validate(allowed)
            assert.throws(() => v.validate('__outside_style__'))
        }
        // The SDK generates a fresh second fractional index for each new line.
        const value = type === 'line' && key === 'points' ?
            Object.values(defaults[key]).map((p: any) => [p.x, p.y]) : defaults[key]
        if (typeof value === 'number') constraints[[kind, type, key].join('.')] = numeric(v)
        let required = true
        try { v.validate(undefined); required = false } catch { /* required */ }
        return { key, value, required, style: v.id }
    })
    const flags: string[] = []
    if (kind === 'shape') {
        const bind = { fromShape: { type: 'arrow' }, toShape: record, bindingType: 'arrow', fromShapeType: 'arrow', toShapeType: type }
        if (arrow.canBind(bind) && instance.canBind(bind)) flags.push('bind')
        for (const flag of ['canEdit', 'canResize', 'canResizeChildren', 'canFlip', 'canCrop', 'canSnap',
            'isAspectRatioLocked', 'hideResizeHandles', 'hideRotateHandle', 'canBeLaidOut', 'canScroll',
            'canTabTo', 'canCull', 'canEditInReadonly', 'canEditWhileLocked', 'isFrameLike', 'isExportBoundsContainer',
            'hideSelectionBoundsBg', 'hideSelectionBoundsFg']) {
            if (instance[flag](record, { type: flag === 'canEdit' ? 'unknown' : 'align' })) flags.push(flag)
        }
        for (const op of ['canReceiveNewChildrenOfType', 'canRemoveChildrenOfType']) {
            if (instance[op](record, 'geo')) flags.push(op)
        }
        if (type === 'image') assert.equal(instance.canCrop({ ...record, meta: { rmBrush: 'rm-image' } }), false)
    }
    return { kind, type, util: (util as any).name, fields, flags }
}
const allShapes = ctor([...sdk.defaultShapeUtils, sdk.GroupShapeUtil, ...opts.shapeUtils])
const settings = Object.fromEntries([...allShapes].flatMap(([type, C]) => {
    const entries = Object.entries(new C(editor).options).filter(([, val]) =>
        ['string', 'number', 'boolean'].includes(typeof val) ||
        (val && typeof val === 'object' && Object.keys(val).length > 0 && Object.values(val).every(v => typeof v === 'number')))
    return entries.length ? [[type, Object.fromEntries(entries)]] : []
}))
const modifiers = [false, true].flatMap(alt => [false, true].map(ctrl => {
    const e = { inputs: { getAltKey: () => alt, getCtrlKey: () => ctrl } }
    return { alt, ctrl, exact: arrow.options.shouldBeExact(e), ignore: arrow.options.shouldIgnoreTargets(e) }
}))
const shapeNames = [...new Set([...Object.keys(sdk.defaultShapeSchemas), ...allShapes.keys()])]
const records = [
    ...shapeNames.map(type => describe('shape', allShapes.get(type)!, sdk.defaultShapeSchemas[type]?.props ?? allShapes.get(type)!.props)),
    ...Object.keys(sdk.defaultAssetSchemas).map(type => describe('asset', ctor(sdk.defaultAssetUtils).get(type)!, sdk.defaultAssetSchemas[type].props)),
    ...Object.keys(sdk.defaultBindingSchemas).map(type => describe('binding', ctor(sdk.defaultBindingUtils).get(type)!, sdk.defaultBindingSchemas[type].props)),
]
for (const [id, style] of schemaStyle) {
    assert(style.values.includes(style.default), id)
    assert(style.picker.every(item => style.values.includes(item)), id)
}
// A T.literalEnum exposes a validator, not .values. Read its allowed literals
// from a deliberately rejected value and validate every returned choice.
function literalOptions(v: Def) {
    let message = ''
    try { v.validate('__unknown__') } catch (e) { message = (e as Error).message }
    const literals = /^Expected (.+), got __unknown__$/.exec(message)?.[1]?.split(' or ').map(t => JSON.parse(t))
    assert(literals && literals.length, message)
    for (const value of literals) v.validate(value)
    return literals
}
const segments = sdk.defaultShapeSchemas.draw.props.segments.itemValidator.config
const choices = {
    terminal: literalOptions(sdk.arrowBindingProps.terminal), snap: literalOptions(sdk.arrowBindingProps.snap),
    segment: literalOptions(segments.type), dimensions: literalOptions(segments.dim),
    frameColor: literalOptions(sdk.defaultShapeSchemas.frame.props.color),
}
let bindingCases = 0
for (const terminal of choices.terminal) for (const snap of choices.snap)
    for (const isExact of [true, false]) for (const isPrecise of [true, false]) {
        sdk.T.object(sdk.arrowBindingProps).validate({ terminal, snap, isExact, isPrecise, normalizedAnchor: { x: 0.2, y: 0.8 } })
        bindingCases++
    }
for (const type of ['draw', 'highlight']) {
    const validator = sdk.defaultShapeSchemas[type].props.segments
    for (const kind of choices.segment) for (const dim of [undefined, ...choices.dimensions]) {
        validator.validate([{ type: kind, path: '', dim }])
    }
    assert.throws(() => validator.validate([{ type: 'free', path: '', dim: 4 }]))
}
const nested = {
    deviceLine: Object.keys((allShapes.get('device-text')!.props!.lines as any).itemValidator.config),
    pdfRect: Object.keys((allShapes.get('pdf-highlight')!.props!.rectangles as any).itemValidator.config),
    segment: Object.keys(segments), vector: Object.keys(sdk.arrowBindingProps.normalizedAnchor.config),
    crop: Object.keys(sdk.ImageShapeCrop.config), point: Object.keys(sdk.defaultShapeSchemas.line.props.points.valueValidator.config),
}
const textSchema = sdk.getSchema(opts.textOptions.tipTapConfig.extensions)
const rich = (spec: Record<string, any>) => Object.fromEntries(Object.entries(spec).map(([k, s]) =>
    [k, Object.fromEntries(Object.entries(s.attrs).map(([a, v]: [string, any]) => [a, v.default]))]))
function buttonsIn(file: string, items: string) {
    const names: string[] = []
    walk(variable(src(file), items), n => {
        if (ts.isPropertyAssignment(n) && n.name.getText() === 'name' && ts.isStringLiteral(n.initializer)) names.push(n.initializer.text)
        if (ts.isCallExpression(n) && n.expression.getText() === 'heading') names.push('heading' + n.arguments[0]!.getText())
    })
    return names
}
const extensions = src(weft + 'device-text-extensions.ts')
const text = {
    deviceRules: list(extensions, 'deviceRules'), deviceHeadings: list(extensions, 'tabletHeadingLevels'),
    nodes: rich(textSchema.nodes), marks: rich(textSchema.marks),
    shapeControls: buttonsIn(ui + 'components/Toolbar/DefaultRichTextToolbarContent.tsx', 'actions'),
    deviceControls: buttonsIn(weft + 'DeviceTextToolbar.tsx', 'items'),
}
const syncable = list(src(weft + 'controller.ts'), 'SYNCABLE')
const mimes = { images: list(app, 'ACCEPTED_IMAGE_MIME_TYPES'), videos: list(app, 'NO_VIDEO') }
// Derive numeric metrics from the actual configured shape style resolvers.
const theme = sdk.DEFAULT_THEME
const colors = Object.fromEntries(schemaStyle.get('tldraw:color')!.values.map(name => [name, theme.colors.light[name]]))
const fonts = Object.fromEntries(schemaStyle.get('tldraw:font')!.values.map(name => [name, theme.fonts[name].fontFamily]))
export function display(type: string, patch: Record<string, unknown>) {
    const shape = new (allShapes.get(type)!)(editor)
    const record = { type, props: { ...shape.getDefaultProps(), ...patch } }
    return shape.options.getDefaultDisplayValues(editor, record, theme, 'light')
}
const fills = Object.fromEntries(Object.keys(colors).map(color => [color, Object.fromEntries(
    schemaStyle.get('tldraw:fill')!.values.map(fill => [fill, display('geo', { color, fill }).fillColor]))]))
const metrics = Object.fromEntries(schemaStyle.get('tldraw:size')!.shapes.map(key => {
    const type = key.split('.')[0]!
    const values = schemaStyle.get('tldraw:size')!.values.map(size => {
        const dv = display(type, { size })
        return [size, Object.fromEntries(Object.entries(dv).filter(([, v]) => typeof v === 'number'))]
    })
    return [type, Object.fromEntries(values)]
}))
export const snapshot = {
    baseDefaults, probes, constraints, colors, fills, fonts, metrics, settings, modifiers, maxPages: Number(maxPages.text),
    version, records, nested, choices, bindingCases, text, syncable, mimes,
    styles: Object.fromEntries(schemaStyle), opacity, maxShapes: opts.options.maxShapesPerPage,
    bar, tools, actions, help, skipKeyboard, skipTools, removed: { tools: [...removed.tools], actions: [...removed.actions], guest: [...removed.guest] },
}

if (import.meta.main) {
    writeFileSync(1, JSON.stringify(snapshot, null, 2) + '\n')
    process.exit(0) // Stop after the synchronous inventory has been written.
}
