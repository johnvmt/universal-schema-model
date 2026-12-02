import { ChangeSource } from "usm-core";

// Postgres LISTEN/NOTIFY-backed change source. A trigger function emits one
// NOTIFY per mutating statement on `channel`, with the table name as the payload
// (see installChangeTriggers). This source LISTENs on that channel and fans
// changes out to per-table subscribers.
//
// `tables` is either "*" (every table is covered) or a Set/array of covered
// table names; hasTable() decides whether a collection uses NOTIFY or polls.
//
// With a `keysChannel`, it also LISTENs for the notifications that say which
// rows a statement changed (see installKeyChangeTriggers): a JSON payload of
// { table, rows } - the rows reduced to the columns the trigger reports - or
// { table } alone when the statement changed too many rows to list. Those go to
// subscribeKeys() subscribers, with null standing for "any row".
//
// A cache cleared by notifications is only as good as the connection they arrive
// on, so when it closes, every key subscriber is told any row may have changed
// and the onConnectionLost() callbacks run.
class NotifyChangeSource extends ChangeSource {
    constructor(listener, { channel = "datastore_change", keysChannel = null, tables = "*", logger = null } = {}) {
        super();

        this._listener = listener; // PostgresDatabaseListener
        this._channel = channel;
        this._keysChannel = keysChannel;
        this._tables = tables === "*" ? "*" : new Set(tables);
        this._logger = logger;
        this._listenersByTable = new Map(); // table -> Set(callback)
        this._keyListenersByTable = new Map(); // table -> Set(callback)
        this._connectionLostCallbacks = new Set();
        this._started = false;
        this._connected = false;
    }

    hasTable(table) {
        return this._tables === "*" || this._tables.has(table);
    }

    // Whether key notifications are arriving: started with a keys channel, and the connection open.
    get keysConnected() {
        return this._keysChannel != null && this._connected;
    }

    async start() {
        if(this._started)
            return;

        this._started = true;

        // PostgresDatabaseListener emits on the (lower-cased) channel name
        this._listener.on(this._channel.toLowerCase(), payload => this._onNotification(payload));
        this._listener.on("connectionEnd", () => this._onConnectionEnd());
        await this._listener.listen(this._channel);

        if(this._keysChannel) {
            this._listener.on(this._keysChannel.toLowerCase(), payload => this._onKeysNotification(payload));
            await this._listener.listen(this._keysChannel);
        }

        this._connected = true;
    }

    _onNotification(payload) {
        const table = (payload ?? "").trim();
        this._call(this._listenersByTable, table, callback => callback());
    }

    _onKeysNotification(payload) {
        let change;
        try {
            change = JSON.parse(payload);
        }
        catch(error) {
            if(this._logger)
                this._logger.warn(`Unreadable key change notification (${error.message})`);
            return;
        }

        if(typeof change?.table !== "string")
            return;

        const rows = Array.isArray(change.rows) ? change.rows : null;
        this._call(this._keyListenersByTable, change.table, callback => callback(rows));
    }

    _onConnectionEnd() {
        if(!this._connected)
            return;

        this._connected = false;

        if(this._logger)
            this._logger.warn(`Change notification connection closed; caches cleared by notifications are no longer trusted`);

        for(const table of [...this._keyListenersByTable.keys()])
            this._call(this._keyListenersByTable, table, callback => callback(null));

        for(const callback of [...this._connectionLostCallbacks]) {
            try {
                callback();
            }
            catch(error) {
                if(this._logger)
                    this._logger.warn(`Connection-lost callback threw: ${error.message}`);
            }
        }
    }

    _call(listenersByTable, table, invoke) {
        const listeners = listenersByTable.get(table);

        if(!listeners)
            return;

        for(const callback of listeners) {
            try {
                invoke(callback);
            }
            catch(error) {
                if(this._logger)
                    this._logger.warn(`Change listener for "${table}" threw: ${error.message}`);
            }
        }
    }

    subscribe(table, callback) {
        return this._subscribe(this._listenersByTable, table, callback);
    }

    /**
     * Register a callback fired with the changed rows (or null, for any row) whenever a statement
     * changes the given table and its key trigger reports it.
     * @returns {function} unsubscribe
     */
    subscribeKeys(table, callback) {
        return this._subscribe(this._keyListenersByTable, table, callback);
    }

    /**
     * Register a callback fired once the notification connection closes.
     * @returns {function} unsubscribe
     */
    onConnectionLost(callback) {
        this._connectionLostCallbacks.add(callback);
        return () => this._connectionLostCallbacks.delete(callback);
    }

    _subscribe(listenersByTable, table, callback) {
        let callbacks = listenersByTable.get(table);

        if(!callbacks) {
            callbacks = new Set();
            listenersByTable.set(table, callbacks);
        }

        callbacks.add(callback);

        return () => {
            const set = listenersByTable.get(table);
            if(set) {
                set.delete(callback);
                if(set.size === 0)
                    listenersByTable.delete(table);
            }
        };
    }

    async stop() {
        if(!this._started)
            return;

        this._started = false;
        this._connected = false;
        this._listenersByTable.clear();
        this._keyListenersByTable.clear();
        this._connectionLostCallbacks.clear();

        for(const channel of [this._channel, this._keysChannel].filter(Boolean)) {
            try {
                await this._listener.unlisten(channel);
            }
            catch(error) {
                if(this._logger)
                    this._logger.warn(`Failed to UNLISTEN "${channel}": ${error.message}`);
            }
        }
    }
}

export default NotifyChangeSource;
