// The searcher contract an adapter implements: given a collection, run
// Hasura-style search / aggregate and return hydrated records. Adapters (e.g.
// usm-adapter-postgres' KnexCollectionSearcher) extend this.
class Searcher {
    get collection() {
        throw new Error("Searcher.collection not implemented");
    }

    /**
     * @param args { where, order_by, limit, offset, distinct_on } where distinct_on is a list
     *        of field names to keep one row per distinct combination of
     * @returns {Promise<Array>} hydrated records
     */
    async search(args) {
        throw new Error("Searcher.search not implemented");
    }

    /**
     * @param args { where, fields, distinct_on } where fields = { max: [...], min: [...], avg: [...], sum: [...] }
     * @returns {Promise<{count: number, max: {}, min: {}, avg: {}, sum: {}}>}
     */
    async aggregate(args) {
        throw new Error("Searcher.aggregate not implemented");
    }

    /**
     * The record with the given primary-key values, or null. Adapters with a cheaper
     * way to read one record by key - a cached key loader, say - override this.
     * @param pkValues primary-key values ({ field: value, ... })
     * @param options { select } field names the caller needs
     * @returns {Promise<Object|null>} hydrated record
     */
    async searchByPk(pkValues, { select = null } = {}) {
        const where = { _and: this.collection.primaryKey.map(field => ({ [field]: { _eq: pkValues[field] } })) };
        const [record] = await this.search({ where, limit: 1, select });
        return record ?? null;
    }

    // ---- writes -------------------------------------------------------------
    // Optional write contract; adapters that support mutations override these.
    // Single-row helpers (insertOne / updateByPk / deleteByPk) return one hydrated
    // record (or null); the plural forms return { affected_rows, returning }.

    /**
     * @param object attributes for the new row
     * @returns {Promise<Object>} the inserted, hydrated record
     */
    async insertOne(object) {
        throw new Error("Searcher.insertOne not implemented");
    }

    /**
     * @param objects array of attribute objects
     * @returns {Promise<{affected_rows: number, returning: Array}>}
     */
    async insert(objects) {
        throw new Error("Searcher.insert not implemented");
    }

    /**
     * @param pkValues primary-key values ({ column: value, ... })
     * @param set attributes to update
     * @returns {Promise<Object|null>} the updated, hydrated record (or null if absent)
     */
    async updateByPk(pkValues, set) {
        throw new Error("Searcher.updateByPk not implemented");
    }

    /**
     * @param where Hasura-style bool_exp selecting rows to update
     * @param set attributes to update
     * @returns {Promise<{affected_rows: number, returning: Array}>}
     */
    async update(where, set) {
        throw new Error("Searcher.update not implemented");
    }

    /**
     * @param pkValues primary-key values ({ column: value, ... })
     * @returns {Promise<Object|null>} the deleted, hydrated record (or null if absent)
     */
    async deleteByPk(pkValues) {
        throw new Error("Searcher.deleteByPk not implemented");
    }

    /**
     * @param where Hasura-style bool_exp selecting rows to delete
     * @returns {Promise<{affected_rows: number, returning: Array}>}
     */
    async delete(where) {
        throw new Error("Searcher.delete not implemented");
    }
}

export default Searcher;
