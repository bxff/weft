// Run only in the synthetic stock-tablet CLI test. Verify the CLI targets
// the fixed stock origin before substituting the loopback fixture.
import { mock } from 'bun:test'
import * as http from 'node:http'

const directGet = http.get
mock.module('node:http', () => ({
    ...http,
    get(url: string, options: http.RequestOptions, callback: (response: http.IncomingMessage) => void) {
        const target = new URL(url)
        if (target.origin !== 'http://10.11.99.1' || options.agent !== false) {
            throw Error('Backup attempted a non-stock USB request')
        }
        return directGet(new URL(target.pathname, process.env.WEFT_TEST_USB_FIXTURE), options, callback)
    },
}))
