import type { DeviceTextConflict } from './controller'
import { panelProse } from './panel-styles'

type Actions = {
    draft: DeviceTextConflict
    copied: boolean
    copy(): void
    discard(): void
    edit?: (() => void) | undefined
}

// The restricted owner view lives outside tldraw's themed canvas. Only the
// active editor can supply an edit action, even for a correctable draft.
export function DeviceTextDraft({ draft, copied, copy, discard, edit }: Actions) {
    const button = edit ? undefined : 'wf-dialog-button'
    return (
        <div data-testid="device-text-conflict" className={edit ? 'wf-panel' : 'wf-dialog h-fit z-[600]'}>
            <div role="alert" className="wf-panel-head">
                {draft.problem ? 'Couldn’t save device text' : 'Device text changed'}
            </div>
            <div className="wf-panel-body" style={panelProse}>
                <p>{draft.problem ?? 'Another device or tab changed this text.'}</p>
                {!edit && <p>The notebook is read-only.</p>}
                <p>This draft isn’t saved on this device. Copy it before discarding it or closing this tab.</p>
                <textarea
                    className={edit ? undefined : 'wf-dialog-input'}
                    aria-label="Your unsaved device text"
                    readOnly
                    value={draft.text}
                    onFocus={event => event.currentTarget.select()}
                />
                <div className={edit ? undefined : 'wf-dialog-actions'}>
                    {edit && draft.editable && <button type="button" onClick={edit}>Edit draft</button>}{' '}
                    <button type="button" className={button} onClick={copy}>
                        {copied ? 'Copied' : 'Copy draft'}
                    </button>{' '}
                    <button type="button" className={button} onClick={discard}>Discard my draft</button>
                </div>
            </div>
        </div>
    )
}
