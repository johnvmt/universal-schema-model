// A ChangeSource signals that a table's rows may have changed, so that
// subscriptions over that table can refetch. It is deliberately coarse
// (table-granularity): the SubscriptionManager refetches on any signal, so the
// source only needs to answer "did table X change?" — not what changed.
//
// Implementations live in adapters (e.g. usm-adapter-postgres' NotifyChangeSource,
// backed by Postgres LISTEN/NOTIFY). Collections whose table is not covered by a
// change source fall back to interval polling.
class ChangeSource {
    /**
     * Whether this source emits change signals for the given table.
     * @param table
     * @returns {boolean}
     */
    hasTable(table) {
        return false;
    }

    /**
     * Register a callback fired whenever the given table signals a change.
     * @param table
     * @param callback
     * @returns {function} unsubscribe
     */
    subscribe(table, callback) {
        return () => {};
    }

    async start() {}

    async stop() {}
}

export default ChangeSource;
