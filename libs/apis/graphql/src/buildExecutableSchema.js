import SearchSchemaGraphQLBuilder from "./SearchSchemaGraphQLBuilder.js";

// Convenience: build an executable GraphQL schema from a SearchSchema, enabling
// live-query subscriptions when a subscriptionManager is given and cursor-based
// <table>_stream fields when a streamingSubscriptionManager is. Requires
// @graphql-tools/schema (an optional peer) — imported lazily so the builder itself
// stays dependency-free.
//
// Any custom scalars referenced by the schema (e.g. ISO8601Timestamp / JSON) must
// be supplied by the caller via `scalars`; GraphQLISO8601TimestampType and
// GraphQLJSONType are exported for that.
//
// For finer control, use SearchSchemaGraphQLBuilder directly and call
// makeExecutableSchema yourself.
const buildExecutableSchema = async (searchSchema, {
    subscriptionManager = null,
    streamingSubscriptionManager = null,
    scalars = {},
    ...builderOptions
} = {}) => {
    const { makeExecutableSchema } = await import("@graphql-tools/schema");

    const built = new SearchSchemaGraphQLBuilder(searchSchema, {
        subscriptions: subscriptionManager != null,
        subscriptionManager,
        streamingSubscriptions: streamingSubscriptionManager != null,
        streamingSubscriptionManager,
        scalars,
        ...builderOptions
    }).build();

    return makeExecutableSchema({
        typeDefs: built.typeDefs,
        resolvers: built.resolvers
    });
};

export default buildExecutableSchema;
