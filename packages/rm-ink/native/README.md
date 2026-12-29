# Paper Pro ink rasterization

The browser worker uses this kernel for Pencil, Ballpoint, Marker, Paintbrush, Fineliner, Calligraphy and Mechanical Pencil. It receives page-space stroke points, the camera, the ordered paint color and the public stb permutation from the TypeScript renderer. Shader and Highlighter share the same pixel and stored-alpha buffers through the reference compositor.

The mesh and scanline code mirrors the Paper Pro TypeScript implementations in `src/paper-pro`. Each tile uses the native float32 interpolation order. The per-pixel paper noise table is computed from the permutation at startup. A worker paints directly into its own WebAssembly memory and transfers the finished image to the editor. Unsupported numeric ranges and browsers with WebAssembly disabled use the existing TypeScript implementation.

The worker and row-command kernels take the page orientation as the last argument to `paint` and `event_frame`. Portrait tiles span 810 by 1080 pixels and landscape tiles span 1080 by 810. A crop or a worker strip keeps the orientation of its source page.

Run `sh packages/rm-ink/native/build.sh` with Zig 0.15.2 to reproduce `ink.wasm`. Public CI compares the rebuilt bytes with the committed artifact and tests the two rendering paths on synthetic strokes.

The editor builds its retained stroke meshes once and shades them at the current camera on a WebGL2 canvas. The row-command variant of the kernel supplies native coverage and drawing order for the GPU compositor. Only projections of tiles already exposed by the camera are cached. The worker handles browsers without WebGL2, GPU allocation failures and scenes that need the native Notes compositor.

Run `sh packages/rm-ink/native/build-ordered.sh` with the same Zig version to reproduce `apps/web/src/lib/tldraw/retained-ops.wasm`.
