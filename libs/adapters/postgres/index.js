// usm-adapter-postgres — Postgres/knex adapter for usm-core.
//
// Provides the concrete searcher (the Hasura where/order_by -> SQL compiler),
// knex-backed collections, a helper to build a knex-wired SearchSchema, a
// Postgres LISTEN/NOTIFY change source for subscriptions, and connection +
// trigger utilities.

export { default as KnexCollectionSearcher } from "./src/KnexCollectionSearcher.js";
export { default as KnexRelationshipResolver } from "./src/KnexRelationshipResolver.js";
export { default as KnexFunctionCaller } from "./src/KnexFunctionCaller.js";
export { default as KnexComputedFieldResolver } from "./src/KnexComputedFieldResolver.js";
export { default as WhereBuilder } from "./src/WhereBuilder.js";
export { default as OrderByBuilder } from "./src/OrderByBuilder.js";
export { default as KnexModelCollection } from "./src/KnexModelCollection.js";
export { default as knexSearchSchema } from "./src/knexSearchSchema.js";
export { default as RelationshipCache } from "./src/RelationshipCache.js";

export { default as NotifyChangeSource } from "./src/NotifyChangeSource.js";
export { default as PostgresDatabaseListener } from "./src/db/PostgresDatabaseListener.js";
export { default as connectKnexClient } from "./src/db/connectKnexClient.js";
export { default as connectPostgresClient } from "./src/db/connectPostgresClient.js";

export { installChangeTriggers, changeTriggerFunctionSQL } from "./src/triggers/installChangeTriggers.js";
export {
    installKeyChangeTriggers,
    keyChangeTriggerFunctionSQL,
    keyChangeTriggerName,
    keyChangeTriggerTables
} from "./src/triggers/installKeyChangeTriggers.js";
