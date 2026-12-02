import WhereBuilder from "./WhereBuilder.js";

// Compiles a Hasura-style `order_by` ([{ field: asc }, ...] or { field: asc })
// into knex .orderBy() clauses. Orders by the collection's scalar fields and,
// given the search schema, through its relationships:
//   { child: { name: asc } }                   a to-one's fields, at any depth
//   { children_aggregate: { count: desc } }    a to-many's count
//   { children_aggregate: { max: { order: asc } } }  ... or its max/min/avg/sum
// Each relationship term is a correlated scalar subquery, so ordering by one never
// multiplies the rows being ordered.
const DIRECTIONS = Object.freeze({
    asc:              { order: "asc" },
    desc:             { order: "desc" },
    asc_nulls_first:  { order: "asc", nulls: "first" },
    asc_nulls_last:   { order: "asc", nulls: "last" },
    desc_nulls_first: { order: "desc", nulls: "first" },
    desc_nulls_last:  { order: "desc", nulls: "last" }
});

const AGGREGATE_SUFFIX = "_aggregate";
const NUMERIC_AGGREGATES = ["max", "min", "avg", "sum"];

// Relationship subqueries get aliases of their own, apart from the t0, t1, ... a
// where compiles, so a subquery never correlates against an alias it shadows.
const makeAliasGen = () => {
    let n = 0;
    return () => `o${n++}`;
};

class OrderByBuilder {
    /**
     * @param searchSchema needed to order through relationships; without it only a
     *        collection's own fields can be ordered by
     * @param knex
     */
    constructor(searchSchema = null, knex = null) {
        this._schema = searchSchema;
        this._knex = knex;
        this._whereBuilder = searchSchema && knex ? new WhereBuilder(searchSchema, knex) : null;
    }

    /**
     * The ordering as terms, in order: { column, order, nulls } for a column, or
     * { subquery, order, nulls } for a value read through a relationship. Callers
     * that can use knex's own .orderBy() want apply(); this is for the ones that have
     * to write the ordering themselves, such as inside a window function.
     */
    clauses(collection, orderBy, alias, aliasGen = makeAliasGen()) {
        const entries = orderBy == null ? [] : (Array.isArray(orderBy) ? orderBy : [orderBy]);
        const terms = [];

        for (const entry of entries)
            if (entry != null)
                terms.push(...this._entryTerms(collection, entry, alias, aliasGen));

        return terms;
    }

    apply(qb, collection, orderBy, alias) {
        for (const term of this.clauses(collection, orderBy, alias)) {
            if (term.column)
                qb.orderBy(term.column, term.order, term.nulls);
            else
                qb.orderByRaw(`? ${term.order}${term.nulls ? ` nulls ${term.nulls}` : ""}`, [term.subquery]);
        }
    }

    /**
     * Terms as SQL and bindings, `??` for a column and `?` for a subquery, for an
     * ORDER BY written out by hand.
     */
    sql(terms) {
        return {
            sql: terms.map(term =>
                `${term.column ? "??" : "?"} ${term.order}${term.nulls ? ` nulls ${term.nulls}` : ""}`).join(", "),
            bindings: terms.map(term => term.column ?? term.subquery)
        };
    }

    /** @private */
    _entryTerms(collection, entry, alias, aliasGen) {
        const terms = [];

        for (const [name, value] of Object.entries(entry)) {
            if (value == null)
                continue;

            const field = collection.field(name);
            if (field) {
                if (field.resolve)
                    throw new Error(`Cannot order by computed field "${name}" on ${collection.name}`);

                terms.push({ column: `${alias}.${field.column}`, ...this._direction(value) });
                continue;
            }

            const relationship = collection.relationship?.(name);
            if (relationship?.type === "one") {
                terms.push(...this._relationshipTerms(relationship, value, alias, aliasGen));
                continue;
            }

            const aggregated = name.endsWith(AGGREGATE_SUFFIX)
                ? collection.relationship?.(name.slice(0, -AGGREGATE_SUFFIX.length))
                : null;
            if (aggregated && aggregated.type !== "one") {
                terms.push(...this._aggregateTerms(aggregated, value, alias, aliasGen));
                continue;
            }

            throw new Error(`Cannot order by unknown field "${name}" on ${collection.name}`);
        }

        return terms;
    }

    /** @private */
    _direction(direction) {
        const spec = DIRECTIONS[direction];
        if (!spec)
            throw new Error(`Unknown order direction "${direction}"`);
        return { order: spec.order, nulls: spec.nulls };
    }

    /**
     * A to-one's own ordering, each of its terms read through a subquery correlated
     * to this row. A term that is itself a subquery (a to-one of the to-one) is
     * nested inside.
     * @private
     */
    _relationshipTerms(relationship, nestedOrderBy, parentAlias, aliasGen) {
        this._requireSchema(relationship);

        const target = this._schema.get(relationship.to);
        const targetAlias = aliasGen();

        return this.clauses(target, nestedOrderBy, targetAlias, aliasGen).map(term => {
            const subquery = this._knex.select(term.column ? this._knex.ref(term.column) : term.subquery).limit(1);
            this._whereBuilder._correlate(subquery, relationship, parentAlias, targetAlias, aliasGen);
            return { subquery, order: term.order, nulls: term.nulls };
        });
    }

    /** @private */
    _aggregateTerms(relationship, aggregateOrderBy, parentAlias, aliasGen) {
        this._requireSchema(relationship);

        const target = this._schema.get(relationship.to);
        const terms = [];

        const aggregateTerm = (expression, direction) => {
            const targetAlias = aliasGen();
            const subquery = this._knex.select(expression(targetAlias));
            this._whereBuilder._correlate(subquery, relationship, parentAlias, targetAlias, aliasGen);
            terms.push({ subquery, ...this._direction(direction) });
        };

        for (const [aggregate, value] of Object.entries(aggregateOrderBy)) {
            if (value == null)
                continue;

            if (aggregate === "count") {
                aggregateTerm(() => this._knex.raw("count(*)"), value);
                continue;
            }

            if (!NUMERIC_AGGREGATES.includes(aggregate))
                throw new Error(`Cannot order by unknown aggregate "${aggregate}" of ${relationship.name}`);

            for (const [fieldName, direction] of Object.entries(value)) {
                if (direction == null)
                    continue;

                const field = target.field(fieldName);
                if (!field || field.resolve)
                    throw new Error(`Cannot order by ${aggregate} of unknown field "${fieldName}" on ${target.name}`);

                aggregateTerm(targetAlias => this._knex.raw(`${aggregate}(??)`, [`${targetAlias}.${field.column}`]), direction);
            }
        }

        return terms;
    }

    /** @private */
    _requireSchema(relationship) {
        if (!this._whereBuilder)
            throw new Error(`Cannot order through relationship "${relationship.name}" without a search schema`);
    }
}

export default OrderByBuilder;
