// Long editor and sync files otherwise land on one runner each. Spread
// independent cases across runners while keeping serial suites together.
export default class BrowserShards {
    preprocess({ config, suite, testRun }) {
        if (!config.shard) return
        const { current, total } = config.shard
        testRun.skipSharding()
        let index = 0
        function distribute(group) {
            for (const entry of [...group.entries()]) {
                if ('entries' in entry && testRun.mode(entry) !== 'serial') distribute(entry)
                else if (index++ % total !== current - 1) testRun.exclude(entry)
            }
        }
        distribute(suite)
    }
}
