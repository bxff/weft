interface DocLink {
    title: string
    url: string
    child?: string
}

export const docNav: { title: string; pages: DocLink[] }[] = [
    {
        title: 'Users',
        pages: [
            { title: 'Getting started', url: '/docs' },
            { title: 'Library and PDFs', url: '/docs/library' },
            { title: 'Editing and sync', url: '/docs/editing' },
            { title: 'Try Weft for macOS', url: '/docs/mac' },
            { title: 'Paired sync', url: '/docs/paired-sync' },
            { title: 'Connect an agent', url: '/docs/mcp' },
        ],
    },
    {
        title: 'Developers',
        pages: [
            { title: 'How sync works', url: '/docs/sync' },
            { title: 'Relay protocol', url: '/docs/relay' },
            { title: 'Inside a drawing save', url: '/docs/drawing-moves' },
            { title: 'Sync benchmarks', url: '/docs/sync-timing' },
            { title: 'HTTP API', url: '/docs/api' },
            { title: 'MCP reference', url: '/docs/mcp-reference' },
            { title: 'Rust SDK', url: '/docs/rust' },
            { title: 'Packages and tablet tools', url: '/docs/tools' },
            { title: 'Self-hosting', url: '/docs/self-hosting', child: '/docs/self-hosting-operations' },
        ],
    },
]
