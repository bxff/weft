/** Shared renderer configuration for the application and local SDK comparison. */
import { EDITOR_SHAPE_LIMIT } from '@weft/sync-engine'
import { NativeImageUtil } from './NativeImageUtil'
import { RmDrawShapeUtil } from './RmDrawShapeUtil'
import { DeviceTextShapeUtil } from './DeviceTextShapeUtil'
import { PdfHighlightShapeUtil } from './PdfHighlightShapeUtil'
import { richTextConfig } from './device-text-extensions'

export const weftRendererOptions = {
    shapeUtils: [RmDrawShapeUtil, NativeImageUtil, DeviceTextShapeUtil, PdfHighlightShapeUtil],
    options: {
        // One z-index band per shape remains within the signed 32-bit range.
        maxShapesPerPage: EDITOR_SHAPE_LIMIT,
    },
    textOptions: { tipTapConfig: richTextConfig },
}
