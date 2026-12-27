import binary from './wasm.generated.js'

// The standalone SDK must work synchronously in offline browsers, Node
// and workers. The encrypted editor already initializes these functions.
export function page_codec(): WebAssembly.Exports {
    const bytes = atob(binary)
    const code = new Uint8Array(bytes.length)
    for (let i = 0; i < code.length; i++) code[i] = bytes.charCodeAt(i)
    return new WebAssembly.Instance(new WebAssembly.Module(code)).exports
}
