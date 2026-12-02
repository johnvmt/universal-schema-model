// Invokes declared Postgres functions from a function descriptor + resolved
// params. Uses named-argument notation (`SELECT * FROM fn(p => :p, ...)`), which
// is order-independent and lets Postgres infer parameter types. Hydrates the
// result per the descriptor's `returns.kind`:
//   one    -> hydrate(rows[0]) ?? null
//   many   -> rows.map(hydrate)
//   scalar -> the single column value of the single row (or null)
// Target hydration uses the SearchSchema collection named by returns.collection.
class KnexFunctionCaller {
    constructor(searchSchema, knex) {
        this._schema = searchSchema;
        this._knex = knex;
    }

    /**
     * @param descriptor normalized function descriptor (from CollectionSchema)
     * @param params object of param name -> value (client args merged with injected)
     */
    async call(descriptor, params = {}) {
        const names = Object.keys(params);
        const placeholders = names.map(name => `${name} => ?`).join(", ");
        const bindings = names.map(name => params[name]);

        const sql = `SELECT * FROM ??(${placeholders})`;
        const result = await this._knex.raw(sql, [descriptor.function, ...bindings]);
        const rows = result?.rows ?? [];

        const { kind, collection: collectionName } = descriptor.returns;

        if(kind === "scalar") {
            const row = rows[0];
            if(row == null)
                return null;
            const values = Object.values(row);
            return values.length ? values[0] : null;
        }

        const collection = this._schema.get(collectionName);

        if(kind === "many")
            return rows.map(row => collection.hydrate(row));

        // "one"
        return rows.length ? collection.hydrate(rows[0]) : null;
    }
}

export default KnexFunctionCaller;
