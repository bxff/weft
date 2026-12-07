const paths = {
    layers: 'm12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5',
    history: 'M3 12a9 9 0 1 1 9 9 9 9 0 0 1-6.5-2.8M3 6v6h6m3-5v5l3 2',
    template: 'M5 3h14v18H5zm4 5h6m-6 4h6m-6 4h6',
    sync: 'M7 18a4 4 0 1 1 0-8 5 5 0 0 1 9.7-1 4.5 4.5 0 1 1 .8 9H7Z',
    eye: 'M2 12s4-6 10-6 10 6 10 6-4 6-10 6S2 12 2 12Zm10-2a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z',
    eyeOff: 'm3 3 18 18M9.8 6.2A10 10 0 0 1 12 6c6 0 10 6 10 6a17 17 0 0 1-3.3 3.6M6.4 7.6A15 15 0 0 0 2 12s4 6 10 6a10 10 0 0 0 3.6-.7',
    plus: 'M5 12h14m-7-7v14',
}

export function DockIcon({ icon }: { icon: keyof typeof paths }) {
    return <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d={paths[icon]} />
    </svg>
}
