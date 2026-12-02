/*
 * What a relationship read for a parent returned, kept until a change notification says a row the
 * read could have returned has changed.
 *
 * A to-many relationship is read by the target's columns that point back at the parent - a race's
 * candidacies are the candidacies whose race_id is the race's id - so a change to a target row
 * names the reads it can affect by those same columns. A change notification that carries them
 * (see keyChangeTriggerFunctionSQL) clears just those reads; one that does not, or a change to a
 * table whose notifications carry no rows at all, clears every read of that table.
 *
 * A table is cached only once it is covered: something has to be listening for its changes, or
 * a read kept here would be served stale for the whole of its lifetime. The lifetime and the size
 * bound are a backstop for a lost notification, not what correctness rests on.
 *
 * What is kept is the read in flight, not its rows, so a read that started before a change and
 * finishes after its notification is cleared with everything else, and never stored.
 *
 * Where a database has no notifications to offer, a read can still be kept for a short
 * `uncoveredTTL`: a staleness bound chosen in place of the notification that is not coming. It is
 * off unless asked for. A read can also depend on tables besides the one it is looked up by - a
 * value a function computes from other tables - and is then cleared by any change to those, and
 * kept only as long as the least covered of them allows.
 */
const keyHash = (values) => values.map(value => String(value)).join("\u0000");

class RelationshipCache {
    /**
     * @param options { ttl, max, uncoveredTTL } - how long a read is kept, in milliseconds, and how
     *        many; and how long a read of a table no notification covers is kept (0, the default,
     *        keeps none)
     */
    constructor({ ttl = 60000, max = 20000, uncoveredTTL = 0 } = {}) {
        this._ttl = ttl;
        this._max = max;
        this._uncoveredTTL = Math.min(uncoveredTTL, ttl);
        this._tables = new Set();
        this._entries = new Map(); // entry key -> { rows, expires, tables, indexKey }, oldest first
        this._entryKeysByIndex = new Map(); // table + columns + values -> Set(entry key)
        this._entryKeysByTable = new Map(); // table -> Set(entry key)
        this._wholeTableEntryKeys = new Map(); // table -> Set(entry key) cleared by any change to it
        this._columnsByTable = new Map(); // table -> Map(column list key -> columns)
    }

    covers(table) {
        return this._tables.has(table);
    }

    /**
     * Whether a read of `table` can be kept at all: for the full lifetime where notifications
     * cover it, for the uncovered lifetime where they do not.
     */
    caches(table) {
        return this.covers(table) || this._uncoveredTTL > 0;
    }

    cover(tables) {
        for(const table of tables)
            this._tables.add(table);
    }

    /**
     * Stop caching altogether, as when the notifications that clear it have stopped arriving.
     */
    uncover() {
        this._tables.clear();
        this.clear();
    }

    /**
     * The read kept under this key, or undefined.
     */
    get(entryKey) {
        const entry = this._entries.get(entryKey);
        if(!entry)
            return undefined;

        if(entry.expires <= Date.now()) {
            this._delete(entryKey);
            return undefined;
        }

        // most recently used last, so the bound drops the least recently used
        this._entries.delete(entryKey);
        this._entries.set(entryKey, entry);

        return entry.rows;
    }

    /**
     * Keep a read of `table`'s rows whose `columns` hold `values`.
     * @param entryKey identifies the read: the relationship, its arguments and the parent
     * @param rows a promise of the rows
     * @param where { table, columns, values, tables } - `tables` names any further tables the
     *        read depends on as a whole; `table` may be null for a read that depends only on those
     */
    set(entryKey, rows, { table = null, columns = [], values = [], tables = [] }) {
        const wholeTables = [...new Set(tables)].filter(dependency => dependency !== table);
        const dependencies = [...(table ? [table] : []), ...wholeTables];

        if(dependencies.length === 0 || !dependencies.every(dependency => this.caches(dependency)))
            return;

        this._delete(entryKey);

        const lifetime = dependencies.every(dependency => this.covers(dependency)) ? this._ttl : this._uncoveredTTL;

        let indexKey = null;
        if(table) {
            const columnsKey = columns.join("\u0000");
            indexKey = `${table}\u0001${columnsKey}\u0001${keyHash(values)}`;

            let columnsByKey = this._columnsByTable.get(table);
            if(!columnsByKey) {
                columnsByKey = new Map();
                this._columnsByTable.set(table, columnsByKey);
            }
            columnsByKey.set(columnsKey, columns);
        }

        const entry = { rows, expires: Date.now() + lifetime, tables: dependencies, wholeTables, indexKey };
        this._entries.set(entryKey, entry);
        if(indexKey)
            this._addTo(this._entryKeysByIndex, indexKey, entryKey);
        for(const dependency of dependencies)
            this._addTo(this._entryKeysByTable, dependency, entryKey);
        for(const dependency of wholeTables)
            this._addTo(this._wholeTableEntryKeys, dependency, entryKey);

        // a read that fails is read again next time rather than failing for a lifetime
        Promise.resolve(rows).catch(() => {
            if(this._entries.get(entryKey) === entry)
                this._delete(entryKey);
        });

        while(this._entries.size > this._max)
            this._delete(this._entries.keys().next().value);
    }

    /**
     * Clear the reads a change to `table` can affect.
     * @param table
     * @param rows the changed rows' values by column, old and new, or null when the change did not
     *        say which rows
     */
    clearRows(table, rows) {
        for(const entryKey of [...(this._wholeTableEntryKeys.get(table) ?? [])])
            this._delete(entryKey);

        const columnsByKey = this._columnsByTable.get(table);
        if(!columnsByKey)
            return;

        if(rows == null)
            return this.clearTable(table);

        for(const [columnsKey, columns] of columnsByKey) {
            for(const row of rows) {
                if(!columns.every(column => column in row))
                    return this.clearTable(table);

                const indexKey = `${table}\u0001${columnsKey}\u0001${keyHash(columns.map(column => row[column]))}`;
                for(const entryKey of [...(this._entryKeysByIndex.get(indexKey) ?? [])])
                    this._delete(entryKey);
            }
        }
    }

    clearTable(table) {
        for(const entryKey of [...(this._entryKeysByTable.get(table) ?? [])])
            this._delete(entryKey);
    }

    clear() {
        this._entries.clear();
        this._entryKeysByIndex.clear();
        this._entryKeysByTable.clear();
        this._wholeTableEntryKeys.clear();
    }

    get size() {
        return this._entries.size;
    }

    /** @private */
    _delete(entryKey) {
        const entry = this._entries.get(entryKey);
        if(!entry)
            return;

        this._entries.delete(entryKey);
        if(entry.indexKey)
            this._removeFrom(this._entryKeysByIndex, entry.indexKey, entryKey);
        for(const table of entry.tables)
            this._removeFrom(this._entryKeysByTable, table, entryKey);
        for(const table of entry.wholeTables)
            this._removeFrom(this._wholeTableEntryKeys, table, entryKey);
    }

    /** @private */
    _addTo(map, key, entryKey) {
        let entryKeys = map.get(key);
        if(!entryKeys) {
            entryKeys = new Set();
            map.set(key, entryKeys);
        }
        entryKeys.add(entryKey);
    }

    /** @private */
    _removeFrom(map, key, entryKey) {
        const entryKeys = map.get(key);
        if(!entryKeys)
            return;

        entryKeys.delete(entryKey);
        if(entryKeys.size === 0)
            map.delete(key);
    }
}

export default RelationshipCache;
