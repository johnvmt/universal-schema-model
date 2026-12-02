import { SearchSchema } from "usm-core";

import KnexCollectionSearcher from "./KnexCollectionSearcher.js";
import KnexRelationshipResolver from "./KnexRelationshipResolver.js";
import KnexFunctionCaller from "./KnexFunctionCaller.js";
import KnexComputedFieldResolver from "./KnexComputedFieldResolver.js";

// Build a knex-backed SearchSchema from a model whose collections declare a
// `static definition`. Reflection (of descriptors) is generic and lives in
// usm-core; this supplies the knex-backed factories (searcher, relationship
// resolver, function caller, computed field resolver), wiring the whole thing to
// model.knex.
//
// Searcher writes invalidate the matching live collection's caches immediately
// (so a follow-up read after a mutation doesn't race a DB change notification).
//
// A RelationshipCache, when given, is shared by every relationship and computed
// field resolver, so a change notification clears a read wherever it was made.
//
// With `byKeyReads`, a searcher's searchByPk() (the API layer's by_pk) reads
// through the model collection's own key loader, where it has one, so by-key
// reads batch and cache with the to-one relationships that already use it.
//
// Typical use, inside a model constructor:
//   this._searchSchema = knexSearchSchema(this, { relationshipCache });
const knexSearchSchema = (model, { relationshipCache = null, byKeyReads = false } = {}) =>
    new SearchSchema(SearchSchema.reflect(model), {
        createSearcher: (searchSchema, collectionSchema) => {
            const collection = model.collections?.[collectionSchema.name];

            return new KnexCollectionSearcher(searchSchema, collectionSchema, model.knex, {
                onChange: () => {
                    if(collection && typeof collection.invalidate === "function")
                        collection.invalidate();
                },
                loadByKey: byKeyReads && typeof collection?.getByKey === "function"
                    ? keyValues => collection.getByKey(keyValues)
                    : null
            });
        },
        createRelationshipResolver: (searchSchema, collectionSchema) =>
            // the model is handed over so a to-one down a primary key can reuse that
            // collection's cached key loader rather than reading the row again
            new KnexRelationshipResolver(searchSchema, collectionSchema, model.knex, { model, relationshipCache }),
        createFunctionCaller: (searchSchema) =>
            new KnexFunctionCaller(searchSchema, model.knex),
        createComputedFieldResolver: (searchSchema, collectionSchema) =>
            new KnexComputedFieldResolver(searchSchema, collectionSchema, model.knex, { model, relationshipCache })
    });

export default knexSearchSchema;
