import { TTLItemLRUCacheDataLoader } from "lrucache-dataloader";
import hash from "object-hash";

import ModelCollection from "./ModelCollection.js";

// A model collection addressable by primary key, with a TTL+LRU cache over a
// batched key loader. The actual load is delegated to batchLoadByKeyValues(),
// which a subclass/adapter implements against its store (e.g. a knex whereIn
// query, or an in-memory Map). Keys are the collection's *logical* primaryKey
// field name(s) (from its definition); values normalize (scalar | array | object)
// into field order. Storage-neutral — no columns, no SQL.
class KeyedModelCollection extends ModelCollection {
    constructor(model, name, options = {}) {
        super(model, name, {
            lruCacheMax: 100,
            lruCacheTTL: 5000,
            ...options
        });

        this._cacheDataLoader = new TTLItemLRUCacheDataLoader(
            keyArrays => this.batchLoadByKeyValues(keyArrays),
            {
                cacheKeyFn: (keyValues) => this.keyValuesHash(keyValues),
                ...this._options
            }
        );
    }

    // Logical primary-key field name(s), from the definition (default "id"; null for
    // a collection with none, as CollectionSchema reads it).
    get primaryKey() {
        const primaryKey = this.definition.primaryKey;
        return KeyedModelCollection.keyFields(primaryKey === undefined ? "id" : (primaryKey ?? []));
    }

    /**
     * Load raw records for the given arrays of key values, in the requested order.
     * Adapter/subclass-implemented.
     * @param keysValues array of key-value arrays
     * @returns {Promise<Array>}
     */
    async batchLoadByKeyValues(keysValues) {
        throw new Error("KeyedModelCollection.batchLoadByKeyValues not implemented");
    }

    clearByKey(keyValues) {
        this._cacheDataLoader.clear(this.keyValues(keyValues));
    }

    /**
     * Drop the entire read cache. Called when this collection's data changes (a
     * local mutation or a change notification). Subclasses with additional caches
     * should override and clear those too, calling super.invalidate().
     */
    invalidate() {
        this._cacheDataLoader.clearAll();
    }

    /**
     * Fetch a single record by key, hydrated into this collection's type.
     */
    async getByKey(keyValues) {
        const record = await this._cacheDataLoader.load(this.keyValues(keyValues));
        return record == null ? null : this.hydrate(record);
    }

    keyValuesHash(keyValues) {
        return KeyedModelCollection.keyValuesHash(this.primaryKey, keyValues);
    }

    keyValues(unknownValues) {
        return KeyedModelCollection.keyValues(this.primaryKey, unknownValues);
    }

    /**
     * Normalize to an array of key field names.
     */
    static keyFields(keyFieldOrFields) {
        return Array.isArray(keyFieldOrFields) ? keyFieldOrFields : [keyFieldOrFields];
    }

    /**
     * Cache key for a set of key values: the value itself for single-field keys,
     * a hash for composite keys.
     */
    static keyValuesHash(keyFieldOrFields, keyValues) {
        const keyFields = KeyedModelCollection.keyFields(keyFieldOrFields);
        return keyFields.length === 1 ? keyValues[0] : hash(keyValues);
    }

    /**
     * Normalize an unknown key input (scalar, array, or object keyed by field
     * name) to an array of values in key-field order.
     */
    static keyValues(keyFieldOrFields, unknownValues) {
        const keyFields = KeyedModelCollection.keyFields(keyFieldOrFields);

        const keyFromArray = (keyValues) => {
            if(keyValues.length !== keyFields.length)
                throw new Error("Number of keys does not match number of key fields");
            return keyValues;
        };

        if(Array.isArray(unknownValues))
            return keyFromArray(unknownValues);
        else if(unknownValues !== null && typeof unknownValues === "object") {
            const keyArray = keyFields.map(keyField => {
                if(!(keyField in unknownValues))
                    throw new Error(`Missing ${keyField} in key object`);
                return unknownValues[keyField];
            });
            return keyFromArray(keyArray);
        }
        else
            return keyFromArray([unknownValues]);
    }
}

export default KeyedModelCollection;
