// Coordinates are relative to the homepage crop. The rows are marker, shader
// and highlighter. Each uses the same green, cyan, magenta and yellow samples.
export function swatches(image: { data: ArrayLike<number>; width: number; height: number }) {
    if (image.width !== 158 || image.height !== 52) throw Error('Unexpected palette crop')
    function colour(x: number, y: number) {
        const rgb = [0, 1, 2].map(channel => {
            const values: number[] = []
            for (let row = y - 2; row <= y + 2; row++) {
                for (let col = x - 2; col <= x + 2; col++) {
                    values.push(image.data[(row * image.width + col) * 3 + channel])
                }
            }
            return values.sort((a, b) => a - b)[12].toString(16).padStart(2, '0')
        })
        return '#' + rgb.join('')
    }
    return [26, 78, 131].map(x => [7, 20, 33, 46].map(y => colour(x, y)))
}
