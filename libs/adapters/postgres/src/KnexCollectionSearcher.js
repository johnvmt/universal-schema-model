import { Searcher } from "usm-core";

import WhereBuilder from "./WhereBuilder.js";
import OrderByBuilder from "./OrderByBuilder.js";

// Produces a fresh alias generator per query so nested subquery aliases are
// unique and deterministic within a single compilation.
const makeAliasGen = () => {
    let n = 0;
    return () => `t${n++}`;
};

const NUMERIC_AGGREGATES = ["max", "min", "avg", "sum"];

// Alias for the deduplicated rows a distinct_on reads over. Only this class refers
// to it, and a FROM subquery cannot see the alias it is being given, so it cannot
// collide with anything the where builder correlates inside it.
const DISTINCT_ROWS = "distinct_rows";

// The knex-backed Searcher: turns Hasura-style search arguments into a knex
// query, runs it, and hydrates rows through the collection's descriptor.
class KnexCollectionSearcher extends Searcher {
    // onChange (optional) is invoked with the collection's table name after every
    // successful write, so the caller can invalidate caches immediately (rather
    // than waiting for a DB change notification, which would race a follow-up read).
    // loadByKey (optional) reads one record by its key values, in primary-key order;
    // searchByPk() goes through it rather than a query of its own, so by-key reads
    // share the batching and cache of the collection's key loader.
    constructor(searchSchema, collectionSchema, knex, { onChange = null, loadByKey = null } = {}) {
        super();
        this._schema = searchSchema;
        this._collection = collectionSchema;
        this._knex = knex;
        this._whereBuilder = new WhereBuilder(searchSchema, knex);
        this._orderByBuilder = new OrderByBuilder(searchSchema, knex);
        this._onChange = onChange;
        this._loadByKey = loadByKey;
    }

    // Signal that this collection's table changed (after a write).
    _changed() {
        if(this._onChange)
            this._onChange(this._collection.table);
    }

    get knex() {
        return this._knex;
    }

    get collection() {
        return this._collection;
    }

    /**
     * Base query with the `where` applied. The base table is unaliased, so its
     * table name doubles as the correlation alias for top-level relationships.
     * @private
     */
    _baseQuery(where) {
        const qb = this._knex(this._collection.table);
        if (where)
            this._whereBuilder.apply(qb, this._collection, where, this._collection.table, makeAliasGen());
        return qb;
    }

    /**
     * The fields a `distinct_on` names, or none. Deduplicating on a field means
     * grouping by a column, so a field the storage layer cannot address — one the
     * model computes — has nothing to group by.
     * @private
     */
    _distinctFields(distinctOn) {
        const collection = this._collection;
        const fieldNames = distinctOn == null ? [] : (Array.isArray(distinctOn) ? distinctOn : [distinctOn]);

        return fieldNames.map(fieldName => {
            const field = collection.field(fieldName);

            if (!field)
                throw new Error(`Cannot select distinct on unknown field "${fieldName}" on ${collection.name}`);
            if (field.resolve)
                throw new Error(`Cannot select distinct on computed field "${fieldName}" on ${collection.name}`);

            return field;
        });
    }

    /**
     * One row per distinct combination of the given fields.
     *
     * Postgres keeps whichever row of a group sorts first and requires the ordering
     * to lead with the distinct expressions, so the leading ordering is supplied
     * here and the caller's own order decides which row of each group survives:
     * `distinct_on: [race_id], order_by: {modified: desc}` keeps each race's newest
     * row. A distinct field the caller did not order by leads ascending, which
     * decides only the order the groups are read in, not which row of one is kept.
     * @private
     */
    _distinctRowsQuery(where, orderBy, distinctFields) {
        const collection = this._collection;
        const qb = this._baseQuery(where);

        qb.distinctOn(distinctFields.map(field => `${collection.table}.${field.column}`));

        const entries = orderBy == null ? [] : (Array.isArray(orderBy) ? orderBy : [orderBy]);
        const distinctNames = new Set(distinctFields.map(field => field.name));
        const directions = new Map();

        for (const entry of entries)
            for (const [fieldName, direction] of Object.entries(entry))
                if (!directions.has(fieldName))
                    directions.set(fieldName, direction);

        const leading = distinctFields.map(field => ({ [field.name]: directions.get(field.name) ?? "asc" }));
        const remaining = entries
            .map(entry => Object.fromEntries(
                Object.entries(entry).filter(([fieldName]) => !distinctNames.has(fieldName))))
            .filter(entry => Object.keys(entry).length);

        this._orderByBuilder.apply(qb, collection, [...leading, ...remaining], collection.table);

        return qb.select(`${collection.table}.*`);
    }

    /**
     * The query to read rows from, and the alias they carry: the table itself, or
     * the deduplicated rows a distinct_on produced.
     *
     * A distinct_on reads as a subquery because its own ordering belongs to the
     * dedup rather than to the caller — the caller's `order_by` and `limit` are
     * applied over the groups, which is what makes "the newest N of these" askable.
     * It also means the limit cannot narrow the scan: every matching row is grouped
     * before any is dropped, so a caller wanting this cheap on a large table bounds
     * the rows first (a `where` on the ordering column, say) and indexes for it.
     * @private
     */
    _selectFrom(where, orderBy, distinctFields) {
        return distinctFields.length
            ? [this._knex.from(this._distinctRowsQuery(where, orderBy, distinctFields).as(DISTINCT_ROWS)), DISTINCT_ROWS]
            : [this._baseQuery(where), this._collection.table];
    }

    /**
     * The columns to read: those backing the requested field names, or the whole row
     * when the caller did not narrow it. The primary key is always read — it
     * identifies the record regardless of what was asked for — and a field the model
     * computes has no column to read.
     *
     * Narrowing matters most where a collection carries a large column (a document, a
     * config, a blob) that most reads of it do not want: reading the whole row
     * fetches, transfers and parses it every time anyway.
     * @private
     */
    _selectColumns(alias, select) {
        if (!select)
            return [`${alias}.*`];

        const collection = this._collection;
        const columns = new Set();

        for (const fieldName of [...collection.primaryKey, ...select]) {
            const field = collection.field(fieldName);
            if (field && !field.resolve)
                columns.add(`${alias}.${field.column}`);
        }

        return columns.size ? [...columns] : [`${alias}.*`];
    }

    /**
     * Search for hydrated records.
     * @param args { where, order_by, limit, offset, distinct_on, select } where
     *        `select` optionally names the fields the caller needs, narrowing the
     *        columns read to those (plus the primary key)
     * @returns {Promise<*[]>}
     */
    async search({ where, order_by, limit, offset, distinct_on, select } = {}) {
        const collection = this._collection;
        const [qb, alias] = this._selectFrom(where, order_by, this._distinctFields(distinct_on));

        if (order_by)
            this._orderByBuilder.apply(qb, collection, order_by, alias);
        if (limit != null)
            qb.limit(limit);
        if (offset != null)
            qb.offset(offset);

        const rows = await qb.select(this._selectColumns(alias, select));

        return rows.map(row => collection.hydrate(row));
    }

    /**
     * The record with the given primary-key values, or null: through the key loader
     * where there is one, which reads whole records, so `select` does not narrow it.
     */
    async searchByPk(pkValues, { select = null } = {}) {
        const primaryKey = this._collection.primaryKey;

        if(!this._loadByKey || primaryKey.length === 0)
            return super.searchByPk(pkValues, { select });

        const keyValues = primaryKey.map(field => pkValues[field]);
        if(keyValues.some(keyValue => keyValue == null))
            return null;

        return (await this._loadByKey(keyValues)) ?? null;
    }

    /**
     * Aggregate over the (filtered) collection, Hasura-style. Only what the caller asks
     * for is computed: a caller wanting nothing but a count pays for a count, and a
     * column no one asked to average is never handed to avg() - which matters beyond the
     * wasted work, since a field the model calls numeric may sit on a column Postgres
     * will not average.
     * A distinct_on aggregates over the deduplicated rows, so a count counts groups
     * rather than rows.
     * @param args { where, fields, count, distinct_on } where fields = { max: [...], min: [...], avg: [...], sum: [...] }
     * @returns {Promise<{count: (number|null), max: {}, min: {}, avg: {}, sum: {}}>}
     */
    async aggregate({ where, fields, count = true, distinct_on } = {}) {
        const collection = this._collection;

        const aggregateColumns = [];
        for (const aggregate of NUMERIC_AGGREGATES) {
            for (const fieldName of (fields?.[aggregate] ?? [])) {
                const field = collection.field(fieldName);
                if (!field)
                    throw new Error(`Cannot aggregate unknown field "${fieldName}" on ${collection.name}`);
                aggregateColumns.push([aggregate, fieldName, field.column]);
            }
        }

        const result = { count: null };
        for (const aggregate of NUMERIC_AGGREGATES)
            result[aggregate] = {};

        if (!count && aggregateColumns.length === 0) // nothing to compute: a query would select no columns
            return result;

        const [qb, alias] = this._selectFrom(where, null, this._distinctFields(distinct_on));

        // EXISTS-based filtering never multiplies rows, so a plain count is exact
        if (count) {
            const keyField = collection.primaryKey.length ? collection.field(collection.primaryKey[0]) : null;
            qb.count({ count: keyField ? `${alias}.${keyField.column}` : "*" });
        }

        for (const [aggregate, fieldName, column] of aggregateColumns)
            qb[aggregate]({ [`${aggregate}__${fieldName}`]: `${alias}.${column}` });

        const [row] = await qb;

        if (count)
            result.count = Number(row.count);

        for (const [key, value] of Object.entries(row)) {
            const [aggregate, fieldName] = key.split("__");
            if (fieldName && NUMERIC_AGGREGATES.includes(aggregate))
                result[aggregate][fieldName] = value == null ? null : Number(value); // pg returns numerics as strings
        }

        return result;
    }

    // ---- writes -------------------------------------------------------------

    /**
     * Map an attributes object keyed by field name to DB columns, keeping only
     * columns known to the collection (so callers can't inject arbitrary columns).
     * Computed fields (those with a `resolve`) have no column and are dropped.
     * @private
     */
    _columns(attributes = {}) {
        const collection = this._collection;
        const row = {};
        for (const [fieldName, value] of Object.entries(attributes)) {
            const field = collection.field(fieldName);
            if (field && !field.resolve)
                row[field.column] = value;
        }
        return row;
    }

    /**
     * knex query filtered to a single row by primary key (field values → columns).
     * @private
     */
    _pkQuery(pkValues) {
        const collection = this._collection;
        const qb = this._knex(collection.table);
        for (const pkColumn of collection.primaryKey) {
            const field = collection.field(pkColumn);
            qb.where(field ? field.column : pkColumn, pkValues[pkColumn]);
        }
        return qb;
    }

    async insertOne(object) {
        const [row] = await this._knex(this._collection.table)
            .insert(this._columns(object))
            .returning("*");
        this._changed();
        return row == null ? null : this._collection.hydrate(row);
    }

    async insert(objects = []) {
        const rows = await this._knex(this._collection.table)
            .insert(objects.map(object => this._columns(object)))
            .returning("*");
        this._changed();
        return { affected_rows: rows.length, returning: rows.map(row => this._collection.hydrate(row)) };
    }

    async updateByPk(pkValues, set = {}) {
        const [row] = await this._pkQuery(pkValues)
            .update(this._columns(set))
            .returning("*");
        this._changed();
        return row == null ? null : this._collection.hydrate(row);
    }

    async update(where, set = {}) {
        const rows = await this._baseQuery(where)
            .update(this._columns(set))
            .returning("*");
        this._changed();
        return { affected_rows: rows.length, returning: rows.map(row => this._collection.hydrate(row)) };
    }

    async deleteByPk(pkValues) {
        const [row] = await this._pkQuery(pkValues)
            .del()
            .returning("*");
        this._changed();
        return row == null ? null : this._collection.hydrate(row);
    }

    async delete(where) {
        const rows = await this._baseQuery(where)
            .del()
            .returning("*");
        this._changed();
        return { affected_rows: rows.length, returning: rows.map(row => this._collection.hydrate(row)) };
    }
}

export default KnexCollectionSearcher;
