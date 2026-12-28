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
            { title: 'Paired sync', url: '/docs/paired-sync' },
            { title: 'Firmware updates', url: '/docs/firmware-updates' },
            { title: 'Connect an agent', url: '/docs/mcp' },
        ],
    },
    {
        title: 'Developers',
        pages: [
            { title: 'How sync works', url: '/docs/sync' },
            { title: 'Relay protocol', url: '/docs/relay' },
            { title: 'HTTP API', url: '/docs/api' },
            { title: 'MCP reference', url: '/docs/mcp-reference' },
            { title: 'Rust SDK', url: '/docs/rust' },
            { title: 'Packages and tablet tools', url: '/docs/tools' },
            { title: 'Self-hosting', url: '/docs/self-hosting', child: '/docs/self-hosting-operations' },
        ],
    },
]
