import { Pen } from '@weft/rm-format'
import type { NativeStroke } from '@weft/rm-ink/paper-pro'

// The retained shader has only the newer highlighter's flat end caps.
// Send a page containing the older square caps to the ink worker.
const retainedPens = new Set([
    Pen.PENCIL_2,
    Pen.MARKER_2,
    Pen.BALLPOINT_2,
    Pen.FINELINER_2,
    Pen.FINELINER_1,
    Pen.CALLIGRAPHY,
    Pen.MECHANICAL_PENCIL_2,
    Pen.PAINTBRUSH_2,
    Pen.HIGHLIGHTER_2,
    Pen.SHADER,
])

export function canRetainStroke({ line }: NativeStroke) {
    return !line.grainOrigin && retainedPens.has(line.tool)
}
