// usm-api-graphql — GraphQL API layer for usm-core.
//
// Turns a SearchSchema into Hasura-style GraphQL: object types, *_bool_exp /
// *_order_by / *_aggregate inputs, read queries (list / by_pk / aggregate) and
// one live-query subscription per collection (driven by a usm-core
// SubscriptionManager). Depends only on usm-core; `graphql` is a peer.

export { default as SearchSchemaGraphQLBuilder } from "./src/SearchSchemaGraphQLBuilder.js";
export {
    GRAPHQL_SCALAR,
    isCustomScalar,
    isBuiltInScalarName,
    comparisonExpName,
    comparisonExpSDL
} from "./src/comparisonExpressions.js";

export { default as GraphQLISO8601TimestampType } from "./src/scalars/GraphQLISO8601TimestampType.js";
export { default as GraphQLJSONType } from "./src/scalars/GraphQLJSONType.js";
export { default as GraphQLStringListType } from "./src/scalars/GraphQLStringListType.js";

export { default as buildExecutableSchema } from "./src/buildExecutableSchema.js";
