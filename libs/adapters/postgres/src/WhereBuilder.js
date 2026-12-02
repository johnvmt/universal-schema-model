import { OPERATORS, OPERATORS_BY_TYPE, SCALAR_TYPES, coerce } from "usm-core";

const AGGREGATE_SUFFIX = "_aggregate";

// Compiles a Hasura-style `where` object into knex clauses. Relationship filters
// become correlated EXISTS subqueries (so the base result set is never
// multiplied and _not maps cleanly to NOT EXISTS). Reentrant: callers pass a
// fresh aliasGen per top-level query so nested subqueries never collide.
class WhereBuilder {
    constructor(searchSchema, knex) {
        this._schema = searchSchema;
        this._knex = knex;
    }

    /**
     * Constrain `qb` with `where`, interpreting keys against `collection`.
     * @param qb knex query builder to constrain
     * @param collection CollectionSchema the where applies to
     * @param where the where object
     * @param alias the alias `collection` is exposed as within `qb`
     * @param aliasGen () => unique alias string for subquery tables
     */
    apply(qb, collection, where, alias, aliasGen) {
        for (const [key, value] of Object.entries(where)) {
            if (value === undefined)
                continue;

            if (key === "_and") {
                for (const sub of value)
                    qb.andWhere(builder => this.apply(builder, collection, sub, alias, aliasGen));
            }
            else if (key === "_or") {
                qb.andWhere(builder => {
                    for (const sub of value)
                        builder.orWhere(inner => this.apply(inner, collection, sub, alias, aliasGen));
                });
            }
            else if (key === "_not") {
                qb.andWhereNot(builder => this.apply(builder, collection, value, alias, aliasGen));
            }
            else if (collection.isField(key)) {
                this._applyComparison(qb, alias, collection.field(key), value);
            }
            else if (collection.isRelationship(key)) {
                this._applyRelationship(qb, collection.relationship(key), value, alias, aliasGen);
            }
            else if (key.endsWith(AGGREGATE_SUFFIX)
                     && collection.isRelationship(key.slice(0, -AGGREGATE_SUFFIX.length))) {
                const relationship = collection.relationship(key.slice(0, -AGGREGATE_SUFFIX.length));
                this._applyCountPredicate(qb, relationship, value, alias, aliasGen);
            }
            else {
                throw new Error(`Unknown field "${key}" on ${collection.name}`);
            }
        }

        return qb;
    }

    /**
     * Apply comparison operators ({ _eq, _gt, _in, ... }) against a single column
     * @private
     */
    _applyComparison(qb, alias, field, operations) {
        const column = `${alias}.${field.column}`;
        const isList = field.type === SCALAR_TYPES.StringList;

        for (const [op, raw] of Object.entries(operations)) {
            const operator = OPERATORS[op];
            if (!operator)
                throw new Error(`Unknown operator "${op}"`);

            if (operator.kind === "list" && !isList)
                throw new Error(`Operator "${op}" is for a list of text, and ${field.name} is not one`);

            // a list is compared to a list, element by element placeholder, since knex would
            // otherwise take the one array binding for a list of values
            if (isList && operator.kind !== "null") {
                if (!OPERATORS_BY_TYPE.StringList.includes(op))
                    throw new Error(`Operator "${op}" can't be used on a list of text (${field.name})`);

                if (raw === null || raw === undefined)
                    throw new Error(`Operator "${op}" needs a list to compare ${field.name} to`);

                const values = coerce(field.type, raw);
                qb.whereRaw(`?? ${operator.sql} ARRAY[${values.map(() => "?").join(", ")}]::text[]`, [column, ...values]);
                continue;
            }

            switch (operator.kind) {
                case "in":
                    qb.whereIn(column, coerce(field.type, raw));
                    break;
                case "nin":
                    qb.whereNotIn(column, coerce(field.type, raw));
                    break;
                case "null":
                    raw ? qb.whereNull(column) : qb.whereNotNull(column);
                    break;
                default:
                    qb.where(column, operator.sql, coerce(field.type, raw));
            }
        }
    }

    /**
     * Correlated EXISTS subquery for an object or array relationship. Negation
     * is handled by the caller (_not wraps this in a NOT group).
     * @private
     */
    _applyRelationship(qb, relationship, nestedWhere, parentAlias, aliasGen) {
        const target = this._schema.get(relationship.to);
        const targetAlias = aliasGen();

        qb.whereExists(sub => {
            this._correlate(sub, relationship, parentAlias, targetAlias, aliasGen);
            this.apply(sub, target, nestedWhere, targetAlias, aliasGen);
        });
    }

    /**
     * Build the FROM/JOIN and correlation clause for a relationship subquery,
     * walking the relationship's ordered `joins` path. Each hop carries an `on`
     * list of { column, references } pairs: `column` is on the previous table (the
     * parent for the first hop), `references` on that hop's `table`. A hop with
     * several pairs is a composite key and correlates on all of them. The last
     * hop's table is the target, exposed as `targetAlias`. Supports single-table
     * FKs, junctions and multi-table (N-hop) joins.
     * @private
     */
    _correlate(sub, relationship, parentAlias, targetAlias, aliasGen) {
        const joins = relationship.joins ?? [];
        if (joins.length === 0)
            throw new Error(`Relationship "${relationship.name}" has no joins`);

        const aliases = joins.map((_, index) =>
            index === joins.length - 1 ? targetAlias : aliasGen());

        // first hop: FROM the first table, correlated back to the parent row
        sub.from({ [aliases[0]]: joins[0].table });
        for (const pair of joins[0].on)
            sub.whereRaw("??.?? = ??.??", [
                aliases[0], pair.references,
                parentAlias, pair.column
            ]);

        // subsequent hops: JOIN each next table onto the previous one
        for (let index = 1; index < joins.length; index++) {
            const hop = joins[index];
            sub.join({ [aliases[index]]: hop.table }, join => {
                for (const pair of hop.on)
                    join.on(`${aliases[index]}.${pair.references}`, `${aliases[index - 1]}.${pair.column}`);
            });
        }
    }

    /**
     * Filter by the count of related rows, Hasura-style:
     *   <rel>_aggregate: { count: { predicate: { _gte: 2 }, filter: <where on related> } }
     * Compiles to a correlated scalar count subquery compared against the predicate.
     * @private
     */
    _applyCountPredicate(qb, relationship, aggregateWhere, parentAlias, aliasGen) {
        const predicate = aggregateWhere?.count?.predicate;
        if (!predicate)
            throw new Error(`Missing count.predicate for ${relationship.name}_aggregate`);

        const target = this._schema.get(relationship.to);
        const targetAlias = aliasGen();

        const countSub = this._knex.count("*");
        this._correlate(countSub, relationship, parentAlias, targetAlias, aliasGen);

        const filter = aggregateWhere.count.filter;
        if (filter)
            this.apply(countSub, target, filter, targetAlias, aliasGen);

        const { sql, bindings } = countSub.toSQL();

        for (const [op, raw] of Object.entries(predicate)) {
            const operator = OPERATORS[op];
            if (!operator || operator.kind !== "compare")
                throw new Error(`Unsupported count operator "${op}"`);
            qb.whereRaw(`(${sql}) ${operator.sql} ?`, [...bindings, parseInt(raw, 10)]);
        }
    }
}

export default WhereBuilder;
