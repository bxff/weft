// Margins are in framebuffer pixels. High-DPR views retain less offscreen ink.
export function inkMargin(width: number, height: number) {
    const margin = Math.min(width * height > 6_000_000 ? 72 : 192, Math.ceil(Math.min(width, height) / 6))
    return (width + 2 * margin) * (height + 2 * margin) <= 16_777_216 ? margin : 0
}
