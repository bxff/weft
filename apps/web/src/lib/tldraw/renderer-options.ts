/** Shared renderer configuration for the application and local SDK comparison. */
import { DEFAULT_THEME, ImageShapeUtil, type TLImageShape } from 'tldraw'
import { RmDrawShapeUtil } from './RmDrawShapeUtil'
import { DeviceTextShapeUtil } from './DeviceTextShapeUtil'
import { richTextConfig } from './device-text-extensions'

// Match the native palette without removing existing SDK color values.
const weftTheme = structuredClone(DEFAULT_THEME)
for (const mode of ['light', 'dark'] as const) {
    const palette = weftTheme.colors[mode]
    palette.orange = structuredClone(palette.red)
    palette['light-violet'] = structuredClone(palette.violet)
}

class NativeImageUtil extends ImageShapeUtil {
    override onBeforeDuplicate(source: TLImageShape, copy: TLImageShape) {
        return { ...copy, meta: { ...copy.meta, weftCopyOf: source.meta.weftCopyOf ?? source.id } }
    }
}

export const weftRendererOptions = {
    shapeUtils: [RmDrawShapeUtil, NativeImageUtil, DeviceTextShapeUtil],
    options: {
        // One z-index band per shape remains within the signed 32-bit range.
        maxShapesPerPage: 32_768,
    },
    themes: { default: weftTheme },
    textOptions: { tipTapConfig: richTextConfig },
}
