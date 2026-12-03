/**
 * Shared look for every wf-panel's contents, composed instead of ad-hoc
 * inline styles so panels stay consistent: 13px rows, no separators,
 * active row = subtle fill, 11px muted metadata, bordered ghost actions.
 */
import type { CSSProperties } from 'react'

/** One list row. Works for <button> and <div> alike; pass `active` for the
 *  filled current-item state. */
export function panelRow(active = false): CSSProperties {
    return {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        width: '100%',
        textAlign: 'left',
        padding: '6px 8px',
        background: active ? 'var(--wf-accent-wash)' : 'transparent',
        color: active ? 'var(--wf-accent)' : 'var(--wf-secondary)',
        border: 'none',
        borderRadius: 6,
        fontSize: 13,
    }
}

/** Muted secondary text inside a row (timestamps, authors, orientation). */
export const rowMeta: CSSProperties = {
    color: 'var(--wf-secondary)',
    fontSize: 11,
}

/** Small ghost action button inside/under rows (restore, hide, + layer). */
export const rowAction: CSSProperties = {
    fontSize: 11,
    padding: '2px 8px',
    borderRadius: 6,
    border: '1px solid var(--wf-line)',
    background: 'transparent',
    color: 'var(--wf-secondary)',
    cursor: 'pointer',
}

/** Prose blocks inside a panel. */
export const panelProse: CSSProperties = {
    padding: 12,
    fontSize: 13,
    lineHeight: 1.6,
}
