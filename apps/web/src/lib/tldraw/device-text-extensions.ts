import { deviceSelection, formatDeviceRows, restructureDeviceRows, toggleSelectedTasks } from './device-text-commands'
import { parseDeviceIndent } from './device-text-richtext'
import { metricsFor } from './text-metrics'
import { MAX_LIST_DEPTH, nativeListMarker, nativeListProperty } from './native-list'
import { RM_SCALE } from '@weft/rm-ink'
import { liveInkLayout } from './device-text-live-layout'
import { notesRasterSetup } from './native-notes-text'
import {
    commands,
    Extension,
    extensions,
    getSchema,
    textblockTypeInputRule,
    type AnyExtension,
    type Editor as TextEditor,
    type KeyboardShortcutCommand,
} from '@tiptap/core'
import { Bold } from '@tiptap/extension-bold'
import { Italic } from '@tiptap/extension-italic'
import { DOMParser, Slice, type Mark, type Node, type ParseOptions } from '@tiptap/pm/model'
import { Plugin } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { StarterKit } from '@tiptap/starter-kit'
import { getTipTapDefaultExtensions } from 'tldraw'

/** Keep the native code and skipped list levels across TipTap edits. */
const DeviceStyleAttr = Extension.create({
    name: 'weftDeviceStyle',
    addGlobalAttributes() {
        return [
            {
                types: ['paragraph', 'heading'],
                attributes: {
                    deviceIndent: {
                        default: null,
                        parseHTML: (el: HTMLElement) =>
                            parseDeviceIndent(el.getAttribute('data-device-indent')) ?? null,
                        renderHTML: (attrs: Record<string, unknown>) =>
                            attrs.deviceIndent == null
                                ? {}
                                : { 'data-device-indent': String(attrs.deviceIndent) },
                    },
                    deviceStyle: {
                        default: null,
                        parseHTML: (el: HTMLElement) => {
                            const v = el.getAttribute('data-device-style')
                            return v === null ? null : Number(v)
                        },
                        renderHTML: (attrs: Record<string, unknown>) =>
                            attrs.deviceStyle == null
                                ? {}
                                : { 'data-device-style': String(attrs.deviceStyle) },
                    },
                },
            },
            {
                types: ['listItem', 'taskItem'],
                attributes: {
                    deviceListDepthOffset: {
                        default: null,
                        parseHTML: (el: HTMLElement) =>
                            parseDeviceIndent(el.getAttribute('data-device-list-depth-offset')) ?? null,
                        renderHTML: (attrs: Record<string, unknown>) => {
                            const offset = parseDeviceIndent(attrs.deviceListDepthOffset)
                            return offset ? {
                                'data-device-list-depth-offset': String(offset),
                            } : {}
                        },
                    },
                },
            },
        ]
    },
})

function isDeviceColumn(editor?: TextEditor): boolean {
    const element = editor?.options.element
    return element instanceof HTMLElement && !!element.closest('[data-shape-type="device-text"]')
}

const entryFocusState = new WeakMap<TextEditor, TextEditor['state']>()
const PreserveLabelCaret = Extension.create({
    name: 'weftPreserveLabelCaret',
    addCommands() {
        return {
            focus: (position, options) => (props) => {
                // tldraw also retries focus('end') after mount. Keep the caret
                // if the user has already typed or moved it since entry.
                if (position === 'end' && props.dispatch) {
                    const initial = entryFocusState.get(props.editor)
                    entryFocusState.delete(props.editor)
                    if (
                        initial &&
                        (props.state.doc !== initial.doc || !props.state.selection.eq(initial.selection))
                    ) {
                        return commands.focus(null, options)(props)
                    }
                }
                return commands.focus(position, options)(props)
            },
        }
    },
})

export function toggleDeviceMark(editor: TextEditor, name: 'bold' | 'italic') {
    return editor.chain().focus().toggleMark(name).run()
}

function isDeviceMark(mark: Mark): boolean {
    return mark.type.name === 'bold' || mark.type.name === 'italic'
}

const tabletHeadingLevels = [1, 2, 3] as const

function isUnsupportedHeading(node: Node): boolean {
    return node.type.name === 'heading' && !tabletHeadingLevels.includes(node.attrs.level)
}

// Use the column's supported marks and whitespace rules when parsing clipboard HTML.
const tabletClipboardSchema = getSchema([
    StarterKit.configure({
        blockquote: false,
        bold: false,
        code: false,
        codeBlock: false,
        hardBreak: false,
        heading: { levels: [...tabletHeadingLevels] },
        horizontalRule: false,
        italic: false,
        link: false,
        strike: false,
        underline: false,
    }),
    Bold,
    Italic,
    ...getTipTapDefaultExtensions().filter(ext => ext.name === 'taskItem' || ext.name === 'taskList'),
    DeviceStyleAttr,
    extensions.TextDirection.configure({ direction: 'auto' }),
])

class TabletClipboardParser extends DOMParser {
    override parseSlice(dom: HTMLElement, options: ParseOptions = {}): Slice {
        const context =
            options.context &&
            tabletClipboardSchema
                .nodeFromJSON(options.context.doc.toJSON())
                .resolve(options.context.pos)
        const slice = super.parseSlice(dom, { ...options, context })
        return Slice.fromJSON(this.editorSchema, slice.toJSON())
    }

    constructor(private readonly editorSchema: TextEditor['schema']) {
        super(tabletClipboardSchema, DOMParser.fromSchema(tabletClipboardSchema).rules)
    }
}

function hasUnsupportedMarks(marks: readonly Mark[]): boolean {
    return marks.some((mark) => !isDeviceMark(mark))
}

// The same structural level can be a bullet, number or checkbox. Native
// counters continue across list wrappers and reset at any other paragraph.
// Compute the absolute indent once per item, then subtract its parent's
// padding. The DOM-only attributes never enter a document or journal.
function deviceLists(doc: Node) {
    const decorations: Decoration[] = []
    const counters: number[] = []
    let valid = true, normalize = false
    function visit(node: Node, pos: number, depth: number, inherited: number, padding: number) {
        if (node.isTextblock) {
            nativeListMarker(counters)
            return
        }
        const ordered = node.type.name === 'orderedList'
        const task = node.type.name === 'taskList'
        node.forEach((item, offset) => {
            const at = pos + 1 + offset
            const skipped = Math.max(inherited, parseDeviceIndent(item.attrs.deviceListDepthOffset) ?? 0)
            const level = depth + skipped
            if (level > MAX_LIST_DEPTH) {
                valid = false
                return
            }
            const style = ordered ? level ? 11 : 10 : task ? level ? 8 : 6 : level ? 5 : 4
            const m = metricsFor(style, undefined, nativeListProperty(style, level))
            const marker = nativeListMarker(counters, m.marker?.glyph, level)
            decorations.push(Decoration.node(at, at + item.nodeSize, {
                'data-weft-marker': marker ?? '',
                style: `--weft-item-indent: ${(m.indentInk - padding) * RM_SCALE}px`,
            }))
            item.forEach((child, inner) => {
                if (child.isTextblock && inner > 0) normalize = true
                if (!child.isTextblock) visit(child, at + 1 + inner, depth + 1, skipped, m.indentInk)
            })
        })
    }
    doc.forEach((node, pos) => visit(node, pos, 0, 0, 0))
    return { valid, normalize, decorations: DecorationSet.create(doc, decorations) }
}

const nativeNavigationKeys = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'])

const DeviceInput = Extension.create({
    name: 'weftDeviceInput',
    priority: 1200,
    addKeyboardShortcuts(): Record<string, KeyboardShortcutCommand> {
        if (!isDeviceColumn(this.editor)) return {}
        return {
            'Mod-b': () => toggleDeviceMark(this.editor, 'bold'),
            'Mod-i': () => toggleDeviceMark(this.editor, 'italic'),
            'Mod-Shift-7': () => formatDeviceRows(this.editor, 'orderedList'),
            'Mod-Shift-8': () => formatDeviceRows(this.editor, 'bulletList'),
            'Mod-Shift-9': () => formatDeviceRows(this.editor, 'taskList'),
            'Mod-Alt-0': () => formatDeviceRows(this.editor, 0),
            'Mod-Alt-1': () => formatDeviceRows(this.editor, 1),
            'Mod-Alt-2': () => formatDeviceRows(this.editor, 2),
            'Mod-Alt-3': () => formatDeviceRows(this.editor, 3),
        }
    },
    addProseMirrorPlugins() {
        if (!isDeviceColumn(this.editor)) return []
        const cache = new WeakMap<Node, ReturnType<typeof deviceLists>>()
        const lists = (doc: Node) => {
            let result = cache.get(doc)
            if (!result) {
                result = deviceLists(doc)
                cache.set(doc, result)
            }
            return result
        }
        return [
            ...(notesRasterSetup() ? [liveInkLayout(this.editor.options.element)] : []),
            new Plugin({
                props: {
                    clipboardParser: new TabletClipboardParser(this.editor.schema),
                    decorations: state => lists(state.doc).decorations,
                    handleKeyDown(view, event) {
                        if (
                            event.isTrusted &&
                            !event.isComposing &&
                            !view.composing &&
                            nativeNavigationKeys.has(event.key)
                        ) {
                            // ProseMirror's private focus timestamp guards against the browser
                            // snapping to document start. Yield to actual keyboard navigation.
                            const input = (view as typeof view & { input?: { lastFocus?: number } }).input
                            if (typeof input?.lastFocus === 'number') input.lastFocus = 0
                        }
                        return false
                    },
                },
                appendTransaction(transactions, _, state) {
                    if (!transactions.some(tr => tr.docChanged) || !lists(state.doc).normalize) return null
                    const tr = state.tr
                    return restructureDeviceRows(tr) && tr.docChanged ? tr : null
                },
                filterTransaction(transaction, state) {
                    if (transaction.storedMarks && hasUnsupportedMarks(transaction.storedMarks))
                        return false
                    if (!transaction.docChanged) return true
                    const start = state.doc.content.findDiffStart(transaction.doc.content)
                    if (start === null) return true
                    const end = state.doc.content.findDiffEnd(transaction.doc.content)?.b ?? start
                    let valid = true
                    transaction.doc.nodesBetween(start, Math.max(start, end), (node) => {
                        if (
                            node.type.name === 'hardBreak' ||
                            isUnsupportedHeading(node) ||
                            hasUnsupportedMarks(node.marks)
                        )
                            valid = false
                        return valid
                    })
                    return valid && lists(transaction.doc).valid
                },
            }),
        ]
    },
})

function skipDevicePlugins(extension: AnyExtension): AnyExtension {
    return extension.extend({
        addProseMirrorPlugins() {
            return isDeviceColumn(this.editor) ? [] : (this.parent?.() ?? [])
        },
    })
}

const stockExtensions = getTipTapDefaultExtensions().map((extension) => {
    if (extension.name === 'starterKit') {
        return extension.extend({
            addExtensions() {
                // The stock link paste handler consumes a pasted URL when text is selected.
                return (
                    this.parent?.().map((child) => {
                        if (child.name === 'link') return skipDevicePlugins(child)
                        if (child.name !== 'heading') return child
                        return child.extend({
                            addInputRules() {
                                if (!isDeviceColumn(this.editor)) return this.parent?.() ?? []
                                return tabletHeadingLevels.map((level) =>
                                    textblockTypeInputRule({
                                        find: new RegExp(`^(#{1,${level}})\\s$`),
                                        type: this.editor.schema.nodes.heading!,
                                        getAttributes: { level },
                                    }),
                                )
                            },
                        })
                    }) ?? []
                )
            },
        })
    }
    if (extension.name === 'wrapSelection' || extension.name === 'literalTyping') {
        return skipDevicePlugins(extension)
    }
    return extension
})

const deviceRules = ['bold', 'italic', 'bulletList', 'orderedList', 'taskItem', 'heading']

export const richTextConfig = {
    extensions: [...stockExtensions, DeviceStyleAttr, DeviceInput, PreserveLabelCaret],
    onBeforeCreate({ editor }: { editor: TextEditor }) {
        if (isDeviceColumn(editor)) {
            const initializeText = editor.options.onCreate
            const original = editor.options.editorProps
            editor.setOptions({
                autofocus: 'end', enableInputRules: deviceRules, enablePasteRules: deviceRules,
                editorProps: {
                    ...original,
                    handleKeyDown(view, event) {
                        if (!view.composing && !event.isComposing && !event.altKey) {
                            // Handle mixed selections before the SDK inserts
                            // literal tabs or completes the current shape.
                            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.shiftKey &&
                                toggleSelectedTasks(view)) return true
                            if (event.key === 'Tab' && !event.metaKey && !event.ctrlKey && deviceSelection(view.state).inList) {
                                return formatDeviceRows(editor, event.shiftKey ? 'outdent' : 'indent')
                            }
                        }
                        return original.handleKeyDown?.call(this, view, event) ?? false
                    },
                },
            })
            queueMicrotask(() => {
                if (editor.isDestroyed) return
                // Start at the toolbar's default caret. Apply any SDK entry hint
                // before typing and prevent TipTap from refocusing on a later frame.
                editor.setOptions({ autofocus: false })
                editor.off('create', initializeText)
                if (editor.view.dom.isConnected) editor.view.focus()
                initializeText({ editor })
                // The SDK still retries focus after entry. Keep any intervening edits or moves.
                entryFocusState.set(editor, editor.state)
            })
            return
        }
        const element = editor.options.element
        if (
            !(element instanceof HTMLElement) ||
            !element.closest('[data-shape-type="text"], [data-shape-type="geo"], [data-shape-type="note"]')
        ) {
            return
        }

        // tldraw captures the entry caret or select-all during the input event.
        // Apply it when that event ends, before TipTap's delayed create/autofocus.
        const initializeLabel = editor.options.onCreate
        editor.setOptions({
            autofocus: false,
            editorProps: {
                ...editor.options.editorProps,
                handleClick(view, position, event) {
                    if (
                        event.detail !== 1 ||
                        event.button !== 0 ||
                        event.shiftKey ||
                        event.metaKey ||
                        event.ctrlKey ||
                        event.altKey
                    ) {
                        return false
                    }
                    const interactive =
                        event.target instanceof Element &&
                        event.target.closest('a, [contenteditable="false"]')
                    if (interactive && view.dom.contains(interactive)) return false
                    if (!view.state.doc.resolve(position).parent.inlineContent) return false
                    // Commit a single-click caret before the next key. Multiple-click
                    // selection belongs to the SDK at entry and the browser inside the editor.
                    return editor.chain().setTextSelection(position).setMeta('pointer', true).run()
                },
            },
        })

        const focusText = () => {
            if (!editor.isDestroyed && editor.view.dom.isConnected) editor.view.focus()
        }
        queueMicrotask(() => {
            if (editor.isDestroyed) return
            editor.off('create', initializeLabel)
            initializeLabel({ editor })
            focusText()
            if (editor.view.hasFocus()) entryFocusState.set(editor, editor.state)

            // Completing the entry click can move focus back to the canvas
            // container or the page body before the first frame.
            const view = editor.view.dom
            const doc = view.ownerDocument
            const canvas = view.closest('.tl-container')
            const restoreEntryFocus = (event: FocusEvent) => {
                if (event.relatedTarget === null || event.relatedTarget === canvas) {
                    queueMicrotask(() => {
                        const active = doc.activeElement
                        if (doc.hasFocus() && (active === doc.body || (canvas && active === canvas))) focusText()
                    })
                }
            }
            view.addEventListener('focusout', restoreEntryFocus, { once: true })
            requestAnimationFrame(() => view.removeEventListener('focusout', restoreEntryFocus))
        })
    },
}
