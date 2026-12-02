// ISO 15924 aliases for Unicode Script. ECMAScript property escapes
// supply the scalar data, including script changes outside the paint fonts.
const scriptNames = (
    'Latn Grek Cyrl Arab Hebr Deva Thai Laoo Hani Hira Kana Hang Bopo Adlm Aghb Ahom Armi Armn ' +
    'Avst Bali Bamu Bass Batk Beng Bhks Brah Brai Bugi Buhd Cakm Cans Cari Cham Cher Chrs Copt ' +
    'Cpmn Cprt Diak Dogr Dsrt Dupl Egyp Elba Elym Ethi Gara Geor Glag Gong Gonm Goth Gran Gujr ' +
    'Gukh Guru Hano Hatr Hluw Hmng Hmnp Hung Ital Java Kali Kawi Khar Khmr Khoj Kits Knda Krai ' +
    'Kthi Lana Lepc Limb Lina Linb Lisu Lyci Lydi Mahj Maka Mand Mani Marc Medf Mend Merc Mero ' +
    'Mlym Modi Mong Mroo Mtei Mult Mymr Nagm Nand Narb Nbat Newa Nkoo Nshu Ogam Olck Onao Orkh ' +
    'Orya Osge Osma Ougr Palm Pauc Perm Phag Phli Phlp Phnx Plrd Prti Rjng Rohg Runr Samr Sarb ' +
    'Saur Sgnw Shaw Shrd Sidd Sind Sinh Sogd Sogo Sora Soyo Sund Sunu Sylo Syrc Tagb Takr Tale ' +
    'Talu Taml Tang Tavt Telu Tfng Tglg Thaa Tibt Tirh Tnsa Todr Toto Tutg Ugar Vaii Vith Wara ' +
    'Wcho Xpeo Xsux Yezi Yiii Zanb'
).split(' ')
const scripts = scriptNames.flatMap(name => {
    // Older browsers can predate some Unicode scripts.
    try { return [new RegExp(`\\p{Script=${name}}`, 'u')] } catch { return [] }
})
const common = /[\p{Script=Common}\p{Script=Inherited}\p{Script=Unknown}]/u
function strongScript(ch: string, preceding?: RegExp) {
    if (common.test(ch)) return
    return preceding?.test(ch) ? preceding : scripts.find(script => script.test(ch))
}

// Qt 6.10 uses UTS #51 presentation sequences from emoji-segmenter 0.4.
// Its standalone modifiers and unpaired regional indicators stay in text.
const base = '(?![\\p{Regional_Indicator}\\p{Emoji_Modifier}])\\p{Emoji}'
const modifier = '\\p{Emoji_Modifier_Base}\\p{Emoji_Modifier}'
const element = `(?:${modifier}|${base}\\uFE0F?)`
const presentation = new RegExp([
    `(?<text>${base}\\uFE0E)`,
    `${element}(?:\\u200D${element})+`,
    '\\p{Regional_Indicator}{2}', '[0-9#*]\\uFE0F\\u20E3',
    '\\u{1F3F4}[\\u{E0030}-\\u{E0039}\\u{E0061}-\\u{E007A}]+\\u{E007F}',
    modifier, `${base}[\\uFE0F\\u20E0]`,
    '(?![\\p{Regional_Indicator}\\p{Emoji_Modifier}])[\\p{Emoji_Presentation}\\p{Emoji_Modifier_Base}]',
].join('|'), 'gu')

/** Qt resolves Script on the entire paragraph before applying emoji
 * presentation, bidi levels, and actual text formatting. A font change
 * inside this range contributes extents to every line touching the item. */
export function textFontItems(text: string, spans: readonly {text: string; bold: boolean; italic: boolean}[], levels?: Uint8Array) {
    const emoji = text.matchAll(presentation)
    let match = emoji.next().value
    let script: RegExp | undefined
    for (const ch of text) {
        script = strongScript(ch)
        if (script) break
    }
    const items: { start: number; end: number }[] = []
    let previous: RegExp | string | undefined
    let lastLevel = -1
    let lastFormat = -1
    let at = 0
    for (const span of spans) {
        const format = Number(span.bold) + 2 * Number(span.italic)
        for (const ch of span.text) {
            if (!/\p{Mark}/u.test(ch)) script = strongScript(ch, script) ?? script
            while (match && at >= match.index + match[0].length) match = emoji.next().value
            const inEmoji = match && at >= match.index && !match.groups?.text
            const current = inEmoji ? 'Emoji' : script
            const level = levels?.[at] ?? 0
            const separate = ch === '\t' || ch === '\u2028' || ch === '\ufffc'
            if (!items.length || current !== previous || level !== lastLevel || format !== lastFormat || separate) {
                items.push({ start: at, end: at + ch.length })
            } else items[items.length - 1]!.end += ch.length
            previous = current
            lastLevel = separate ? -1 : level
            lastFormat = format
            at += ch.length
        }
    }
    return items
}
