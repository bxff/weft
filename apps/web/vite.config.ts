import { sveltekit } from '@sveltejs/kit/vite'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

// No dev proxy: the app talks to a cloud server by absolute URL
// (PUBLIC_CLOUD_URL or the localStorage override). The tablet is a sync agent,
// not an API server, so there is nothing to proxy to.
export default defineConfig({
    envPrefix: ['VITE_', 'PUBLIC_'],
    define: { 'import.meta.env.WEFT_LEGACY_IMPORT': JSON.stringify(process.env.WEFT_LEGACY_IMPORT === '0' ? '0' : '1') },
    // wasm-bindgen loads this asset relative to its generated module.
    server: { fs: { allow: ['../../device/target/revisions/weft_revisions_bg.wasm'] } },
    plugins: [tailwindcss(), sveltekit(), {
        // These URLs must postdate the /_app/404.html rollout. During that
        // rollout some regions still cached the old HTML fallback as JS.
        name: 'weft-pages-chunks',
        apply: 'build',
        augmentChunkHash: () => process.env.PUBLIC_WEFT_PAGES_ORIGIN ? 'pages-asset-404-v2' : undefined,
    }, {
        name: 'weft-shared-worker-assets',
        apply: 'build',
        config: {
            order: 'post',
            handler(config) {
                const output = config.build?.rollupOptions?.output
                if (!output || Array.isArray(output) || !output.assetFileNames) return
                return { worker: { rollupOptions: { output: { assetFileNames: output.assetFileNames } } } }
            },
        },
    }, {
        name: 'weft-relative-dynamic-preloads',
        apply: 'build',
        config: {
            order: 'post',
            handler(config) {
                const renderBuiltUrl = config.experimental?.renderBuiltUrl
                if (!renderBuiltUrl) return
                return {
                    experimental: {
                        renderBuiltUrl(filename, context) {
                            // The shell uses absolute links, but Vite resolves JS preloads from the importing module.
                            if (!context.ssr && context.hostType === 'js') return { relative: true }
                            return renderBuiltUrl(filename, context)
                        },
                    },
                }
            },
        },
    }],
    optimizeDeps: {
        // pre-bundle up front: late discovery mid-session forces a page
        // reload (breaks e2e runs and the first real user interaction)
        include: ['@tiptap/core', '@tiptap/starter-kit'],
    },
})
