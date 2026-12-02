// usm-core — Universal Schema Model core.
//
// Storage- and transport-agnostic building blocks:
//  - the scalar/operator vocabulary (types)
//  - CollectionSchema descriptors and the SearchSchema registry
//  - collection bases ModelCollection / KeyedModelCollection / InMemoryKeyedModelCollection,
//    ModelType and its generator buildModelType
//  - the Searcher contract
//  - the subscription engines: live queries (SubscriptionManager) and cursor-based
//    streams (StreamingSubscriptionManager), both over a ChangeSource
//
// Adapters (e.g. usm-adapter-postgres) provide concrete searchers, collections
// and change sources; API layers (e.g. usm-api-graphql) turn a SearchSchema into
// a queryable/subscribable interface.

export { SCALAR_TYPES, OPERATORS, OPERATORS_BY_TYPE, coerce } from "./src/types.js";

export { default as CollectionSchema } from "./src/CollectionSchema.js";
export { default as SearchSchema } from "./src/SearchSchema.js";
export { default as Searcher } from "./src/Searcher.js";

export { default as ChangeSource } from "./src/ChangeSource.js";
export { default as SubscriptionManager } from "./src/SubscriptionManager.js";
export { default as StreamingSubscriptionManager } from "./src/StreamingSubscriptionManager.js";
export { default as PushAsyncIterator } from "./src/PushAsyncIterator.js";

export { default as ModelType } from "./src/model/ModelType.js";
export { default as buildModelType } from "./src/model/buildModelType.js";
export { default as ModelCollection } from "./src/model/ModelCollection.js";
export { default as KeyedModelCollection } from "./src/model/KeyedModelCollection.js";
export { default as InMemoryKeyedModelCollection } from "./src/model/InMemoryKeyedModelCollection.js";
