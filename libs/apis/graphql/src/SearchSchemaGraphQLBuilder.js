import { SCALAR_TYPES } from "usm-core";
import {
    GRAPHQL_SCALAR,
    isBuiltInScalarName,
    comparisonExpName,
    comparisonExpSDL
} from "./comparisonExpressions.js";
import { sharedProjection, sharedRead } from "./sharedResolution.js";

const NUMERIC_TYPES = new Set([SCALAR_TYPES.Int, SCALAR_TYPES.Float]);
const NUMERIC_AGGREGATES = ["max", "min", "avg", "sum"];

const AGGREGATE_SUFFIX = "_aggregate";
const BOOLEAN_CONNECTIVES = new Set(["_and", "_or"]);

/*
 * A where with every null in it dropped, as Hasura reads one under
 * HASURA_GRAPHQL_V1_BOOLEAN_NULL_COLLAPSE: `{ id: { _eq: null } }` asks nothing of id, rather
 * than matching rows whose id is null, and a relationship left with nothing to ask is asked
 * only to exist. A client can then write one query with optional filters and leave out the
 * variables it has no value for.
 *
 * An operator's value is never looked inside - a JSON value compared for equality is the value,
 * nulls and all.
 */
const collapseNulls = (where) => {
    if(where === null || typeof where !== "object" || Array.isArray(where))
        return where;

    const collapsed = {};

    for(const [key, value] of Object.entries(where)) {
        if(value == null)
            continue;

        if(BOOLEAN_CONNECTIVES.has(key))
            collapsed[key] = [].concat(value).filter(clause => clause != null).map(collapseNulls);
        else if(key === "_not" || !key.startsWith("_"))
            collapsed[key] = collapseNulls(value);
        else
            collapsed[key] = value; // an operator's value
    }

    return collapsed;
};

// Marks the parent of a nested <relationship>_aggregate, as against a root
// <plural>_aggregate, whose parent is its own arguments
const NESTED_AGGREGATE = Symbol("nestedAggregate");

// Turns a (domain-agnostic) SearchSchema into GraphQL { typeDefs, resolvers }
// ready for makeExecutableSchema. For each collection it emits the object type,
// a Hasura-style <Name>_bool_exp, <Name>_order_by, <Name>_select_column, a
// <Name>_aggregate, and the root query fields (list / by_pk / aggregate), all
// wired to the collection's searcher. Relationship fields reuse the hydrated model type's own accessors
// (so existing DataLoaders keep serving nested reads).
//
// Field naming: root field names come from the collection's `plural` (list /
// aggregate / bulk mutations) and `singular` (by_pk / insert-one), so a collection
// whose table already carries a domain prefix needs no extra prefixing. Mutations
// read verb-first with the noun's cardinality carrying the single-vs-bulk meaning
// (insert_<singular> for one row, insert_<plural> for many) rather than a `_one`
// suffix. The optional rootFieldPrefix is prepended to the front of every field
// (before the mutation verb), e.g. "store_" to mount alongside a hand-written schema.
//
// Options:
//   rootFieldPrefix  string prepended to the FRONT of every root field name
//                    (default ""), before the mutation verb — e.g. "store_" to
//                    mount alongside a hand-written schema without colliding.
//   typePrefix       string prepended to every generated object/input/aggregate
//                    TYPE name (default ""), e.g. "Store" so the object type for
//                    the Template collection becomes StoreTemplate. Use together
//                    with rootFieldPrefix to stitch into a schema that already
//                    defines types/fields of the unprefixed names. The shared
//                    scalar comparison inputs (String_comparison_exp, ...), the
//                    order_by enum and count_comparison_exp are NOT prefixed.
//   scalars          map of custom scalar name -> GraphQLScalarType for any
//                    custom scalars used (e.g. ISO8601Timestamp, JSON).
//   subscriptions    when true, also emit a Subscription type with one
//                    live-query field per collection (same args as the list
//                    query plus poll_interval and refresh_interval, the second
//                    re-reading on that clock instead of on changes). Requires
//                    subscriptionManager.
//   subscriptionManager  a SubscriptionManager that turns (collection, args)
//                    into an async iterator (NOTIFY-driven or polling). Required
//                    when subscriptions is true.
//   streamingSubscriptions  when true, also emit a Hasura-style <plural>_stream
//                    field per collection: a cursor-based stream that delivers
//                    each row once, in cursor order, in batches — as against a
//                    live query, which re-sends its whole result set whenever any
//                    of it changes. Requires streamingSubscriptionManager, and can
//                    be enabled with or without live-query subscriptions.
//   streamingSubscriptionManager  a StreamingSubscriptionManager that turns
//                    (collection, { where, cursor, batchSize }) into an async
//                    iterable. Required when streamingSubscriptions is true.
//   mutations        when true, also emit a Mutation type with Hasura-style
//                    insert_/update_/delete_ (+ _one / _by_pk) fields per
//                    collection, wired to the collection searcher's write ops.
//   authorize        optional async ({ operation, collection, args, context, info })
//                    called before every generated resolver runs; throw to deny.
//                    operation is one of select | insert | update | delete.
//   transformInput   optional async ({ operation, collection, input, context, info })
//                    called for every write with the incoming payload (an insert
//                    object, or an update _set); return the payload to persist.
//                    Lets callers inject/override fields generically (e.g. stamp
//                    user_id from context). Runs per-object for bulk inserts.
//                    operation is one of insert | update.
//   fieldDependencies which fields a read has to fetch for a field this builder did
//                    not generate, as { <collection name> | "*": { <field>: [<field
//                    names>] } }. A read narrows the columns it fetches to what the
//                    query selected, which it can only do for fields it knows; a
//                    caller that extends a generated type (attaching `user` off a
//                    user_id, say) declares what that field reads here, and "*"
//                    declares it for every collection at once. An undeclared field
//                    is not an error — the read falls back to the whole row.
//   nullCollapse     when true, a null anywhere in a `where` asks nothing, as Hasura
//                    reads one with HASURA_GRAPHQL_V1_BOOLEAN_NULL_COLLAPSE set (see
//                    collapseNulls). Off by default: `{ _eq: null }` is then handed
//                    to the adapter as written.
//
// Collections without a primary key get no by_pk fields; collections declared
// `aggregate: false` get no root or nested _aggregate fields and no aggregate
// predicates or ordering through them. A collection's computed fields read as
// fields taking an `args` input of the function's own arguments - a scalar, or
// for one returning rows, a list of the returned collection taking where /
// order_by / limit / offset like a to-many relationship.
class SearchSchemaGraphQLBuilder {
    constructor(searchSchema, {
        rootFieldPrefix = "",
        typePrefix = "",
        scalars = {},
        subscriptions = false,
        subscriptionManager = null,
        streamingSubscriptions = false,
        streamingSubscriptionManager = null,
        mutations = false,
        authorize = null,
        transformInput = null,
        injectors = {},
        fieldDependencies = {},
        nullCollapse = false
    } = {}) {
        if(subscriptions && !subscriptionManager)
            throw new Error("subscriptions require a subscriptionManager");

        if(streamingSubscriptions && !streamingSubscriptionManager)
            throw new Error("streaming subscriptions require a streamingSubscriptionManager");

        this._schema = searchSchema;
        this._prefix = rootFieldPrefix;
        this._typePrefix = typePrefix;
        this._scalars = scalars;
        this._subscriptions = subscriptions;
        this._subscriptionManager = subscriptionManager;
        this._streamingSubscriptions = streamingSubscriptions;
        this._streamingSubscriptionManager = streamingSubscriptionManager;
        this._mutations = mutations;
        this._authorize = authorize;
        this._transformInput = transformInput;
        this._injectors = injectors;
        this._fieldDependencies = fieldDependencies;
        this._nullCollapse = nullCollapse;
        this._fieldsByColumn = new Map(); // collection name -> (column -> field name)
        this._collections = Object.values(searchSchema.collections);
        this._functions = Object.values(searchSchema.functions ?? {});
        this._queryFunctions = this._functions.filter(fn => !fn.mutation);
        this._mutationFunctions = this._functions.filter(fn => fn.mutation);
    }

    // GraphQL type name for a collection (object type + basis for its
    // _bool_exp / _order_by / _aggregate type names), honoring typePrefix.
    _typeName(collection) {
        return `${this._typePrefix}${collection.name}`;
    }

    build() {
        return {
            typeDefs: this._buildTypeDefs(),
            resolvers: this._buildResolvers()
        };
    }

    // --- shared naming helpers -------------------------------------------------

    // the name a field's (or argument's, or computed value's) scalar goes by
    _gqlType(field) {
        return field.scalar ?? GRAPHQL_SCALAR[field.type];
    }

    _isPrimaryKey(collection, fieldName) {
        return collection.primaryKey.includes(fieldName);
    }

    _hasPrimaryKey(collection) {
        return collection.primaryKey.length > 0;
    }

    _where(where) {
        return this._nullCollapse ? collapseNulls(where) : where;
    }

    // to-many relationships whose target offers aggregates
    _aggregatedRelationships(collection) {
        return Object.values(collection.relationships).filter(relationship =>
            relationship.type !== "one" && this._schema.get(relationship.to).aggregatable);
    }

    _computedFields(collection) {
        return Object.values(collection.computed ?? {});
    }

    // the input type a computed field's function arguments are given as, or null for a
    // function taking none. Named for the function, as Hasura names it.
    _computedArgsType(computed) {
        return Object.keys(computed.args).length
            ? `${this._typePrefix}${computed.function}_args`
            : null;
    }

    // Fields the storage layer can actually address. A field with a `resolve` is
    // computed in the model, so it reads like any other field but cannot be
    // filtered, ordered or aggregated — there is nothing for the adapter to compile
    // into SQL.
    _storedFields(collection) {
        return Object.values(collection.fields).filter(field => !field.resolve);
    }

    _numericFields(collection) {
        return this._storedFields(collection).filter(field => NUMERIC_TYPES.has(field.type));
    }

    // list / aggregate roots read as the (plural) collection name
    _rootField(collection, suffix = "") {
        return `${this._prefix}${collection.plural}${suffix}`;
    }

    // by_pk returns a single record, so it reads as the singular name
    _byPkField(collection) {
        return `${this._prefix}${collection.singular}_by_pk`;
    }

    // a stream delivers rows, so it reads as the plural name, Hasura-style
    _streamField(collection) {
        return this._rootField(collection, "_stream");
    }

    // verb-first mutation field name; cardinality carries the single-vs-bulk
    // meaning (insert_<singular> vs insert_<plural>), with an optional _by_pk.
    // The prefix (if any) sits at the very front, e.g. store_insert_<singular>.
    _mutationField(verb, collection, { single = false, byPk = false } = {}) {
        const noun = single ? collection.singular : collection.plural;
        return `${this._prefix}${verb}_${noun}${byPk ? "_by_pk" : ""}`;
    }

    /**
     * The scalars in use, by the name each goes by, with the kind behind it: what
     * decides its operators. A name standing for two kinds cannot be given one
     * comparison input, so is an error.
     * @returns {Map<string, {type: string, compared: boolean}>} compared when a stored
     *          field uses it, and so it needs a comparison input
     */
    _usedScalars() {
        const used = new Map();

        const use = (spec, compared, where) => {
            const name = this._gqlType(spec);
            const existing = used.get(name);

            if(existing && existing.type !== spec.type)
                throw new Error(`Scalar "${name}" stands for both ${existing.type} and ${spec.type} (at ${where})`);

            used.set(name, { type: spec.type, compared: compared || (existing?.compared ?? false) });
        };

        for (const collection of this._collections) {
            for (const field of Object.values(collection.fields))
                use(field, !field.resolve, `${collection.name}.${field.name}`);

            for (const computed of this._computedFields(collection)) {
                for (const [argName, arg] of Object.entries(computed.args))
                    use(arg, false, `${collection.name}.${computed.name}(${argName})`);
                if (computed.returns.kind === "scalar")
                    use(computed.returns, false, `${collection.name}.${computed.name}`);
            }
        }

        for (const descriptor of this._functions) {
            for (const [argName, arg] of Object.entries(descriptor.args))
                if (GRAPHQL_SCALAR[arg.type])
                    use(arg, false, `${descriptor.name}(${argName})`);
        }

        return used;
    }

    _customScalarNames() {
        return [...this._usedScalars().keys()].filter(name => !isBuiltInScalarName(name));
    }

    // --- type definitions ------------------------------------------------------

    _buildTypeDefs() {
        const usedScalars = this._usedScalars();

        const blocks = [];

        // custom scalar declarations (built-ins need none)
        for (const name of this._customScalarNames())
            blocks.push(`scalar ${name}`);

        // shared ordering + count-predicate inputs
        blocks.push(this._orderByEnumSDL());
        blocks.push(this._countComparisonSDL());

        if(this._streamingSubscriptions)
            blocks.push(this._cursorOrderingEnumSDL());

        // comparison inputs for each scalar a stored field uses
        for (const [name, { type, compared }] of usedScalars)
            if (compared)
                blocks.push(comparisonExpSDL(type, name));

        // the function-argument inputs of computed fields, one per function
        blocks.push(...this._computedArgsSDL());

        // per-collection types
        for (const collection of this._collections) {
            blocks.push(this._objectTypeSDL(collection));
            blocks.push(this._boolExpSDL(collection));
            blocks.push(this._orderBySDL(collection));
            blocks.push(this._selectColumnSDL(collection));

            if (collection.aggregatable) {
                blocks.push(this._aggregateBoolExpSDL(collection));
                blocks.push(...this._aggregateSDL(collection));
                blocks.push(...this._aggregateOrderBySDL(collection));
            }

            if(this._streamingSubscriptions)
                blocks.push(...this._streamCursorSDL(collection));
        }

        blocks.push(this._querySDL());

        if(this._subscriptions || this._streamingSubscriptions)
            blocks.push(this._subscriptionSDL());

        // Mutation type is needed for CRUD mutations OR for any declared mutation function.
        if(this._mutations) {
            for (const collection of this._collections)
                blocks.push(...this._mutationInputSDL(collection));
            blocks.push(this._mutationSDL());
        }
        else if(this._mutationFunctions.length) {
            blocks.push(this._functionOnlyMutationSDL());
        }

        return blocks.join("\n\n");
    }

    // --- declared functions (root Query/Mutation fields) -----------------------

    _functionReturnType(descriptor) {
        const returns = descriptor.returns;
        if(returns.kind === "scalar")
            return GRAPHQL_SCALAR[returns.scalar] ?? returns.scalar;

        const typeName = `${this._typePrefix}${returns.collection}`;
        return returns.kind === "many" ? `[${typeName}!]!` : typeName;
    }

    _functionFieldLine(descriptor) {
        const args = Object.entries(descriptor.args)
            .map(([name, spec]) => `${name}: ${GRAPHQL_SCALAR[spec.type] ?? spec.type}${spec.required ? "!" : ""}`)
            .join(", ");
        const signature = args ? `${descriptor.name}(${args})` : descriptor.name;
        return `    ${signature}: ${this._functionReturnType(descriptor)}`;
    }

    // Mutation type containing only declared functions (used when CRUD mutations
    // are off but a function is declared as a mutation).
    _functionOnlyMutationSDL() {
        return [
            "type Mutation {",
            ...this._mutationFunctions.map(fn => this._functionFieldLine(fn)),
            "}"
        ].join("\n");
    }

    _orderByEnumSDL() {
        return [
            "enum order_by {",
            "    asc",
            "    desc",
            "    asc_nulls_first",
            "    asc_nulls_last",
            "    desc_nulls_first",
            "    desc_nulls_last",
            "}"
        ].join("\n");
    }

    // which way a stream reads its cursor column; Hasura spells these upper-case,
    // unlike the order_by enum, and clients written against it send them that way
    _cursorOrderingEnumSDL() {
        return [
            "enum cursor_ordering {",
            "    ASC",
            "    DESC",
            "}"
        ].join("\n");
    }

    // A stream's cursor: which column to read in order, and the value to start
    // after. The value input carries every stored column so any of them can serve,
    // but one cursor names exactly one of them.
    _streamCursorSDL(collection) {
        const typeName = this._typeName(collection);

        const valueLines = [`input ${typeName}_stream_cursor_value_input {`];
        for (const field of this._storedFields(collection))
            valueLines.push(`    ${field.name}: ${this._gqlType(field)}`);
        valueLines.push("}");

        return [
            valueLines.join("\n"),
            [
                `input ${typeName}_stream_cursor_input {`,
                `    initial_value: ${typeName}_stream_cursor_value_input!`,
                "    ordering: cursor_ordering",
                "}"
            ].join("\n")
        ];
    }

    _countComparisonSDL() {
        return [
            "input count_comparison_exp {",
            "    _eq: Int",
            "    _neq: Int",
            "    _gt: Int",
            "    _gte: Int",
            "    _lt: Int",
            "    _lte: Int",
            "}"
        ].join("\n");
    }

    _objectTypeSDL(collection) {
        const lines = [`type ${this._typeName(collection)} {`];

        for (const field of Object.values(collection.fields)) {
            const nullability = this._isPrimaryKey(collection, field.name) ? "!" : "";
            lines.push(`    ${field.name}: ${this._gqlType(field)}${nullability}`);
        }

        for (const relationship of Object.values(collection.relationships)) {
            const targetName = this._typeName(this._schema.get(relationship.to));

            if (relationship.type === "one") {
                lines.push(`    ${relationship.name}: ${targetName}`);
            }
            else {
                // array relationships accept the same filtering/ordering/pagination
                // args as the list query, so nested reads can filter and sort.
                // distinct_on is not among them: a nested read already runs once per
                // parent record, so it windows per parent without deduplicating
                const args = `where: ${targetName}_bool_exp, order_by: [${targetName}_order_by!], limit: Int, offset: Int`;
                lines.push(`    ${relationship.name}(${args}): [${targetName}!]!`);

                if (this._schema.get(relationship.to).aggregatable)
                    lines.push(`    ${relationship.name}${AGGREGATE_SUFFIX}(${args}): ${targetName}_aggregate!`);
            }
        }

        for (const computed of this._computedFields(collection))
            lines.push(`    ${this._computedFieldSignature(computed)}`);

        lines.push("}");
        return lines.join("\n");
    }

    // name(args: <function>_args[!], ...): type
    _computedFieldSignature(computed) {
        const argsType = this._computedArgsType(computed);
        const required = Object.values(computed.args).some(arg => arg.required);
        const args = argsType ? [`args: ${argsType}${required ? "!" : ""}`] : [];

        if (computed.returns.kind === "scalar") {
            const signature = args.length ? `${computed.name}(${args.join(", ")})` : computed.name;
            return `${signature}: ${this._gqlType(computed.returns)}`;
        }

        const targetName = this._typeName(this._schema.get(computed.returns.collection));
        args.push(`where: ${targetName}_bool_exp`, `order_by: [${targetName}_order_by!]`, "limit: Int", "offset: Int");
        return `${computed.name}(${args.join(", ")}): [${targetName}!]!`;
    }

    // one input per function, carrying its own arguments; a function computing more
    // than one field (on more than one collection) shares its input between them
    _computedArgsSDL() {
        const inputs = new Map();

        for (const collection of this._collections) {
            for (const computed of this._computedFields(collection)) {
                const argsType = this._computedArgsType(computed);
                if (!argsType)
                    continue;

                const sdl = [
                    `input ${argsType} {`,
                    ...Object.entries(computed.args).map(([name, arg]) =>
                        `    ${name}: ${this._gqlType(arg)}${arg.required ? "!" : ""}`),
                    "}"
                ].join("\n");

                if (inputs.has(argsType) && inputs.get(argsType) !== sdl)
                    throw new Error(`Computed fields calling ${computed.function} declare its arguments differently`);

                inputs.set(argsType, sdl);
            }
        }

        return [...inputs.values()];
    }

    _boolExpSDL(collection) {
        const boolExp = `${this._typeName(collection)}_bool_exp`;
        const lines = [
            `input ${boolExp} {`,
            `    _and: [${boolExp}!]`,
            `    _or: [${boolExp}!]`,
            `    _not: ${boolExp}`
        ];

        for (const field of this._storedFields(collection))
            lines.push(`    ${field.name}: ${comparisonExpName(field.type, this._gqlType(field))}`);

        for (const relationship of Object.values(collection.relationships)) {
            const target = this._schema.get(relationship.to);
            const targetName = this._typeName(target);
            lines.push(`    ${relationship.name}: ${targetName}_bool_exp`);
            if (relationship.type !== "one" && target.aggregatable)
                lines.push(`    ${relationship.name}${AGGREGATE_SUFFIX}: ${targetName}_aggregate_bool_exp`);
        }

        lines.push("}");
        return lines.join("\n");
    }

    _aggregateBoolExpSDL(collection) {
        const typeName = this._typeName(collection);
        return [
            `input ${typeName}_aggregate_bool_exp {`,
            `    count: ${typeName}_aggregate_count_bool_exp`,
            "}",
            "",
            `input ${typeName}_aggregate_count_bool_exp {`,
            "    predicate: count_comparison_exp!",
            `    filter: ${typeName}_bool_exp`,
            "}"
        ].join("\n");
    }

    // ordering by the collection's own columns, by a to-one's (at any depth), and by
    // a to-many's aggregates
    _orderBySDL(collection) {
        const lines = [`input ${this._typeName(collection)}_order_by {`];
        for (const field of this._storedFields(collection))
            lines.push(`    ${field.name}: order_by`);

        for (const relationship of Object.values(collection.relationships)) {
            const target = this._schema.get(relationship.to);
            if (relationship.type === "one")
                lines.push(`    ${relationship.name}: ${this._typeName(target)}_order_by`);
            else if (target.aggregatable)
                lines.push(`    ${relationship.name}${AGGREGATE_SUFFIX}: ${this._typeName(target)}_aggregate_order_by`);
        }

        lines.push("}");
        return lines.join("\n");
    }

    // what a parent can be ordered by of this collection's rows, when they hang off
    // it as a to-many: their count, and the max/min/avg/sum of a numeric column
    _aggregateOrderBySDL(collection) {
        if (!collection.aggregatable)
            return [];

        const typeName = this._typeName(collection);
        const numericFields = this._numericFields(collection);
        const blocks = [];

        const lines = [`input ${typeName}_aggregate_order_by {`, "    count: order_by"];
        if (numericFields.length)
            for (const aggregate of NUMERIC_AGGREGATES)
                lines.push(`    ${aggregate}: ${typeName}_${aggregate}_order_by`);
        lines.push("}");
        blocks.push(lines.join("\n"));

        if (numericFields.length) {
            for (const aggregate of NUMERIC_AGGREGATES) {
                blocks.push([
                    `input ${typeName}_${aggregate}_order_by {`,
                    ...numericFields.map(field => `    ${field.name}: order_by`),
                    "}"
                ].join("\n"));
            }
        }

        return blocks;
    }

    // the columns a read can name: what `distinct_on` deduplicates by
    _selectColumnSDL(collection) {
        const lines = [`enum ${this._typeName(collection)}_select_column {`];
        for (const field of this._storedFields(collection))
            lines.push(`    ${field.name}`);
        lines.push("}");
        return lines.join("\n");
    }

    _aggregateSDL(collection) {
        const typeName = this._typeName(collection);
        const blocks = [];

        blocks.push([
            `type ${typeName}_aggregate {`,
            `    aggregate: ${typeName}_aggregate_fields`,
            `    nodes: [${typeName}!]!`,
            "}"
        ].join("\n"));

        const numericFields = this._numericFields(collection);

        const aggregateFields = [`type ${typeName}_aggregate_fields {`, "    count: Int!"];
        if (numericFields.length) {
            aggregateFields.push(`    max: ${typeName}_max_fields`);
            aggregateFields.push(`    min: ${typeName}_min_fields`);
            aggregateFields.push(`    avg: ${typeName}_avg_fields`);
            aggregateFields.push(`    sum: ${typeName}_sum_fields`);
        }
        aggregateFields.push("}");
        blocks.push(aggregateFields.join("\n"));

        if (numericFields.length) {
            // max/min/sum keep the column's own type; avg is fractional
            for (const [suffix, gqlType] of [["max", null], ["min", null], ["sum", null], ["avg", "Float"]]) {
                const lines = [`type ${typeName}_${suffix}_fields {`];
                for (const field of numericFields)
                    lines.push(`    ${field.name}: ${gqlType ?? this._gqlType(field)}`);
                lines.push("}");
                blocks.push(lines.join("\n"));
            }
        }

        return blocks;
    }

    _querySDL() {
        const lines = ["type Query {"];

        for (const collection of this._collections) {
            const typeName = this._typeName(collection);
            const listArgs = `where: ${typeName}_bool_exp, order_by: [${typeName}_order_by!], limit: Int, offset: Int, `
                + `distinct_on: [${typeName}_select_column!]`;

            lines.push(`    ${this._rootField(collection)}(${listArgs}): [${typeName}!]!`);

            if (this._hasPrimaryKey(collection))
                lines.push(`    ${this._byPkField(collection)}(${this._pkArgs(collection)}): ${typeName}`);

            if (collection.aggregatable)
                lines.push(`    ${this._rootField(collection, "_aggregate")}(${listArgs}): ${typeName}_aggregate!`);
        }

        for (const descriptor of this._queryFunctions)
            lines.push(this._functionFieldLine(descriptor));

        lines.push("}");
        return lines.join("\n");
    }

    // per collection: a list live-query (mirroring the list query args), a
    // Hasura-style single-record by-pk live-query, and a cursor-based stream
    _subscriptionSDL() {
        const lines = ["type Subscription {"];

        for (const collection of this._collections) {
            const typeName = this._typeName(collection);

            if(this._subscriptions) {
                const args = `where: ${typeName}_bool_exp, order_by: [${typeName}_order_by!], limit: Int, offset: Int, `
                    + `distinct_on: [${typeName}_select_column!], poll_interval: Int, refresh_interval: Int`;
                lines.push(`    ${this._rootField(collection)}(${args}): [${typeName}!]!`);

                if (this._hasPrimaryKey(collection))
                    lines.push(`    ${this._byPkField(collection)}(${this._pkArgs(collection)}, poll_interval: Int, refresh_interval: Int): ${typeName}`);
            }

            if(this._streamingSubscriptions) {
                // batch_size is optional here where Hasura requires it, so a client
                // can take the server's batch; a client that sends one is unaffected
                const streamArgs = `batch_size: Int, cursor: [${typeName}_stream_cursor_input]!, where: ${typeName}_bool_exp`;
                lines.push(`    ${this._streamField(collection)}(${streamArgs}): [${typeName}!]!`);
            }
        }

        lines.push("}");
        return lines.join("\n");
    }

    // per-collection mutation input/response types
    _mutationInputSDL(collection) {
        const typeName = this._typeName(collection);
        const blocks = [];

        // insert_input / set_input: every writable stored field, all nullable
        // (partial writes). Non-writable fields (writable:false) are server-managed
        // and never accepted from clients — they can only be set via a pre-write
        // hook — and computed fields have no column to write to.
        for (const suffix of ["insert_input", "set_input"]) {
            const lines = [`input ${typeName}_${suffix} {`];
            for (const field of this._storedFields(collection))
                if(field.writable !== false)
                    lines.push(`    ${field.name}: ${this._gqlType(field)}`);
            lines.push("}");
            blocks.push(lines.join("\n"));
        }

        // pk_columns_input: the primary-key fields (required)
        if (this._hasPrimaryKey(collection)) {
            const pkLines = [`input ${typeName}_pk_columns_input {`];
            for (const column of collection.primaryKey)
                pkLines.push(`    ${column}: ${this._gqlType(collection.field(column))}!`);
            pkLines.push("}");
            blocks.push(pkLines.join("\n"));
        }

        // bulk mutation response
        blocks.push([
            `type ${typeName}_mutation_response {`,
            "    affected_rows: Int!",
            `    returning: [${typeName}!]!`,
            "}"
        ].join("\n"));

        return blocks;
    }

    _pkArgs(collection) {
        return collection.primaryKey
            .map(column => `${column}: ${this._gqlType(collection.field(column))}!`)
            .join(", ");
    }

    _mutationSDL() {
        const lines = ["type Mutation {"];

        for (const collection of this._collections) {
            const typeName = this._typeName(collection);
            const byPk = this._hasPrimaryKey(collection);

            lines.push(`    ${this._mutationField("insert", collection, { single: true })}(object: ${typeName}_insert_input!): ${typeName}`);
            lines.push(`    ${this._mutationField("insert", collection)}(objects: [${typeName}_insert_input!]!): ${typeName}_mutation_response`);
            if (byPk)
                lines.push(`    ${this._mutationField("update", collection, { single: true, byPk: true })}(pk_columns: ${typeName}_pk_columns_input!, _set: ${typeName}_set_input): ${typeName}`);
            lines.push(`    ${this._mutationField("update", collection)}(where: ${typeName}_bool_exp!, _set: ${typeName}_set_input): ${typeName}_mutation_response`);
            if (byPk)
                lines.push(`    ${this._mutationField("delete", collection, { single: true, byPk: true })}(${this._pkArgs(collection)}): ${typeName}`);
            lines.push(`    ${this._mutationField("delete", collection)}(where: ${typeName}_bool_exp!): ${typeName}_mutation_response`);
        }

        for (const descriptor of this._mutationFunctions)
            lines.push(this._functionFieldLine(descriptor));

        lines.push("}");
        return lines.join("\n");
    }

    // --- resolvers -------------------------------------------------------------

    _buildResolvers() {
        // include only the custom scalars actually declared in the type defs
        const usedCustomScalars = new Set(this._customScalarNames());
        const scalars = Object.fromEntries(
            Object.entries(this._scalars).filter(([name]) => usedCustomScalars.has(name))
        );

        const resolvers = { ...scalars, Query: {} };
        if(this._subscriptions || this._streamingSubscriptions)
            resolvers.Subscription = {};
        if(this._mutations || this._mutationFunctions.length)
            resolvers.Mutation = {};

        for (const collection of this._collections) {
            const searcher = this._schema.searcher(collection.name);
            const hasPrimaryKey = this._hasPrimaryKey(collection);

            // root query fields (context threaded so authorize can run)
            resolvers.Query[this._rootField(collection)] = async (obj, args, context, info) => {
                await this._runAuthorize("select", collection, args, context, info);
                return searcher.search({ ...args, where: this._where(args.where), select: this._projection(collection, info) });
            };
            if (hasPrimaryKey) {
                resolvers.Query[this._byPkField(collection)] = async (obj, args, context, info) => {
                    await this._runAuthorize("select", collection, args, context, info);
                    return this._resolveByPk(searcher, collection, args, this._projection(collection, info));
                };
            }
            if (collection.aggregatable) {
                resolvers.Query[this._rootField(collection, "_aggregate")] = async (obj, args, context, info) => {
                    await this._runAuthorize("select", collection, args, context, info);
                    return { ...args, where: this._where(args.where) }; // passed to _aggregate resolvers
                };
            }

            if(this._mutations)
                this._addMutationResolvers(resolvers.Mutation, searcher, collection);

            // live-query subscription: the manager multiplexes into cohorts and
            // drives refetches via NOTIFY (if the table is covered) or polling
            if(this._subscriptions) {
                // the manager keys payloads by the collection's table name, which
                // differs from the (possibly prefixed) subscription field name, so
                // map it explicitly rather than relying on the default resolver
                const listTable = collection.table;
                resolvers.Subscription[this._rootField(collection)] = {
                    subscribe: (obj, args, context, info) => this._subscriptionManager.subscribe(
                        collection.name,
                        args?.where === undefined ? args : { ...args, where: this._where(args.where) },
                        { relatedTables: this._selectedTables(collection, info) }
                    ),
                    resolve: payload => payload[listTable]
                };

                // Hasura-style single-record live query: subscribe to the collection
                // filtered by primary key and project the (at most one) row, keyed by
                // the by_pk field so the default field resolver picks it up.
                const subscriptionManager = this._subscriptionManager;
                const byPkField = this._byPkField(collection);
                const collectionName = collection.name;
                const table = collection.table;
                const primaryKey = collection.primaryKey;
                const selectedTables = (info) => this._selectedTables(collection, info);
                if (hasPrimaryKey) {
                    resolvers.Subscription[byPkField] = {
                        subscribe: async function* (obj, args, context, info) {
                            const { poll_interval, refresh_interval, ...pk } = args ?? {};
                            const where = { _and: primaryKey.map(column => ({ [column]: { _eq: pk[column] } })) };
                            const iterator = subscriptionManager.subscribe(
                                collectionName,
                                { where, limit: 1, poll_interval, refresh_interval },
                                { relatedTables: selectedTables(info) }
                            );
                            for await (const payload of iterator)
                                yield sharedProjection(payload, byPkField,
                                    () => ({ [byPkField]: (payload[table] ?? [])[0] ?? null }));
                        }
                    };
                }
            }

            // cursor-based stream: each payload carries the next batch of rows past
            // the one before it, so a row is delivered once rather than re-sent with
            // the rest of a result set every time any of it changes
            if(this._streamingSubscriptions) {
                const streamTable = collection.table;
                resolvers.Subscription[this._streamField(collection)] = {
                    subscribe: async (obj, args, context, info) => {
                        await this._runAuthorize("select", collection, args, context, info);

                        return this._streamingSubscriptionManager.subscribe(collection.name, {
                            where: this._where(args.where),
                            cursor: this._streamCursor(collection, args.cursor),
                            batchSize: args.batch_size
                        });
                    },
                    resolve: payload => payload[streamTable]
                };
            }

            // relationship fields delegate to the hydrated model type's accessor,
            // threading the field args (where / order_by / limit / offset) so array
            // relationships can filter, sort and paginate nested reads. Under a
            // live-query payload each read is shared between the cohort's members.
            const relationshipResolvers = {};
            for (const relationship of Object.values(collection.relationships)) {
                const name = relationship.name;

                if (relationship.type === "one") {
                    // A to-one is read through the target collection's own key loader,
                    // which caches whole records — narrowing it would put a partial
                    // record in a cache the rest of the schema reads from.
                    relationshipResolvers[name] = (record, args, context, info) =>
                        sharedRead(info, record, name, () => record[name]());
                }
                else {
                    const target = this._schema.get(relationship.to);
                    relationshipResolvers[name] = (record, args, context, info) => {
                        const readArgs = {
                            ...(args ?? {}),
                            where: this._where(args?.where),
                            select: this._projection(target, info)
                        };

                        return sharedRead(info, record, `${name}\u0000${JSON.stringify(readArgs)}`,
                            () => record[name](readArgs));
                    };

                    // the parent of the nested aggregate's `aggregate` and `nodes`
                    if (target.aggregatable) {
                        relationshipResolvers[`${name}${AGGREGATE_SUFFIX}`] = (record, args) => ({
                            [NESTED_AGGREGATE]: {
                                collection: collection.name,
                                relationship: name,
                                record,
                                args: { ...(args ?? {}), where: this._where(args?.where) }
                            }
                        });
                    }
                }
            }

            // computed fields delegate to the hydrated model type's accessor, the
            // function's arguments under `args` and, for one returning rows, the same
            // filtering, ordering and windowing as a to-many
            for (const computed of this._computedFields(collection)) {
                const name = computed.name;
                const target = computed.returns.collection ? this._schema.get(computed.returns.collection) : null;

                relationshipResolvers[name] = (record, args, context, info) => {
                    const readArgs = target
                        ? { ...(args ?? {}), where: this._where(args?.where), select: this._projection(target, info) }
                        : { ...(args ?? {}) };

                    return sharedRead(info, record, `\u0003${name}\u0000${JSON.stringify(readArgs)}`,
                        () => record[name](readArgs));
                };
            }

            if (Object.keys(relationshipResolvers).length)
                resolvers[this._typeName(collection)] = relationshipResolvers;

            // aggregate node + aggregate-fields resolution, for a root <plural>_aggregate
            // (whose parent is its arguments) or a nested <relationship>_aggregate
            if (!collection.aggregatable)
                continue;

            resolvers[`${this._typeName(collection)}_aggregate`] = {
                nodes: (parent, args, context, info) => {
                    const nested = parent[NESTED_AGGREGATE];
                    const select = this._projection(collection, info);

                    if (!nested)
                        return searcher.search({ ...parent, select });

                    const readArgs = { ...nested.args, select };
                    return sharedRead(info, nested.record, `${nested.relationship}\u0000${JSON.stringify(readArgs)}`,
                        () => nested.record[nested.relationship](readArgs));
                },
                aggregate: (parent, args, context, info) => {
                    const nested = parent[NESTED_AGGREGATE];
                    const requested = this._requestedAggregates(collection, info);

                    if (!nested) {
                        return searcher.aggregate({
                            where: parent.where,
                            distinct_on: parent.distinct_on,
                            ...requested
                        });
                    }

                    const { where, order_by, limit, offset } = nested.args;
                    const aggregateArgs = { where, order_by, limit, offset, ...requested };
                    return sharedRead(info, nested.record,
                        `\u0004${nested.relationship}\u0000${JSON.stringify(aggregateArgs)}`,
                        () => this._schema.relateAggregate(nested.collection, nested.relationship, nested.record, aggregateArgs));
                }
            };
        }

        // declared function resolvers (root Query/Mutation fields)
        for(const descriptor of this._functions)
            this._addFunctionResolver(resolvers, descriptor);

        return resolvers;
    }

    // A resolver for a declared DB function: authorize, resolve injected params via
    // the injectors map, merge with client args, then call the function caller.
    _addFunctionResolver(resolvers, descriptor) {
        const root = descriptor.mutation ? "Mutation" : "Query";
        const collection = this._schema.get(descriptor.collection);

        resolvers[root][descriptor.name] = async (obj, args, context, info) => {
            await this._runAuthorize(
                "function",
                collection,
                { function: descriptor, permissions: descriptor.permissions, args },
                context,
                info
            );

            const params = { ...(args ?? {}) };
            for(const [param, injectorName] of Object.entries(descriptor.inject)) {
                const injector = this._injectors[injectorName];
                if(!injector)
                    throw new Error(`No injector "${injectorName}" for function "${descriptor.name}"`);
                params[param] = await injector({ context, info, args });
            }

            return this._schema.functionCaller().call(descriptor, params);
        };
    }

    /**
     * The cursor a stream reads by, from the `cursor` argument.
     *
     * The argument is a list for Hasura's sake — a single cursor coerces into one —
     * but a stream reads by exactly one column, so anything else is rejected here
     * rather than silently read by whichever came first. A named column with a null
     * value means no lower bound: stream the collection from the beginning, which is
     * what a client with no checkpoint yet sends.
     */
    _streamCursor(collection, cursorArgument) {
        const cursors = (Array.isArray(cursorArgument) ? cursorArgument : [cursorArgument]).filter(cursor => cursor != null);

        if(cursors.length !== 1)
            throw new Error(`A stream over ${collection.table} takes exactly one cursor (got ${cursors.length})`);

        const { initial_value: initialValue, ordering } = cursors[0];
        const columns = Object.keys(initialValue ?? {});

        if(columns.length !== 1)
            throw new Error(
                `A stream over ${collection.table} reads by exactly one column, ` +
                `but its cursor named ${columns.length ? columns.join(", ") : "none"}`
            );

        return {
            column: columns[0],
            initialValue: initialValue[columns[0]],
            ordering: ordering ?? "ASC"
        };
    }

    async _resolveByPk(searcher, collection, args, select = null) {
        if (typeof searcher.searchByPk === "function")
            return searcher.searchByPk(args, { select });

        const where = { _and: collection.primaryKey.map(column => ({ [column]: { _eq: args[column] } })) };
        const rows = await searcher.search({ where, limit: 1, select });
        return rows[0] ?? null;
    }

    // Run the app-supplied authorize policy (if any) before an operation.
    async _runAuthorize(operation, collection, args, context, info) {
        if(this._authorize)
            await this._authorize({ operation, collection, args, context, info });
    }

    // Run the app-supplied write transform (if any) over a single write payload
    // (insert object or update _set), letting callers inject/override fields from
    // context. Returns the (possibly replaced) payload; a nullish return is ignored.
    async _runTransformInput(operation, collection, input, context, info) {
        if(!this._transformInput)
            return input;
        const transformed = await this._transformInput({ operation, collection, input, context, info });
        return transformed ?? input;
    }

    // Hasura-style mutation resolvers, wired to the collection searcher's writes.
    _addMutationResolvers(mutationResolvers, searcher, collection) {
        const primaryKey = collection.primaryKey;

        mutationResolvers[this._mutationField("insert", collection, { single: true })] = async (obj, args, context, info) => {
            await this._runAuthorize("insert", collection, args, context, info);
            const object = await this._runTransformInput("insert", collection, args.object ?? {}, context, info);
            return searcher.insertOne(object);
        };
        mutationResolvers[this._mutationField("insert", collection)] = async (obj, args, context, info) => {
            await this._runAuthorize("insert", collection, args, context, info);
            const objects = await Promise.all(
                (args.objects ?? []).map(object => this._runTransformInput("insert", collection, object ?? {}, context, info))
            );
            return searcher.insert(objects);
        };
        mutationResolvers[this._mutationField("update", collection, { single: true, byPk: true })] = async (obj, args, context, info) => {
            await this._runAuthorize("update", collection, args, context, info);
            const set = await this._runTransformInput("update", collection, args._set ?? {}, context, info);
            return searcher.updateByPk(args.pk_columns, set);
        };
        mutationResolvers[this._mutationField("update", collection)] = async (obj, args, context, info) => {
            await this._runAuthorize("update", collection, args, context, info);
            const set = await this._runTransformInput("update", collection, args._set ?? {}, context, info);
            return searcher.update(args.where, set);
        };
        mutationResolvers[this._mutationField("delete", collection, { single: true, byPk: true })] = async (obj, args, context, info) => {
            await this._runAuthorize("delete", collection, args, context, info);
            const pk = {};
            for (const column of primaryKey)
                pk[column] = args[column];
            return searcher.deleteByPk(pk);
        };
        mutationResolvers[this._mutationField("delete", collection)] = async (obj, args, context, info) => {
            await this._runAuthorize("delete", collection, args, context, info);
            return searcher.delete(args.where);
        };
    }

    _numericAggregateFields(collection) {
        const names = this._numericFields(collection).map(field => field.name);
        return Object.fromEntries(NUMERIC_AGGREGATES.map(aggregate => [aggregate, names]));
    }

    /**
     * What the query actually asked for under `aggregate`, as the adapter's aggregate
     * arguments: which of max/min/avg/sum over which fields, and whether the count is
     * wanted. A query reading nothing but the count then costs one count rather than a
     * pass of every numeric aggregate over every numeric column.
     *
     * Without resolve info there is nothing to read, so every aggregate is computed as
     * before - a caller reaching the searcher directly still gets the whole set.
     */
    _requestedAggregates(collection, info) {
        const selections = (info?.fieldNodes ?? []).flatMap(
            fieldNode => this._selectedFields(fieldNode.selectionSet, info.fragments)
        );

        if(!selections.length)
            return { count: true, fields: this._numericAggregateFields(collection) };

        const numericFieldNames = new Set(this._numericFields(collection).map(field => field.name));
        const fields = {};

        for(const selection of selections) {
            const aggregate = selection.name.value;

            if(!NUMERIC_AGGREGATES.includes(aggregate))
                continue;

            const fieldNames = this._selectedFields(selection.selectionSet, info.fragments)
                .map(aggregateSelection => aggregateSelection.name.value)
                .filter(fieldName => numericFieldNames.has(fieldName)); // skips __typename

            fields[aggregate] = [...new Set([...(fields[aggregate] ?? []), ...fieldNames])];
        }

        return {
            count: selections.some(selection => selection.name.value === "count"),
            fields: fields
        };
    }

    /**
     * The tables a subscription reads *through* this collection: for every nested
     * relationship field it selects, the target's table plus any junction tables the
     * relationship joins through, all the way down. A live query only ever refetches
     * its own rows, so these are what tell the manager that nested data — a race's
     * per-candidate vote counts, say — has moved and the payload has to go out again.
     */
    _selectedTables(collection, info) {
        const tables = new Set();

        const walk = (walkCollection, selectionSet) => {
            for(const selection of this._selectedFields(selectionSet, info?.fragments)) {
                const name = selection.name.value;

                const computed = walkCollection.computed?.[name];
                if(computed) {
                    for(const table of computed.watches)
                        tables.add(table);

                    if(computed.returns.collection) {
                        const target = this._schema.get(computed.returns.collection);
                        tables.add(target.table);
                        walk(target, selection.selectionSet);
                    }
                    continue;
                }

                const aggregated = name.endsWith(AGGREGATE_SUFFIX)
                    && walkCollection.relationships?.[name.slice(0, -AGGREGATE_SUFFIX.length)];
                const relationship = walkCollection.relationships?.[name] ?? (aggregated || null);

                if(!relationship)
                    continue; // a scalar field, or __typename

                const target = this._schema.get(relationship.to);

                tables.add(target.table);
                for(const hop of relationship.joins ?? [])
                    tables.add(hop.table);

                // an aggregate's rows are under its `nodes`
                if(aggregated && !walkCollection.relationships?.[name]) {
                    for(const aggregateSelection of this._selectedFields(selection.selectionSet, info?.fragments))
                        if(aggregateSelection.name.value === "nodes")
                            walk(target, aggregateSelection.selectionSet);
                }
                else
                    walk(target, selection.selectionSet);
            }
        };

        // the document bounds the walk: GraphQL forbids fragment cycles
        for(const fieldNode of info?.fieldNodes ?? [])
            walk(collection, fieldNode.selectionSet);

        return [...tables];
    }

    /**
     * The field of a collection backing a given column, for reading a relationship's
     * own key columns back as the fields a projection is expressed in.
     */
    _fieldByColumn(collection, column) {
        let byColumn = this._fieldsByColumn.get(collection.name);

        if(!byColumn) {
            byColumn = new Map();
            for(const field of Object.values(collection.fields))
                byColumn.set(field.column, field.name);
            this._fieldsByColumn.set(collection.name, byColumn);
        }

        return byColumn.get(column);
    }

    /**
     * The fields a query actually needs of a collection, as the `select` a searcher or
     * relationship resolver narrows its read to — or null for "the whole row", which is
     * both the answer when nothing was selected and the answer whenever this cannot
     * account for everything that was.
     *
     * Reading the whole row costs most where a collection carries a large column that
     * most queries of it do not want: an element's config, a document, a blob. Asking
     * for an element's versions by id should not fetch every version's config.
     *
     * A selected field is accounted for when it is a stored field (read its column), or
     * a relationship (read the key columns it is resolved through, which is what its
     * accessor reads off this record), or declared in `fieldDependencies`. Anything else
     * — a field the model computes, a field some other layer attached — could read any
     * part of the record, so the whole row is read and nothing is guessed.
     */
    _projection(collection, info) {
        if(!info?.fieldNodes?.length)
            return null;

        const declared = {
            ...(this._fieldDependencies["*"] ?? {}),
            ...(this._fieldDependencies[collection.name] ?? {})
        };

        const fields = new Set();

        for(const fieldNode of info.fieldNodes) {
            for(const selection of this._selectedFields(fieldNode.selectionSet, info.fragments)) {
                const name = selection.name.value;

                if(name === "__typename")
                    continue;

                const field = collection.fields[name];
                if(field) {
                    if(field.resolve)
                        return null; // computed: no telling what it reads
                    fields.add(name);
                    continue;
                }

                const relationship = collection.relationships[name]
                    ?? (name.endsWith(AGGREGATE_SUFFIX) ? collection.relationships[name.slice(0, -AGGREGATE_SUFFIX.length)] : null);
                if(relationship) {
                    const hop = relationship.joins?.[0];
                    if(!hop)
                        return null; // resolved some other way; no key columns to read

                    for(const pair of hop.on) {
                        const dependency = this._fieldByColumn(collection, pair.column);
                        if(!dependency)
                            return null;
                        fields.add(dependency);
                    }
                    continue;
                }

                // a computed field's function is handed the row read again by primary key;
                // a collection without one hands over the record itself, all of it
                const computed = collection.computed?.[name];
                if(computed) {
                    if(computed.resolve || !this._hasPrimaryKey(collection))
                        return null;
                    for(const fieldName of collection.primaryKey)
                        fields.add(fieldName);
                    continue;
                }

                const dependencies = declared[name];
                if(!dependencies)
                    return null; // not ours to account for

                for(const dependency of dependencies)
                    fields.add(dependency);
            }
        }

        return fields.size ? [...fields] : null;
    }

    /**
     * The field selections of a selection set, reading through fragments so a query that
     * keeps its aggregates in a fragment is understood the same as one that inlines them.
     */
    _selectedFields(selectionSet, fragments) {
        const fields = [];

        for(const selection of selectionSet?.selections ?? []) {
            if(selection.kind === "Field")
                fields.push(selection);
            else if(selection.kind === "InlineFragment")
                fields.push(...this._selectedFields(selection.selectionSet, fragments));
            else if(selection.kind === "FragmentSpread")
                fields.push(...this._selectedFields(fragments?.[selection.name.value]?.selectionSet, fragments));
        }

        return fields;
    }
}

export default SearchSchemaGraphQLBuilder;
