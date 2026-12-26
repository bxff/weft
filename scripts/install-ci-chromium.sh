#!/usr/bin/env bash
set -euo pipefail

# Hosted runners already ship most browser libraries. Check the actual
# locked Playwright binary before updating Ubuntu on every test shard.
playwright=node_modules/@playwright/test/cli.js
check_chromium() {
    node --input-type=module <<'JS'
import { chromium } from '@playwright/test'
const browser = await chromium.launch({ channel: 'chromium', timeout: 15000 })
try {
    const page = await browser.newPage()
    await page.setContent('<canvas width="180" height="40"></canvas>')
    const visible = await page.evaluate(() => {
        const ctx = document.querySelector('canvas').getContext('2d')
        ctx.fillText('Weft', 4, 20)
        return ctx.getImageData(0, 0, 180, 40).data.some(value => value !== 0)
    })
    if (!visible) throw Error('Chromium did not paint text')
} finally {
    await browser.close()
}
JS
}

if node "$playwright" install --no-shell chromium && check_chromium; then
    exit 0
fi

# Keep the full installation for runners missing system dependencies.
# Playwright needs Ubuntu packages only. An unrelated broken feed can block apt.
for feed in /etc/apt/sources.list.d/*.{list,sources}; do
    if grep -qsF 'packages.microsoft.com/ubuntu/' "$feed"; then
        sudo mv "$feed" "$feed.disabled"
    fi
done
node "$playwright" install --with-deps --no-shell chromium
check_chromium
