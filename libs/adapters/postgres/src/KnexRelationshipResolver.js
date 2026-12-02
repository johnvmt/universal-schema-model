import DataLoader from "dataloader";

import WhereBuilder from "./WhereBuilder.js";
import OrderByBuilder from "./OrderByBuilder.js";

const makeAliasGen = () => {
    let n = 0;
    return () => `t${n++}`;
};

// Columns a batched read carries beyond the target's own: the parent-side key
// values the row matched on (so a row can be handed back to the record that asked
// for it) and, when a nested limit/offset windows each parent separately, the
// row's position within its parent. Both are stripped before hydration, and the
// prefix keeps them from colliding with a column of the target.
const KEY_ALIAS = "__usm_key";
const ROW_NUMBER_ALIAS = "__usm_row_number";
const BATCH_ALIAS = "__usm_batch";
const PARENTS_ALIAS = "__usm_parents";

/*
 * The SQL type a parent's key is handed to Postgres as, when the key values are carried into a
 * query as a list of rows rather than compared against a column that already has a type. Untyped,
 * Postgres reads them as text, and text against a numeric or a timestamp column is either an error
 * or a comparison that cannot use the column's index - which is the whole point of the read.
 *
 * A type not named here is not carried this way at all; the caller windows the batch instead.
 */
const PARENT_KEY_TYPES = {
    ID: "text",
    String: "text",
    Int: "integer",
    Boolean: "boolean",
    Timestamp: "timestamptz"
};

// How many distinct (relationship, arguments) shapes a resolver keeps a loader
// for. A loader holds no records — it only coalesces the reads made in one tick —
// so this exists to bound bookkeeping for a client that sends endlessly varied
// nested arguments, and the least recently added is dropped past the limit.
const MAX_LOADERS = 256;

const NUMERIC_AGGREGATES = ["max", "min", "avg", "sum"];

/*
 * A key as a string, so the key a record was asked about and the key a row came
 * back on compare equal. Dates read back as Date and numbers sometimes as
 * strings, so both are reduced to their text.
 */
const keyHash = (keyValues) => keyValues
    .map(keyValue => keyValue instanceof Date ? keyValue.toISOString() : String(keyValue))
    .join("\u0000");

// Key values a change notification can name the same way the parent's record does: JSON carries
// text and numbers as themselves, but a timestamp as text in a format of its own.
const NOTIFIABLE_KEY_TYPES = new Set(["string", "number", "boolean"]);

/*
 * Whether a where names only the target's own columns. A change to a target row is then a change
 * the notification for the target's table reports; a where reaching into another table could start
 * or stop matching on a change to that table instead.
 */
const whereOnOwnFields = (collection, where) => where == null || Object.entries(where).every(([key, value]) => {
    if(value === undefined)
        return true;
    if(key === "_and" || key === "_or")
        return value.every(sub => whereOnOwnFields(collection, sub));
    if(key === "_not")
        return whereOnOwnFields(collection, value);
    return collection.isField(key);
});

// Resolves a relationship for hydrated records by walking the relationship's
// `joins` path in SQL, then hydrating the target collection. This is what core's
// generated ModelType accessors delegate to (via SearchSchema.relate). Returns one
// record for a to-one relationship, an array for to-many (with the usual
// where/order_by/limit/offset args applied to the target). Relationships that
// declare an inline `resolve` never reach here.
//
// Reads are batched: resolving the same relationship with the same arguments
// across the records of one result set coalesces into a single query keyed on all
// of their parent values, rather than one query per record. That is the difference
// between reading a page of records with a nested relationship in two queries and
// reading it in N+1, and the saving grows with the page.
//
// Between ticks, a read is kept only in a RelationshipCache, and only where that
// cache covers the target's table - where the table's change notifications name
// the rows that changed, so the reads they affect are cleared as they happen. The
// read must be one hop, filtered on the target's own columns only, from a parent
// key the notification can name; anything else is read every time.
//
// Two shapes are answered without a read of their own:
//   - a to-one down the whole of the target's primary key becomes that
//     collection's own key lookup, which already batches the keys asked for and
//     caches what it read until the table changes;
//   - a key that is null matches nothing.
// And a batch that fails is re-read one record at a time, so a page still renders
// when a shape turns out not to combine.
class KnexRelationshipResolver {
    /**
     * @param searchSchema the model's search schema
     * @param collectionSchema the collection whose relationships this resolves
     * @param knex
     * @param options { model } — the model (exposes .collections, and .log if it
     *        logs) lets a to-one down a primary key reuse that collection's cached
     *        key loader; { relationshipCache } — a RelationshipCache, shared by
     *        every resolver of the model, for reads of the tables it covers
     */
    constructor(searchSchema, collectionSchema, knex, { model = null, relationshipCache = null } = {}) {
        this._schema = searchSchema;
        this._collection = collectionSchema;
        this._knex = knex;
        this._model = model;
        this._relationshipCache = relationshipCache;
        this._whereBuilder = new WhereBuilder(searchSchema, knex);
        this._orderByBuilder = new OrderByBuilder(searchSchema, knex);
        this._loaders = new Map();
    }

    /**
     * Aggregate over a to-many relationship for one record: the count and numeric
     * max/min/avg/sum of its related rows, shaped as a searcher's aggregate() is.
     *
     * Batched like a read: the same aggregate asked of the records of one result set
     * is one grouped query over all of them. A limit or offset is per parent and a
     * grouped query cannot carry it, so one of those reads each parent on its own.
     * @param args { where, order_by, limit, offset, count, fields } where fields =
     *        { max: [...], min: [...], avg: [...], sum: [...] }
     */
    async aggregate(relationshipName, record, args = {}) {
        const relationship = this._collection.relationship(relationshipName);
        if(!relationship)
            throw new Error(`Unknown relationship "${relationshipName}" on ${this._collection.name}`);
        if(relationship.type === "one")
            throw new Error(`Cannot aggregate to-one relationship "${relationshipName}" on ${this._collection.name}`);

        const joins = relationship.joins ?? [];
        if(joins.length === 0)
            throw new Error(`Relationship "${relationshipName}" on ${this._collection.name} has no joins`);

        const request = this._aggregateRequest(relationship, args);
        const baseValues = joins[0].on.map(pair => record.properties[pair.column]);

        if(baseValues.some(baseValue => baseValue == null))
            return this._emptyAggregate(request);

        if(args?.limit != null || args?.offset != null)
            return this._aggregateOne(relationship, args, request, baseValues);

        const loaderKey = `\u0001aggregate\u0000${relationship.name}\u0000${JSON.stringify(args) ?? ""}`;
        let loader = this._loaders.get(loaderKey);
        if(!loader) {
            loader = new DataLoader(
                baseValuesArray => this._batchAggregate(relationship, args, request, baseValuesArray),
                { cache: false }
            );

            if(this._loaders.size >= MAX_LOADERS)
                this._loaders.delete(this._loaders.keys().next().value);

            this._loaders.set(loaderKey, loader);
        }

        return loader.load(baseValues);
    }

    /**
     * What an aggregate asks for, checked against the target: whether to count, and
     * which aggregates of which columns.
     * @private
     */
    _aggregateRequest(relationship, args) {
        const target = this._schema.get(relationship.to);
        const columns = [];

        for(const aggregate of NUMERIC_AGGREGATES) {
            for(const fieldName of (args?.fields?.[aggregate] ?? [])) {
                const field = target.field(fieldName);
                if(!field || field.resolve)
                    throw new Error(`Cannot aggregate unknown field "${fieldName}" on ${target.name}`);
                columns.push({ aggregate, fieldName, column: field.column });
            }
        }

        return { count: args?.count !== false, columns };
    }

    /** @private */
    _emptyAggregate(request) {
        const result = { count: request.count ? 0 : null };
        for(const aggregate of NUMERIC_AGGREGATES)
            result[aggregate] = {};
        for(const { aggregate, fieldName } of request.columns)
            result[aggregate][fieldName] = null;
        return result;
    }

    /** @private */
    _aggregateResult(request, row) {
        const result = this._emptyAggregate(request);

        if(!row)
            return result;

        if(request.count)
            result.count = Number(row.count ?? 0);

        // pg returns numerics as strings
        for(const { aggregate, fieldName } of request.columns) {
            const value = row[`${aggregate}__${fieldName}`];
            result[aggregate][fieldName] = value == null ? null : Number(value);
        }

        return result;
    }

    /** @private */
    _aggregateColumns(request, alias) {
        const columns = [];

        if(request.count)
            columns.push(this._knex.raw("count(*) as ??", ["count"]));

        for(const { aggregate, fieldName, column } of request.columns)
            columns.push(this._knex.raw(`${aggregate}(??) as ??`, [`${alias}.${column}`, `${aggregate}__${fieldName}`]));

        return columns;
    }

    /**
     * Every parent's aggregate in one query, grouped by the key the related rows
     * matched on.
     * @private
     */
    async _batchAggregate(relationship, args, request, baseValuesArray) {
        try {
            const target = this._schema.get(relationship.to);
            const joins = relationship.joins;

            const aliasGen = makeAliasGen();
            const targetAlias = aliasGen();
            const aliases = joins.map((_, index) =>
                index === joins.length - 1 ? targetAlias : aliasGen());

            const keyColumns = joins[0].on.map(pair => `${aliases[0]}.${pair.references}`);
            const keyAliases = keyColumns.map((_, index) => `${KEY_ALIAS}_${index}`);

            const qb = this._knex({ [aliases[0]]: joins[0].table });

            if(keyColumns.length === 1)
                qb.whereIn(keyColumns[0], baseValuesArray.map(baseValues => baseValues[0]));
            else
                qb.whereIn(keyColumns, baseValuesArray);

            this._joinHops(qb, joins, aliases);

            if(args?.where)
                this._whereBuilder.apply(qb, target, args.where, targetAlias, aliasGen);

            const rows = await qb
                .select([
                    ...keyColumns.map((column, index) => `${column} as ${keyAliases[index]}`),
                    ...this._aggregateColumns(request, targetAlias)
                ])
                .groupBy(keyColumns);

            const rowsByKey = new Map(rows.map(row =>
                [keyHash(keyAliases.map(keyAlias => row[keyAlias])), row]));

            return baseValuesArray.map(baseValues =>
                this._aggregateResult(request, rowsByKey.get(keyHash(baseValues))));
        }
        catch(error) {
            return baseValuesArray.map(() => error);
        }
    }

    /**
     * One parent's aggregate over the window of its rows a limit or offset selects.
     * @private
     */
    async _aggregateOne(relationship, args, request, baseValues) {
        const target = this._schema.get(relationship.to);
        const { qb, targetAlias } = this._oneQuery(relationship, args, baseValues);
        const { order_by: orderBy, limit, offset } = args ?? {};

        if(orderBy)
            this._orderByBuilder.apply(qb, target, orderBy, targetAlias);
        if(limit != null)
            qb.limit(limit);
        if(offset != null)
            qb.offset(offset);

        qb.select(`${targetAlias}.*`);

        const windowAlias = "__usm_window";
        const [row] = await this._knex.from(qb.as(windowAlias)).select(this._aggregateColumns(request, windowAlias));

        return this._aggregateResult(request, row);
    }

    /**
     * @param relationshipName relationship on this resolver's collection
     * @param record hydrated source record (exposes .properties, the raw row)
     * @param args { where, order_by, limit, offset } (to-many only), plus an
     *        optional `select` of the target field names the caller needs — the
     *        read is narrowed to those columns rather than the whole row
     */
    async resolve(relationshipName, record, args = {}) {
        const relationship = this._collection.relationship(relationshipName);
        if(!relationship)
            throw new Error(`Unknown relationship "${relationshipName}" on ${this._collection.name}`);

        const joins = relationship.joins ?? [];
        if(joins.length === 0)
            throw new Error(`Relationship "${relationshipName}" on ${this._collection.name} has no joins`);

        // The base values are the source record's values for the first hop's
        // `column`s (columns on this collection's own table). A NULL never matches
        // a foreign key, so any missing value makes the relationship empty.
        const baseValues = joins[0].on.map(pair => record.properties[pair.column]);
        if(baseValues.some(baseValue => baseValue == null))
            return relationship.type === "one" ? null : [];

        const byKey = this._resolveByKey(relationship, args, baseValues);
        if(byKey)
            return byKey;

        const target = this._schema.get(relationship.to);
        const rows = await this._rows(relationship, args ?? {}, baseValues);

        // hydrated per read, so no caller holds a record another was handed
        if(relationship.type === "one")
            return rows.length ? target.hydrate(rows[0]) : null;
        return rows.map(row => target.hydrate(row));
    }

    /**
     * The raw rows of the relationship for one parent: from the cache when it holds them, else
     * from this tick's batch, kept in the cache when the read is one it can keep.
     * @private
     */
    _rows(relationship, args, baseValues) {
        const loaderKey = `${relationship.name}\u0000${JSON.stringify(args) ?? ""}`;
        const loader = this._loader(relationship, args, loaderKey);

        if(!this._cacheable(relationship, args, baseValues))
            return loader.load(baseValues);

        const entryKey = `${this._collection.name}\u0000${loaderKey}\u0000${keyHash(baseValues)}`;
        const cached = this._relationshipCache.get(entryKey);
        if(cached)
            return cached;

        const rows = loader.load(baseValues);
        const hop = relationship.joins[0];

        this._relationshipCache.set(entryKey, rows, {
            table: hop.table,
            columns: hop.on.map(pair => pair.references),
            values: baseValues
        });

        return rows;
    }

    /**
     * Whether a read is one the cache can keep and its table's notifications can clear.
     * @private
     */
    _cacheable(relationship, args, baseValues) {
        const cache = this._relationshipCache;
        const joins = relationship.joins;

        return cache != null
            && joins.length === 1
            && cache.caches(joins[0].table)
            && baseValues.every(baseValue => NOTIFIABLE_KEY_TYPES.has(typeof baseValue))
            && whereOnOwnFields(this._schema.get(relationship.to), args.where);
    }

    /**
     * A to-one whose foreign key is the whole of the target's primary key, read
     * through that collection's cached key loader — the page's shared parents
     * (a template, a party, a status) are read once and then remembered. Returns
     * null when the relationship is not that shape, so the caller reads it.
     * @private
     */
    _resolveByKey(relationship, args, baseValues) {
        if(relationship.type !== "one" || args?.where || !this._model)
            return null;

        // narrowing the columns is incompatible with a cache of whole records
        if(args?.select)
            return null;

        const collection = this._model.collections?.[relationship.to];
        if(typeof collection?.getByKey !== "function")
            return null;

        const target = this._schema.get(relationship.to);
        const primaryKey = target.primaryKey ?? [];
        const valuesByColumn = new Map(
            relationship.joins[0].on.map((pair, index) => [pair.references, baseValues[index]]));

        if(relationship.joins.length !== 1 || primaryKey.length !== valuesByColumn.size)
            return null;

        const keyValues = [];
        for(const fieldName of primaryKey) {
            const column = target.field(fieldName)?.column ?? fieldName;
            if(!valuesByColumn.has(column))
                return null;
            keyValues.push(valuesByColumn.get(column));
        }

        return collection.getByKey(keyValues);
    }

    /**
     * The batching loader for one relationship read under one set of arguments.
     * Arguments are part of the identity because they compile into the query the
     * batch runs, so reads that ask different questions of the same relationship
     * batch separately.
     * @private
     */
    _loader(relationship, args, key) {
        let loader = this._loaders.get(key);
        if(!loader) {
            loader = new DataLoader(
                baseValuesArray => this._batchResolve(relationship, args, baseValuesArray),
                { cache: false } // batch within a tick; holding reads is the RelationshipCache's
            );

            if(this._loaders.size >= MAX_LOADERS)
                this._loaders.delete(this._loaders.keys().next().value);

            this._loaders.set(key, loader);
        }

        return loader;
    }

    /**
     * Read the relationship for every parent in the batch at once and split the
     * rows back out, one array of raw rows per requested parent in the requested
     * order - a to-one's holding at most one.
     *
     * A batch that fails is re-read one record at a time: a shape this cannot
     * combine is still answerable the long way, and the page is worth more than
     * the saving.
     * @private
     */
    async _batchResolve(relationship, args, baseValuesArray) {
        try {
            const rowsByKey = await this._batchRows(relationship, args, baseValuesArray);

            return baseValuesArray.map(baseValues => rowsByKey.get(keyHash(baseValues)) ?? []);
        }
        catch(error) {
            this._log("warn", `Reading ${relationship.to} together failed (${error.message}); reading one at a time`);

            return Promise.all(baseValuesArray.map(async baseValues => {
                try {
                    return await this._resolveOne(relationship, args, baseValues);
                }
                catch(readError) {
                    return readError; // DataLoader rejects just this key
                }
            }));
        }
    }

    /**
     * One read of every parent's rows, grouped by the key they matched on.
     * @private
     */
    async _batchRows(relationship, args, baseValuesArray) {
        const target = this._schema.get(relationship.to);
        const joins = relationship.joins;
        const { where, order_by: orderBy, limit, offset, select } = args ?? {};

        const aliasGen = makeAliasGen();
        const targetAlias = aliasGen();
        const aliases = joins.map((_, index) =>
            index === joins.length - 1 ? targetAlias : aliasGen());

        // The columns rows are matched (and grouped) on live on the first hop's
        // table, which for a multi-hop path is a junction rather than the target.
        const keyColumns = joins[0].on.map(pair => `${aliases[0]}.${pair.references}`);
        const keyAliases = keyColumns.map((_, index) => `${KEY_ALIAS}_${index}`);

        // A to-one is a to-many the caller only wants the first of; a nested
        // limit/offset windows each parent, not the batch.
        const perParentLimit = relationship.type === "one" ? 1 : limit;
        const perParentOffset = relationship.type === "one" ? null : offset;

        if(perParentLimit != null || perParentOffset != null) {
            const lateral = await this._lateralRows(relationship, args, baseValuesArray, {
                aliasGen, targetAlias, keyAliases,
                limit: perParentLimit, offset: perParentOffset
            });

            if(lateral)
                return this._rowsByKey(lateral, keyAliases);
        }

        const qb = this._knex({ [aliases[0]]: joins[0].table });

        if(keyColumns.length === 1)
            qb.whereIn(keyColumns[0], baseValuesArray.map(baseValues => baseValues[0]));
        else
            qb.whereIn(keyColumns, baseValuesArray);

        this._joinHops(qb, joins, aliases);

        if(where)
            this._whereBuilder.apply(qb, target, where, targetAlias, aliasGen);

        const selectColumns = [
            ...this._targetColumns(target, targetAlias, select),
            ...keyColumns.map((column, index) => `${column} as ${keyAliases[index]}`)
        ];

        // What the lateral read could not answer is numbered within each parent
        // instead, the window standing in for a limit the read cannot carry.
        const rows = (perParentLimit == null && perParentOffset == null)
            ? await this._orderedRows(qb, target, { selectColumns, orderBy, targetAlias })
            : await this._windowedRows(qb, target, {
                selectColumns, keyColumns, orderBy, targetAlias,
                limit: perParentLimit, offset: perParentOffset
            });

        return this._rowsByKey(rows, keyAliases);
    }

    /**
     * The rows of one batched read, grouped by the key they matched on.
     *
     * Rows arrive in the caller's requested order, so appending in that order leaves each parent's
     * rows ordered the same way.
     * @private
     */
    _rowsByKey(rows, keyAliases) {
        const rowsByKey = new Map();

        for(const row of rows) {
            const hash = keyHash(keyAliases.map(keyAlias => row[keyAlias]));

            for(const keyAlias of keyAliases)
                delete row[keyAlias];
            delete row[ROW_NUMBER_ALIAS];

            const group = rowsByKey.get(hash);
            if(group)
                group.push(row);
            else
                rowsByKey.set(hash, [row]);
        }

        return rowsByKey;
    }

    /**
     * Each parent's own rows, read a parent at a time inside one statement.
     *
     * A nested limit is a limit per parent, and the batch cannot carry it: a limit on a read of
     * every parent's rows together would answer with the first parent's and nothing for the rest.
     * Numbering the rows and keeping the window of that numbering (see _windowedRows) is correct
     * but reads everything the parents have between them before throwing almost all of it away.
     * Over a timeseries that is the difference between reading a row and reading a night: the
     * latest state of 435 races late on election night is 435 rows wanted out of every result ever
     * filed for them.
     *
     * So the parents' keys are carried in as rows, and each one's read is a read of its own with
     * its own ORDER BY and LIMIT - an index descent each, against the index the table already
     * carries for exactly this - joined back laterally. One statement either way.
     *
     * Null for a shape that cannot be read this way, which leaves the caller to window the batch:
     *   - more than one hop, the key then belonging to a junction rather than to the target;
     *   - a key whose type cannot be named to Postgres, an untyped list of keys being read as text.
     * @private
     */
    async _lateralRows(relationship, args, baseValuesArray, { aliasGen, targetAlias, keyAliases, limit, offset }) {
        const joins = relationship.joins;

        if(joins.length !== 1)
            return null;

        const target = this._schema.get(relationship.to);
        const keyTypes = this._parentKeyTypes(target, joins[0]);

        if(!keyTypes)
            return null;

        // The same parent can be in a batch twice - two records of a page holding the same foreign
        // key - and a key read twice is a parent given its rows twice.
        const parents = [...new Map(
            baseValuesArray.map(baseValues => [keyHash(baseValues), baseValues])).values()];

        if(!parents.length)
            return [];

        const { where, order_by: orderBy, select } = args ?? {};

        const parentRead = this._knex({ [targetAlias]: joins[0].table });

        joins[0].on.forEach((pair, index) => parentRead.whereRaw("?? = ??", [
            `${targetAlias}.${pair.references}`,
            `${PARENTS_ALIAS}.${keyAliases[index]}`
        ]));

        if(where)
            this._whereBuilder.apply(parentRead, target, where, targetAlias, aliasGen);

        parentRead.select(this._targetColumns(target, targetAlias, select));

        if(orderBy)
            this._orderByBuilder.apply(parentRead, target, orderBy, targetAlias);
        if(limit != null)
            parentRead.limit(limit);
        if(offset != null)
            parentRead.offset(offset);

        const parentsRow = `(${keyTypes.map(keyType => `?::${keyType}`).join(", ")})`;

        return this._knex
            .select([
                `${targetAlias}.*`,
                ...keyAliases.map(keyAlias => `${PARENTS_ALIAS}.${keyAlias}`)
            ])
            .from(this._knex.raw(
                `(values ${parents.map(() => parentsRow).join(", ")}) as ?? (${keyAliases.map(() => "??").join(", ")})`,
                [...parents.flat(), PARENTS_ALIAS, ...keyAliases]
            ))
            .joinRaw("cross join lateral ? as ??", [parentRead, targetAlias]);
    }

    /**
     * The SQL types the target's key columns are, or null where one of them has no type to name.
     *
     * Single-hop only, which is what makes this answerable: the key is then a column of the target
     * itself, and the target is a collection whose fields say what they hold.
     * @private
     */
    _parentKeyTypes(target, join) {
        const fieldsByColumn = new Map(
            Object.values(target.fields ?? {}).map(field => [field.column, field]));

        const keyTypes = join.on.map(pair =>
            PARENT_KEY_TYPES[fieldsByColumn.get(pair.references)?.type]);

        return keyTypes.every(Boolean) ? keyTypes : null;
    }

    /**
     * The relationship read for a single record, the way it was read before there
     * was a batch to join: the fallback when a batch cannot be combined.
     * @private
     */
    async _resolveOne(relationship, args, baseValues) {
        const target = this._schema.get(relationship.to);
        const { order_by: orderBy, limit, offset, select } = args ?? {};
        const { qb, targetAlias } = this._oneQuery(relationship, args, baseValues);

        const selectColumns = this._targetColumns(target, targetAlias, select);

        if(relationship.type === "one")
            return qb.select(selectColumns).limit(1);

        if(orderBy)
            this._orderByBuilder.apply(qb, target, orderBy, targetAlias);
        if(limit != null)
            qb.limit(limit);
        if(offset != null)
            qb.offset(offset);

        return qb.select(selectColumns);
    }

    /**
     * The related rows of one parent, filtered by the where but not yet ordered,
     * windowed or selected.
     * @private
     */
    _oneQuery(relationship, args, baseValues) {
        const target = this._schema.get(relationship.to);
        const joins = relationship.joins;

        const aliasGen = makeAliasGen();
        const targetAlias = aliasGen();
        const aliases = joins.map((_, index) =>
            index === joins.length - 1 ? targetAlias : aliasGen());

        const qb = this._knex({ [aliases[0]]: joins[0].table });
        joins[0].on.forEach((pair, index) =>
            qb.where(`${aliases[0]}.${pair.references}`, baseValues[index]));

        this._joinHops(qb, joins, aliases);

        if(args?.where)
            this._whereBuilder.apply(qb, target, args.where, targetAlias, aliasGen);

        return { qb, targetAlias };
    }

    /**
     * JOIN each hop after the first onto the one before it.
     * @private
     */
    _joinHops(qb, joins, aliases) {
        for(let index = 1; index < joins.length; index++) {
            const hop = joins[index];
            qb.join({ [aliases[index]]: hop.table }, join => {
                for(const pair of hop.on)
                    join.on(`${aliases[index]}.${pair.references}`, `${aliases[index - 1]}.${pair.column}`);
            });
        }
    }

    /**
     * The target columns to read: those backing the requested field names, or the
     * whole row when the caller did not narrow it. The primary key is always read —
     * it identifies the record regardless of what was asked for — and a field the
     * model computes has no column to read.
     *
     * Narrowing matters most where a collection carries a large column (a document,
     * a config, a blob) that most reads of it do not want: reading the whole row
     * fetches, transfers and parses it every time anyway.
     * @private
     */
    _targetColumns(target, targetAlias, select) {
        if(!select)
            return [`${targetAlias}.*`];

        const columns = new Set();

        for(const fieldName of [...target.primaryKey, ...select]) {
            const field = target.field(fieldName);
            if(field && !field.resolve)
                columns.add(`${targetAlias}.${field.column}`);
        }

        return columns.size ? [...columns] : [`${targetAlias}.*`];
    }

    /** @private */
    async _orderedRows(qb, target, { selectColumns, orderBy, targetAlias }) {
        if(orderBy)
            this._orderByBuilder.apply(qb, target, orderBy, targetAlias);
        return qb.select(selectColumns);
    }

    /**
     * The rows a nested limit/offset selects, taken per parent: number each parent's
     * rows in the caller's order, then keep the window of that numbering. A limit
     * applied to the whole read would answer with one parent's rows and nothing for
     * the rest. One query still covers the whole batch.
     * @private
     */
    async _windowedRows(qb, target, { selectColumns, keyColumns, orderBy, targetAlias, limit, offset }) {
        const partition = keyColumns.map(() => "??").join(", ");
        const terms = orderBy ? this._orderByBuilder.clauses(target, orderBy, targetAlias) : [];
        const ordering = this._orderByBuilder.sql(terms);

        qb.select([
            ...selectColumns,
            this._knex.raw(
                `row_number() over (partition by ${partition}${terms.length ? ` order by ${ordering.sql}` : ""}) as ${ROW_NUMBER_ALIAS}`,
                [...keyColumns, ...ordering.bindings]
            )
        ]);

        const from = offset ?? 0;
        const windowed = this._knex.from(qb.as(BATCH_ALIAS)).where(ROW_NUMBER_ALIAS, ">", from);

        if(limit != null)
            windowed.where(ROW_NUMBER_ALIAS, "<=", from + limit);

        // Reading by the numbering keeps each parent's rows in the caller's order.
        return windowed.select("*").orderBy(ROW_NUMBER_ALIAS);
    }

    /** @private */
    _log(severity, ...messageParts) {
        if(typeof this._model?.log === "function")
            this._model.log(severity, ...messageParts);
    }
}

export default KnexRelationshipResolver;
