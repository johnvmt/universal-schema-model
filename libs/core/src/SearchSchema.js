import CollectionSchema from "./CollectionSchema.js";
import buildModelType from "./model/buildModelType.js";

// Registry of CollectionSchemas. Resolves relationship targets by name and vends
// (cached) searchers, relationship resolvers and a function caller. Storage-
// agnostic: it holds descriptors plus adapter-supplied factories (see
// usm-adapter-postgres) and knows nothing about knex/SQL. Build the descriptor set
// from any model with reflect().
class SearchSchema {
    /**
     * @param collectionSchemas map of name -> CollectionSchema
     * @param factories adapter-supplied factories:
     *   createSearcher(searchSchema, collectionSchema) => Searcher
     *   createRelationshipResolver(searchSchema, collectionSchema) => RelationshipResolver
     *   createFunctionCaller(searchSchema) => FunctionCaller
     *   createComputedFieldResolver(searchSchema, collectionSchema) => ComputedFieldResolver
     */
    constructor(collectionSchemas = {}, {
        createSearcher = null,
        createRelationshipResolver = null,
        createFunctionCaller = null,
        createComputedFieldResolver = null
    } = {}) {
        this._collections = collectionSchemas;
        this._createSearcher = createSearcher;
        this._createRelationshipResolver = createRelationshipResolver;
        this._createFunctionCaller = createFunctionCaller;
        this._createComputedFieldResolver = createComputedFieldResolver;
        this._searchers = {};
        this._relationshipResolvers = {};
        this._computedFieldResolvers = {};
        this._functionCaller = null;

        // Schema-level function registry: name -> normalized descriptor. Errors on
        // duplicate function names across collections (they share the root type).
        this._functions = {};
        for(const collection of Object.values(collectionSchemas)) {
            for(const fn of Object.values(collection.functions ?? {})) {
                if(this._functions[fn.name])
                    throw new Error(`Duplicate function "${fn.name}" (declared on ${this._functions[fn.name].collection} and ${fn.collection})`);
                this._functions[fn.name] = fn;
            }
        }
    }

    get collections() {
        return this._collections;
    }

    // Schema-level registry of all declared functions (name -> descriptor).
    get functions() {
        return this._functions;
    }

    has(name) {
        return name in this._collections;
    }

    get(name) {
        const collection = this._collections[name];
        if(!collection)
            throw new Error(`Unknown collection "${name}" in search schema`);
        return collection;
    }

    /**
     * Get a (cached) searcher for a collection by its name.
     */
    searcher(name) {
        if(!this._createSearcher)
            throw new Error("SearchSchema has no searcher factory; construct it with { createSearcher }");
        if(!this._searchers[name])
            this._searchers[name] = this._createSearcher(this, this.get(name));
        return this._searchers[name];
    }

    /**
     * Resolve a relationship for a hydrated record, delegating traversal to the
     * adapter. Returns a single record (relationship type "one") or an array
     * (type "many"). Called by generated ModelType accessors.
     */
    relate(collectionName, relationshipName, record, args = {}) {
        if(!this._createRelationshipResolver)
            throw new Error("SearchSchema has no relationship resolver factory; construct it with { createRelationshipResolver }");
        if(!this._relationshipResolvers[collectionName])
            this._relationshipResolvers[collectionName] = this._createRelationshipResolver(this, this.get(collectionName));
        return this._relationshipResolvers[collectionName].resolve(relationshipName, record, args);
    }

    /**
     * Aggregate over a to-many relationship for a hydrated record: the related rows'
     * count and numeric max/min/avg/sum, as a searcher's aggregate() answers them.
     * @param args { where, limit, offset, distinct_on, count, fields }
     */
    relateAggregate(collectionName, relationshipName, record, args = {}) {
        if(!this._createRelationshipResolver)
            throw new Error("SearchSchema has no relationship resolver factory; construct it with { createRelationshipResolver }");
        if(!this._relationshipResolvers[collectionName])
            this._relationshipResolvers[collectionName] = this._createRelationshipResolver(this, this.get(collectionName));
        return this._relationshipResolvers[collectionName].aggregate(relationshipName, record, args);
    }

    /**
     * Read a computed field of a hydrated record, delegating to the adapter. Returns a
     * scalar, or the rows of the collection the field returns. Called by generated
     * ModelType accessors.
     * @param args { args, where, order_by, limit, offset, select }
     */
    compute(collectionName, computedName, record, args = {}) {
        if(!this._createComputedFieldResolver)
            throw new Error("SearchSchema has no computed field resolver factory; construct it with { createComputedFieldResolver }");
        if(!this._computedFieldResolvers[collectionName])
            this._computedFieldResolvers[collectionName] = this._createComputedFieldResolver(this, this.get(collectionName));
        return this._computedFieldResolvers[collectionName].resolve(computedName, record, args);
    }

    /**
     * Get the (cached) function caller that invokes declared DB functions.
     */
    functionCaller() {
        if(!this._createFunctionCaller)
            throw new Error("SearchSchema has no function caller factory; construct it with { createFunctionCaller }");
        if(!this._functionCaller)
            this._functionCaller = this._createFunctionCaller(this);
        return this._functionCaller;
    }

    /**
     * Reflect the CollectionSchemas from a model whose collections declare a
     * `static definition` object. Each collection's ModelType is generated from its
     * definition (buildModelType) and installed as `hydrate`. Storage-agnostic —
     * pair the result with an adapter's factories to construct a usable SearchSchema.
     * @param model an object with a `collections` map of collection instances
     * @returns {Object<string, CollectionSchema>}
     */
    static reflect(model) {
        const collectionSchemas = {};

        for(const [name, collection] of Object.entries(model.collections)) {
            const definition = collection.constructor.definition;
            if(!definition || !definition.fields)
                continue; // nothing to reflect
            if(definition.searchable === false)
                continue; // internal collection: hydratable + keyed, but not exposed

            const collectionSchema = new CollectionSchema({ name, definition });
            const GeneratedType = buildModelType(collectionSchema);
            collectionSchema.hydrate = (record) =>
                record == null ? null : new GeneratedType(record, model);

            collectionSchemas[name] = collectionSchema;
        }

        return collectionSchemas;
    }
}

export default SearchSchema;
