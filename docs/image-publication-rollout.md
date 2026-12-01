# Rolling out durable browser image saves

The relay changes are additive. Existing browsers and tablet clients continue
using the original asset and snapshot routes.

For hosted Weft, merging the relay changes does not roll out the VPS. Keep the
browser PR in draft until the relay is upgraded manually and checked. Use a
disposable notebook on the intended relay and verify that its authenticated
snapshot and operation-log GET responses carry the same
`x-weft-snapshot-authority` value. In the same environment, use a preview of the
browser changes to drop a photo, then reopen the page and check that the photo
renders. Do not release the new browser before both
checks pass.

A new browser does not fall back to the old write routes. If the relay is
rolled back, a new drop remains on the original browser and is shown as not
placed. The original account can download the image after the relay verifies
access to that notebook. Roll back the browser as well if older clients must
continue accepting new image drops, but do not clear browser data while
unresolved saves remain.

Stop the relay before restoring its database and files. Old publication
identities can confirm surviving exact receipts but cannot publish new
snapshots on a replacement relay.
