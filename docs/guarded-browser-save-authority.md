# Experimental guarded browser save authority

Keep the relay opt-in and `PUBLIC_GUARDED_SAVES` off in production.

- The relay has one in-memory `snapshotAuthority` per process. Native image placement and guarded browser saves share that value, not two separately generated epochs. The extra `x-weft-guarded-save` response header signals generic guarded support; image support alone is not enough.
- A publication remains bound to the scoped account, notebook, page, process authority, original request ID, and exact bytes. A new process can confirm an older request only if the corresponding exact receipt survived. It cannot create or advance history with an unknown old request, even when a restored checkpoint has the same numeric sequence.
- The local guarded checkpoint and unsent edit queue record the authority that actually supplied the edited view. A browser can still read using an older relay without generic guarded support. Its queued text is not sent through the unguarded endpoint or silently rebased after restore. A held draft is not marked synced; recovery is local to its original account and relay.
- This is not a rollout or migration solution. Already-open pre-guard browsers still run the old queue-retirement code and can lose a pending native edit before their first rejected write. Existing unstamped drafts remain held. Recovery UI, migration, rollback, tab cutover, and real hosted/device verification remain separate.
