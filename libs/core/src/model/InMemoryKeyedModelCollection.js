import KeyedModelCollection from "./KeyedModelCollection.js";

// A keyed collection backed by an in-memory Map (keyed by the primary-key hash).
// No adapter required — useful for reference/enum-style data and tests. getByKey
// (and its batching/cache) comes from KeyedModelCollection; this supplies the
// in-memory loader plus simple writes. search()/aggregate() still delegate to a
// searcher via the model's search schema (as any ModelCollection does); seed data
// through the `records` option or set().
class InMemoryKeyedModelCollection extends KeyedModelCollection {
    constructor(model, name, options = {}) {
        super(model, name, options);

        this._store = new Map();
        for(const record of options.records ?? [])
            this._store.set(this.keyValuesHash(this.keyValues(record)), record);
    }

    async batchLoadByKeyValues(keysValues) {
        return keysValues.map(keyValues => this._store.get(this.keyValuesHash(keyValues)) ?? null);
    }

    // Insert-or-replace a raw record; returns the hydrated record.
    set(record) {
        this._store.set(this.keyValuesHash(this.keyValues(record)), record);
        this.invalidate();
        return this.hydrate(record);
    }

    deleteByKey(keyValues) {
        this._store.delete(this.keyValuesHash(this.keyValues(keyValues)));
        this.invalidate();
        return true;
    }

    // All raw records currently held.
    get records() {
        return [...this._store.values()];
    }
}

export default InMemoryKeyedModelCollection;
