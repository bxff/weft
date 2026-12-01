# Rolling out durable browser image saves

The relay changes are additive. Existing browsers and tablet clients continue
using the original asset and snapshot routes.

Managed Weft keeps the original upload path until the relay has been
upgraded. After the upgrade, check that the relay accepts cross-origin
requests with the image publication headers and exposes matching authority
headers on snapshot and operation reads. With a frontend preview built with
`PUBLIC_HOSTED_IMAGE_RECOVERY=1`, drop a photo in a disposable notebook and
check that it renders after reopening. Then set `PUBLIC_HOSTED_IMAGE_RECOVERY` to `1` in the Pages
production environment and deploy the frontend. An unset value keeps the
original hosted upload path. Same-origin installations and self-hosted relay
overrides enable recovery by default when the browser supports it.
Earlier photo-capable relays can still place the photo if the checkpoint is
authoritative and its empty operation tail includes the checkpoint sequence
and operation head.

With recovery enabled, the browser does not fall back to the old write routes. If the relay is
rolled back, a new drop remains on the original browser and is shown as not
placed. The original account can download the image after the relay verifies
access to that notebook. Roll back the browser as well if older clients must
continue accepting new image drops, but do not clear browser data while
unresolved saves remain.

Stop the relay before restoring its database and files. Old publication
identities can confirm surviving exact receipts but cannot publish new
snapshots on a replacement relay.
