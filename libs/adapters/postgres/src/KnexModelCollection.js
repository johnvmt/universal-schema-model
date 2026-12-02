import { KeyedModelCollection } from "usm-core";
import DataLoader from "dataloader";
import objectHash from "object-hash";

// A knex-backed KeyedModelCollection. This is the storage-aware layer: it reads
// the `table` and field->column mapping from the collection's `static definition`
// and implements the batched key loader plus generic writes (upsert / updateByKey
// / deleteByKey, each invalidating the read cache). Caching, key normalization,
// hydration and the Hasura-style search()/aggregate() come from usm-core's
// ModelCollection / KeyedModelCollection (which never see a table or column).
//
// App collections extend this and declare a single `static definition` object
// (table, primaryKey, fields, relationships, functions). No constructor needed
// unless the collection adds custom methods. By default upsert() conflicts on the
// primary-key columns; a collection can override via `definition.upsert.conflict`
// (field name(s), e.g. a unique column that isn't the primary key).
class KnexModelCollection extends KeyedModelCollection {
    constructor(model, name, options = {}) {
        super(model, name, options);
        this._knex = model.knex;
    }

    get knex() {
        return this._knex;
    }

    // Backing table (adapter-only), from the definition.
    get table() {
        return this.definition.table;
    }

    // --- field <-> column mapping ----------------------------------------------

    _column(fieldName) {
        const field = this.definition.fields?.[fieldName];
        return (field && typeof field === "object" && field.column) ? field.column : fieldName;
    }

    // Primary-key column names (definition primaryKey field(s) -> columns).
    _keyColumns() {
        return this.primaryKey.map(fieldName => this._column(fieldName));
    }

    // Columns upsert() conflicts on — the key columns unless the definition overrides.
    _upsertConflictColumns() {
        const conflict = this.definition.upsert?.conflict;
        if(conflict)
            return (Array.isArray(conflict) ? conflict : [conflict]).map(fieldName => this._column(fieldName));
        return this._keyColumns();
    }

    // Map an attributes object keyed by field name to DB columns, keeping only
    // fields known to the collection (so callers can't inject arbitrary columns).
    // Computed fields (those with a `resolve`) have no column and are dropped.
    _row(attributes = {}) {
        const fields = this.definition.fields ?? {};
        const row = {};
        for(const [fieldName, value] of Object.entries(attributes))
            if(fieldName in fields && !fields[fieldName]?.resolve)
                row[this._column(fieldName)] = value;
        return row;
    }

    // A query filtered to the row(s) matching the given key values.
    _keyQuery(keyValues) {
        const columns = this._keyColumns();
        const values = this.keyValues(keyValues);
        const qb = this.knex(this.table);
        columns.forEach((column, index) => qb.where(column, values[index]));
        return qb;
    }

    // --- writes ----------------------------------------------------------------

    get _upsertLoader() {
        if(!this.__upsertLoader) {
            this.__upsertLoader = new DataLoader(
                rows => {
                    this.__upsertLoader.clearAll(); // batch this tick only; never cache
                    return this._batchUpsert(rows);
                },
                { cacheKeyFn: objectHash }
            );
        }
        return this.__upsertLoader;
    }

    async _batchUpsert(objects) {
        const conflictColumns = this._upsertConflictColumns();
        const rows = objects.map(object => this._row(object));

        const upserted = await this.knex(this.table)
            .insert(rows)
            .onConflict(conflictColumns)
            .merge()
            .returning("*");

        const conflictKey = row => objectHash(conflictColumns.map(column => row[column]));

        const byConflictKey = {};
        for(const row of upserted) {
            byConflictKey[conflictKey(row)] = this.hydrate(row);
            this.clearByKey(row); // invalidate the read cache (keyed by primary key)
        }

        return rows.map(row => byConflictKey[conflictKey(row)]); // in requested order
    }

    /**
     * Insert-or-update one or many records (batched within a tick), conflicting on
     * the collection's conflict columns. Returns hydrated record(s).
     */
    async upsert(objectOrObjects) {
        const objects = Array.isArray(objectOrObjects) ? objectOrObjects : [objectOrObjects];
        const results = await this._upsertLoader.loadMany(objects);
        return Array.isArray(objectOrObjects) ? results : results[0];
    }

    /**
     * Patch the record with the given key values; returns the hydrated record (or
     * null if no row matched).
     */
    async updateByKey(keyValues, changes) {
        const [row] = await this._keyQuery(keyValues).update(this._row(changes)).returning("*");
        this.clearByKey(keyValues);
        return row == null ? null : this.hydrate(row);
    }

    /**
     * Delete the record with the given key values. Returns true.
     */
    async deleteByKey(keyValues) {
        await this._keyQuery(keyValues).del();
        this.clearByKey(keyValues);
        return true;
    }

    /**
     * Drop what the read cache holds for rows a change notification reported, by
     * column - or all of it, when the notification could not say which rows, or
     * did not carry the key, or carried a key that does not arrive as the text a
     * read of the row would have cached it under.
     *
     * A collection that overrides invalidate() holds caches this cannot clear by
     * key, so it is always invalidated whole.
     * @param rows [{ column: value }] or null
     */
    clearByRows(rows) {
        const keyColumns = this._keyColumns();
        const textKeys = this.primaryKey.every(fieldName => {
            const field = this.definition.fields?.[fieldName];
            return ["ID", "String"].includes(typeof field === "string" ? field : field?.type);
        });
        const ownCaches = this.invalidate !== KeyedModelCollection.prototype.invalidate;

        if(rows == null || !keyColumns.length || !textKeys || ownCaches)
            return this.invalidate();

        for(const row of rows) {
            if(!keyColumns.every(column => column in row))
                return this.invalidate();
        }

        for(const row of rows)
            this.clearByKey(keyColumns.map(column => row[column]));
    }

    async batchLoadByKeyValues(keysValues) {
        const keyColumns = this._keyColumns();
        const selectColumns = this._options.selectColumns ?? "*";

        const rows = await this.knex
            .select(selectColumns)
            .from(this.table)
            .whereIn(keyColumns, keysValues);

        // index rows by their key hash so we can return in the requested order
        const rowsByKeyValuesHash = {};
        for(const row of rows) {
            const keyValues = keyColumns.map(column => row[column]);
            rowsByKeyValuesHash[this.keyValuesHash(keyValues)] = row;
        }

        return keysValues.map(keyValues => rowsByKeyValuesHash[this.keyValuesHash(keyValues)] ?? null);
    }
}

export default KnexModelCollection;
