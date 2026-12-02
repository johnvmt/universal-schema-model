// Describes one collection as plain data, normalized from a collection's single
// `static definition` object. Logical parts (name, field names+types+writability,
// relationship target+cardinality, functions, primaryKey) are what core reads;
// storage-only keys (a field's `column`, a relationship's `joins` path, the
// `table`, `upsert`) are carried through untouched for the adapter to consume.
//
// Field descriptor (input): "Type" shorthand or { type, scalar?, column?, writable?, inject?, resolve? }
//   type      scalar kind (ID | String | Int | Float | Boolean | Timestamp | JSON | StringList)
//   scalar    API layer: the name the field's scalar goes by, where it is not the
//             kind's own (a numeric column served as `numeric`, a timestamptz as
//             `timestamptz`, the way Hasura names them). The kind still decides the
//             operators and how values coerce.
//   column    adapter: DB column (defaults to the field name)
//   writable  false => omitted from generated mutation inputs (server-managed)
//   inject    name of a server-side injector that supplies this field on write
//   resolve   (record) => value; computed/override getter (bypasses the column).
//             A computed field reads like any other, but has nothing for an adapter
//             to compile against, so it is not filterable, orderable, aggregatable
//             or writable.
//
// Relationship descriptor (input): { to, type, joins?, resolve? }
//   to     target collection name in the SearchSchema
//   type   "one" (to-one) | "many" (to-many)
//   joins  adapter: ordered hop list. A hop is { table, column, references } for a
//          single-column key, or { table, on: [{ column, references }, ...] } for a
//          composite one. `column` names a column on the previous table in the path
//          (the base table for the first hop); `references` names the matching
//          column on that hop's `table`. The last hop's table is the target.
//          Supports multi-table (junction) joins. Hops normalize to the `on` form,
//          so adapters only ever handle the composite case.
//   resolve (record, args) => related record(s); overrides adapter traversal.
//
// Computed descriptor (input): { function?, args?, returns, watches?, resolve? }
//   A field read through a function of the record that takes arguments of its own
//   (Hasura's computed fields): a label in a given localization, a value under a
//   given transformation. Read like a relationship, as an accessor taking
//   { args, where?, order_by?, limit?, offset? }.
//   function  adapter: DB function taking the record's row first (defaults to the key)
//   args      the function's own arguments: name -> "Type" | { type, scalar?, required? }
//   returns   "Type" | { type, scalar? } for a scalar, or { collection, type? } for
//             rows of a collection ("many", the default, or "one")
//   watches   tables the function reads besides the record's own, whose changes
//             can move its answer
//   resolve   (record, args) => value; overrides the adapter
//
// Collection options (input, optional):
//   primaryKey  field name(s); null or [] for a collection with none (a view), which
//               then has no by-key reads
//   aggregate   false => the API layer offers no aggregates over the collection
//
// Function descriptor (input): { mutation?, function?, args?, inject?, returns?, permissions? }
//   mutation    true => a Mutation field (default: Query)
//   function    adapter: DB function name (defaults to the key)
//   args        client args map (name -> { type, required? })
//   inject      server params map (param -> injector name)
//   returns     { kind: "one"|"many"|"scalar", collection?, scalar? }
//   permissions opaque, handed to the app authorize seam
//
// Naming (input, optional): `singular` and `plural` drive the API layer's field
// names (e.g. the by_pk root reads as the singular, list/aggregate/bulk as the
// plural). Defaults: singular = snake_case of the collection name (acronym-aware,
// so AVInput -> av_input), plural = the table name (falling back to the singular).
// Override them to disambiguate two collections that map to the same table.

// PascalCase collection name -> snake_case, treating runs of capitals as an
// acronym boundary (AVInput -> av_input, AVInputDevice -> av_input_device,
// ElementVersion -> element_version, UserRole -> user_role).
const toSnakeCase = (name) => name
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();

// Reduce every join hop to { table, on: [{ column, references }, ...] }, expanding
// the single-column shorthand. Adapters correlate composite and single-column keys
// with one code path.
const normalizeJoins = (joins) => joins == null
    ? null
    : joins.map(({ table, on, column, references }) => ({
        table,
        on: on ?? [{ column, references }]
    }));

// "Type" shorthand or { type, scalar?, required? } -> { type, scalar, required }
const normalizeScalar = (spec) => {
    const { type, scalar = null, required = false } = typeof spec === "string" ? { type: spec } : spec;
    return { type, scalar, required: required === true };
};

const normalizeComputed = (computedName, def) => {
    const returns = typeof def.returns === "string" ? { type: def.returns } : (def.returns ?? {});
    const collection = returns.collection ?? null;

    return {
        name: computedName,
        function: def.function ?? computedName,
        args: Object.fromEntries(
            Object.entries(def.args ?? {}).map(([argName, spec]) => [argName, normalizeScalar(spec)])),
        returns: collection
            ? { kind: returns.type ?? returns.kind ?? "many", collection }
            : { kind: "scalar", type: returns.type, scalar: returns.scalar ?? null },
        watches: [...(def.watches ?? [])],
        resolve: def.resolve ?? null
    };
};

class CollectionSchema {
    constructor({ name, definition = {} }) {
        this.name = name;

        const {
            table = null,
            primaryKey = "id",
            upsert = null,
            singular = null,
            plural = null,
            fields = {},
            relationships = {},
            computed = {},
            functions = {},
            watches = [],
            aggregate = true
        } = definition;

        this.table = table;              // adapter / API root-field naming / subscriptions
        this.upsert = upsert;            // adapter: upsert conflict target, etc.
        this.aggregatable = aggregate !== false;

        /*
         * Tables a read of this collection depends on that nothing in a query names: what a
         * field the model computes had to look up to answer. A live subscription watches them
         * alongside the tables it reads through, having no other way to learn that a computed
         * value has moved.
         */
        this.watches = [...watches];
        this.primaryKey = primaryKey == null ? [] : (Array.isArray(primaryKey) ? primaryKey : [primaryKey]);
        this.hydrate = null;             // set by SearchSchema.reflect via buildModelType

        // API-layer naming: singular (by_pk / insert-one) and plural (list /
        // aggregate / bulk). Defaults derive from the name and table.
        this.singular = singular ?? toSnakeCase(name);
        this.plural = plural ?? table ?? this.singular;

        this.fields = Object.fromEntries(
            Object.entries(fields).map(([fieldName, def]) => {
                const spec = typeof def === "string" ? { type: def } : def;
                return [fieldName, {
                    name: fieldName,
                    type: spec.type,
                    scalar: spec.scalar ?? null,
                    column: spec.column ?? fieldName,
                    writable: spec.writable !== false,
                    inject: spec.inject ?? null,
                    resolve: spec.resolve ?? null
                }];
            })
        );

        this.relationships = Object.fromEntries(
            Object.entries(relationships).map(([relName, def]) => {
                return [relName, {
                    name: relName,
                    to: def.to ?? def.target,      // logical target collection name
                    type: def.type ?? "many",       // "one" | "many"
                    joins: normalizeJoins(def.joins), // adapter hop list
                    resolve: def.resolve ?? null
                }];
            })
        );

        this.computed = Object.fromEntries(
            Object.entries(computed).map(([computedName, def]) => [computedName, normalizeComputed(computedName, def)])
        );

        for(const computedName of Object.keys(this.computed))
            if(computedName in this.fields || computedName in this.relationships)
                throw new Error(`Computed field "${computedName}" on ${name} shares its name with a field or relationship`);

        this.functions = Object.fromEntries(
            Object.entries(functions).map(([fnName, def]) => {
                const returns = def.returns ?? { kind: "one" };
                return [fnName, {
                    name: fnName,
                    function: def.function ?? fnName,
                    mutation: def.mutation === true,
                    args: def.args ?? {},
                    inject: def.inject ?? {},
                    returns: {
                        kind: returns.kind ?? "one",
                        collection: returns.collection ?? name,
                        scalar: returns.scalar ?? null
                    },
                    permissions: def.permissions ?? null,
                    collection: name
                }];
            })
        );
    }

    field(name) {
        return this.fields[name];
    }

    relationship(name) {
        return this.relationships[name];
    }

    function(name) {
        return this.functions[name];
    }

    isField(name) {
        return name in this.fields;
    }

    isRelationship(name) {
        return name in this.relationships;
    }

    computedField(name) {
        return this.computed[name];
    }

    isComputed(name) {
        return name in this.computed;
    }
}

export default CollectionSchema;
