import { DEFAULT_EMBED_DEFINITIONS, iconTypes, LANGUAGES, type TLUiAssetUrlOverrides } from 'tldraw'
import sprite from '@tldraw/assets/icons/icon/0_merged.svg?url'
import mono from '../../../static/fonts/projection/WeftOverlayMono.woff?inline'
import monoItalic from '../../../static/fonts/projection/WeftOverlayMonoItalic.woff?inline'
import monoBold from '../../../static/fonts/projection/WeftOverlayMonoBold.woff?inline'
import monoItalicBold from '../../../static/fonts/projection/WeftOverlayMonoBoldItalic.woff?inline'
import sans from '../../../static/fonts/projection/WeftOverlaySans.woff?inline'
import sansItalic from '../../../static/fonts/projection/WeftOverlaySansItalic.woff?inline'
import sansBold from '../../../static/fonts/projection/WeftOverlaySansBold.woff?inline'
import sansItalicBold from '../../../static/fonts/projection/WeftOverlaySansBoldItalic.woff?inline'
import serif from '../../../static/fonts/projection/WeftOverlaySerif.woff?inline'
import serifItalic from '../../../static/fonts/projection/WeftOverlaySerifItalic.woff?inline'
import serifBold from '../../../static/fonts/projection/WeftOverlaySerifBold.woff?inline'
import serifItalicBold from '../../../static/fonts/projection/WeftOverlaySerifBoldItalic.woff?inline'
import draw from '../../../static/fonts/ShantellSans.ttf?inline'
import drawItalic from '../../../static/fonts/projection/WeftOverlayDrawItalic.woff?inline'
import drawBold from '../../../static/fonts/projection/WeftOverlayDrawBold.woff?inline'
import drawItalicBold from '../../../static/fonts/projection/WeftOverlayDrawBoldItalic.woff?inline'

// The canvas and the tablet ink renderer use the same bundled outlines.
// Once the editor loads, changing a label never needs a font download.
export const editorAssets = {
    // The Mac package supplies every locale alongside the editor.
    ...(import.meta.env.WEFT_MAC_EDITOR === '1' && {
        translations: Object.fromEntries(LANGUAGES.map(({ locale }) => [locale, '/translations/' + locale + '.json'])),
    }),
    icons: Object.fromEntries(iconTypes.map((name) => [name, `${sprite}#${name}`])),
    // Weft does not offer embeds. Empty URLs stop the SDK preloading their menu icons.
    embedIcons: Object.fromEntries(DEFAULT_EMBED_DEFINITIONS.map(({ type }) => [type, ''])),
    fonts: {
        tldraw_mono: mono,
        tldraw_mono_italic: monoItalic,
        tldraw_mono_bold: monoBold,
        tldraw_mono_italic_bold: monoItalicBold,
        tldraw_sans: sans,
        tldraw_sans_italic: sansItalic,
        tldraw_sans_bold: sansBold,
        tldraw_sans_italic_bold: sansItalicBold,
        tldraw_serif: serif,
        tldraw_serif_italic: serifItalic,
        tldraw_serif_bold: serifBold,
        tldraw_serif_italic_bold: serifItalicBold,
        tldraw_draw: draw,
        tldraw_draw_italic: drawItalic,
        tldraw_draw_bold: drawBold,
        tldraw_draw_italic_bold: drawItalicBold,
    },
} satisfies TLUiAssetUrlOverrides
