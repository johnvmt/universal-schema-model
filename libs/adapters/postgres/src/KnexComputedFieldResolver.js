import DataLoader from "dataloader";

import WhereBuilder from "./WhereBuilder.js";
import OrderByBuilder from "./OrderByBuilder.js";

const makeAliasGen = () => {
    let n = 0;
    return () => `t${n++}`;
};

// Columns a batched read carries beyond the function's own: the record each value
// or row was computed for, and its position among that record's rows when a limit
// windows them. Both are stripped before hydration.
const KEY_ALIAS = "__usm_key";
const VALUE_ALIAS = "__usm_value";
const ROW_NUMBER_ALIAS = "__usm_row_number";
const ROW_ALIAS = "__usm_row";
const BATCH_ALIAS = "__usm_batch";

// The alias the record's own row is read as, and handed to the function as.
const BASE_ALIAS = "__usm_base";
const RESULT_ALIAS = "__usm_result";

const MAX_LOADERS = 256;

const keyHash = (keyValues) => keyValues
    .map(keyValue => keyValue instanceof Date ? keyValue.toISOString() : String(keyValue))
    .join("\u0000");

// Key values a change notification can name the same way the record does
const NOTIFIABLE_KEY_TYPES = new Set(["string", "number", "boolean"]);

/*
 * Resolves a collection's computed fields: functions of a record that take arguments of their
 * own, the way Hasura's computed fields are - a place's label in a localization, an
 * observation's value under a transformation. This is what core's generated accessors delegate
 * to (via SearchSchema.compute).
 *
 * Each is a Postgres function taking the record's row first, called with its remaining
 * arguments by name, so an argument left out takes the function's own default:
 *
 *   places_priority_label(place, localization_id => 'es')
 *
 * A function returning a scalar answers with the value; one returning rows of a collection
 * answers with those rows, hydrated, filtered, ordered and windowed per record the way a to-many
 * relationship's are. A function returning a single row of a table (rather than a set) still
 * answers with a list, of one row or none, which is how Hasura serves one.
 *
 * Reads are batched: the same field with the same arguments asked of the records of one result
 * set is one statement over all of them. The row a function is handed is the record's row as the
 * table has it, read again by primary key in that statement, rather than the record's values sent
 * back: those have been through JavaScript, and a timestamp that has lost its microseconds is not
 * the row the function would have been called on. A collection without a primary key (a view
 * standing in for a type, say) has nothing to read its row back by, so its records are sent as
 * they are and rebuilt as the collection's row type.
 *
 * Between ticks a value is kept in the RelationshipCache, when given, under the record's key and
 * the tables the field declares it `watches`: a change to the record's row clears it, as does any
 * change to a watched table.
 */
class KnexComputedFieldResolver {
    /**
     * @param searchSchema the model's search schema
     * @param collectionSchema the collection whose computed fields this resolves
     * @param knex
     * @param options { model, relationshipCache }
     */
    constructor(searchSchema, collectionSchema, knex, { model = null, relationshipCache = null } = {}) {
        this._schema = searchSchema;
        this._collection = collectionSchema;
        this._knex = knex;
        this._model = model;
        this._cache = relationshipCache;
        this._whereBuilder = new WhereBuilder(searchSchema, knex);
        this._orderByBuilder = new OrderByBuilder(searchSchema, knex);
        this._loaders = new Map();
    }

    /**
     * @param computedName computed field on this resolver's collection
     * @param record hydrated record (exposes .properties, the raw row)
     * @param args { args, where, order_by, limit, offset, select } - `args` are the
     *        function's own; the rest apply to the rows a row-returning field answers with
     */
    async resolve(computedName, record, args = {}) {
        const computed = this._collection.computedField(computedName);
        if(!computed)
            throw new Error(`Unknown computed field "${computedName}" on ${this._collection.name}`);

        const functionArgs = this._functionArgs(computed, args?.args);
        const readArgs = { ...(args ?? {}), args: functionArgs };

        const recordKey = this._recordKey(record);
        if(recordKey === null)
            return computed.returns.kind === "scalar" ? null : [];

        const result = await this._read(computed, readArgs, recordKey);

        if(computed.returns.kind === "scalar")
            return result;

        const target = this._schema.get(computed.returns.collection);
        return result.map(row => target.hydrate(row));
    }

    /**
     * The function's own arguments as given, checked against what it declares. An
     * argument left out is left to the function's default; one given as null is
     * passed as NULL.
     * @private
     */
    _functionArgs(computed, given = {}) {
        const functionArgs = {};

        for(const [name, value] of Object.entries(given ?? {})) {
            if(!(name in computed.args))
                throw new Error(`Unknown argument "${name}" for ${this._collection.name}.${computed.name}`);
            if(value !== undefined)
                functionArgs[name] = value;
        }

        for(const [name, spec] of Object.entries(computed.args))
            if(spec.required && functionArgs[name] == null)
                throw new Error(`Missing argument "${name}" for ${this._collection.name}.${computed.name}`);

        return functionArgs;
    }

    /**
     * How a record is found again in the statement: its primary-key values, or its
     * whole row for a collection without a key. Null when its key is missing, which
     * no row can match.
     * @private
     */
    _recordKey(record) {
        const primaryKey = this._collection.primaryKey;

        if(!primaryKey.length)
            return { row: record.properties };

        const values = primaryKey.map(fieldName =>
            record.properties[this._collection.field(fieldName)?.column ?? fieldName]);

        return values.some(value => value == null) ? null : { values };
    }

    /** @private */
    _read(computed, args, recordKey) {
        const loaderKey = `${computed.name}\u0000${JSON.stringify(args)}`;
        const loader = this._loader(computed, args, loaderKey);

        const cacheable = this._cache != null
            && recordKey.values
            && recordKey.values.every(value => NOTIFIABLE_KEY_TYPES.has(typeof value));

        if(!cacheable)
            return loader.load(recordKey);

        const entryKey = `\u0002${this._collection.name}\u0000${loaderKey}\u0000${keyHash(recordKey.values)}`;
        const cached = this._cache.get(entryKey);
        if(cached)
            return cached;

        const result = loader.load(recordKey);

        this._cache.set(entryKey, result, {
            table: this._collection.table,
            columns: this._collection.primaryKey.map(fieldName => this._collection.field(fieldName)?.column ?? fieldName),
            values: recordKey.values,
            tables: [
                ...computed.watches,
                ...(computed.returns.collection ? [this._schema.get(computed.returns.collection).table] : [])
            ]
        });

        return result;
    }

    /** @private */
    _loader(computed, args, key) {
        let loader = this._loaders.get(key);
        if(!loader) {
            loader = new DataLoader(
                recordKeys => this._batch(computed, args, recordKeys),
                { cache: false } // batch within a tick; holding values is the cache's
            );

            if(this._loaders.size >= MAX_LOADERS)
                this._loaders.delete(this._loaders.keys().next().value);

            this._loaders.set(key, loader);
        }

        return loader;
    }

    /**
     * One statement for every record in the batch, its answers in the order asked.
     * @private
     */
    async _batch(computed, args, recordKeys) {
        try {
            const { base, keyColumns, rowExpression, keysOf } = this._base(recordKeys);
            const keyAliases = keyColumns.map((_, index) => `${KEY_ALIAS}_${index}`);
            const keySelect = keyColumns.map((column, index) => `${column} as ${keyAliases[index]}`);
            const call = this._call(computed, rowExpression, args.args);

            if(computed.returns.kind === "scalar") {
                const rows = await base.select([
                    ...keySelect,
                    this._knex.raw(`${call.sql} as ??`, [...call.bindings, VALUE_ALIAS])
                ]);

                const values = new Map(rows.map(row =>
                    [keyHash(keyAliases.map(keyAlias => row[keyAlias])), row[VALUE_ALIAS] ?? null]));

                return keysOf.map(keys => values.get(keyHash(keys)) ?? null);
            }

            const rows = await this._rows(computed, args, { base, keyColumns, keySelect, call });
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

            return keysOf.map(keys => rowsByKey.get(keyHash(keys)) ?? []);
        }
        catch(error) {
            return recordKeys.map(() => error);
        }
    }

    /**
     * The records' own rows, as a FROM the function is called against: the table read
     * by primary key, or the records' values rebuilt as the collection's row type.
     * @private
     */
    _base(recordKeys) {
        const collection = this._collection;

        if(collection.primaryKey.length) {
            const columns = collection.primaryKey.map(fieldName => collection.field(fieldName)?.column ?? fieldName);
            const keysOf = recordKeys.map(recordKey => recordKey.values);
            const distinct = [...new Map(keysOf.map(keys => [keyHash(keys), keys])).values()];

            const base = this._knex({ [BASE_ALIAS]: collection.table });

            if(columns.length === 1)
                base.whereIn(`${BASE_ALIAS}.${columns[0]}`, distinct.map(keys => keys[0]));
            else
                base.whereIn(columns.map(column => `${BASE_ALIAS}.${column}`), distinct);

            // the table's alias alone is a reference to the whole row
            return {
                base,
                keyColumns: columns.map(column => `${BASE_ALIAS}.${column}`),
                keysOf,
                rowExpression: { sql: "??", bindings: [BASE_ALIAS] }
            };
        }

        // no key to read the row back by: the records go as they are, numbered
        const keysOf = recordKeys.map((_, index) => [index + 1]);

        return {
            base: this._knex.from(this._knex.raw(
                "jsonb_array_elements(?::jsonb) with ordinality as ?? (??, ??)",
                [JSON.stringify(recordKeys.map(recordKey => recordKey.row)), BASE_ALIAS, ROW_ALIAS, `${KEY_ALIAS}_ordinal`]
            )),
            keyColumns: [`${BASE_ALIAS}.${KEY_ALIAS}_ordinal`],
            keysOf,
            rowExpression: {
                sql: "jsonb_populate_record(null::??, ??)",
                bindings: [collection.table, `${BASE_ALIAS}.${ROW_ALIAS}`]
            }
        };
    }

    /**
     * fn(row, name => value, ...)
     * @private
     */
    _call(computed, rowExpression, functionArgs) {
        const names = Object.keys(functionArgs ?? {});

        return {
            sql: `??(${[rowExpression.sql, ...names.map(() => "?? => ?")].join(", ")})`,
            bindings: [
                computed.function,
                ...rowExpression.bindings,
                ...names.flatMap(name => [name, this._argValue(computed.args[name], functionArgs[name])])
            ]
        };
    }

    /** @private */
    _argValue(spec, value) {
        if(value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date))
            return JSON.stringify(value);
        return value;
    }

    /**
     * The rows a row-returning function answers with, for every record at once: the
     * function called laterally per record, the empty row a single-row function
     * answers with when it finds nothing dropped, then the caller's where, order and
     * per-record window.
     * @private
     */
    async _rows(computed, args, { base, keyColumns, keySelect, call }) {
        const target = this._schema.get(computed.returns.collection);
        const { where, order_by: orderBy, limit, offset, select } = args;
        const aliasGen = makeAliasGen();

        base.joinRaw(`cross join lateral ${call.sql} as ??`, [...call.bindings, RESULT_ALIAS])
            .whereRaw("not (?? is null)", [RESULT_ALIAS]);

        if(where)
            this._whereBuilder.apply(base, target, where, RESULT_ALIAS, aliasGen);

        const columns = [...this._targetColumns(target, select), ...keySelect];

        const terms = orderBy ? this._orderByBuilder.clauses(target, orderBy, RESULT_ALIAS) : [];
        const perRecordLimit = computed.returns.kind === "one" ? 1 : limit;

        if(perRecordLimit == null && offset == null) {
            if(terms.length) {
                const ordering = this._orderByBuilder.sql(terms);
                base.orderByRaw(ordering.sql, ordering.bindings);
            }
            return base.select(columns);
        }

        const ordering = this._orderByBuilder.sql(terms);
        base.select([
            ...columns,
            this._knex.raw(
                `row_number() over (partition by ${keyColumns.map(() => "??").join(", ")}${terms.length ? ` order by ${ordering.sql}` : ""}) as ??`,
                [...keyColumns, ...ordering.bindings, ROW_NUMBER_ALIAS]
            )
        ]);

        const from = offset ?? 0;
        const windowed = this._knex.from(base.as(BATCH_ALIAS)).where(ROW_NUMBER_ALIAS, ">", from);
        if(perRecordLimit != null)
            windowed.where(ROW_NUMBER_ALIAS, "<=", from + perRecordLimit);

        return windowed.select("*").orderBy(ROW_NUMBER_ALIAS);
    }

    /** @private */
    _targetColumns(target, select) {
        if(!select)
            return [`${RESULT_ALIAS}.*`];

        const columns = new Set();
        for(const fieldName of [...target.primaryKey, ...select]) {
            const field = target.field(fieldName);
            if(field && !field.resolve)
                columns.add(`${RESULT_ALIAS}.${field.column}`);
        }

        return columns.size ? [...columns] : [`${RESULT_ALIAS}.*`];
    }
}

export default KnexComputedFieldResolver;
