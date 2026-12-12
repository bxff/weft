# Local Weft icon review

Run `bun install --frozen-lockfile` and `bun run dev --host 127.0.0.1` from the checkout root. Open <http://localhost:5173/?logo-preview=1> (adjust the port if needed).

Click Graphite, Silver ink, Smoked glass, or Porcelain to change the current browser tab’s favicon. The existing site's wordmark stays unchanged by default. Turn on **Also show in header** to see the selected icon beside it on the real homepage. The bottom row renders the supplied PNGs at 16, 32, and 64 CSS pixels.

The review UI and icon imports are behind the development flag. This PR is for comparison, not for choosing a production favicon or header icon. The outlined SVGs and exact preview PNGs are kept together beside the comparison component.
