import CollectionSchema from "../CollectionSchema.js";
import buildModelType from "./buildModelType.js";

// Base model-bound collection. Storage-agnostic: it knows its model, its logical
// name and options, hydrates raw records into the collection's (generated) type,
// and runs Hasura-style search()/aggregate() by resolving its searcher from the
// model's search schema *by name*. It knows nothing about tables, columns or SQL
// — that is strictly the adapter's concern (see usm-adapter-postgres'
// KnexModelCollection). A collection's shape is declared once as a plain
// `static definition` object (fields / relationships / functions / primaryKey,
// plus adapter-only keys like `table`); the search schema reflects it.
class ModelCollection {
    constructor(model, name, options = {}) {
        if(!model)
            throw new Error("Missing model");
        if(!name)
            throw new Error("Missing collection name");

        this._model = model;
        this._name = name;
        this._options = options;
    }

    get model() {
        return this._model;
    }

    // Logical collection name (its key in the model's collections map / search schema).
    get name() {
        return this._name;
    }

    get options() {
        return Object.freeze({ ...this._options });
    }

    // The collection's declarative definition object (fields, relationships,
    // functions, primaryKey, and adapter-only keys). Lives as a static on the class.
    get definition() {
        return this.constructor.definition ?? {};
    }

    // Searcher for this collection, resolved from the model's search schema by name.
    get searcher() {
        return this.model.searchSchema.searcher(this.name);
    }

    // The collection's generated ModelType, built from its own definition. Used to
    // hydrate records for collections that aren't in the search schema (e.g.
    // internal collections declared `searchable: false`); searchable collections
    // reuse the search schema's generated type so a single class is shared.
    get generatedType() {
        if(!this._generatedType) {
            const collectionSchema = new CollectionSchema({ name: this.name, definition: this.definition });
            this._generatedType = buildModelType(collectionSchema);
        }
        return this._generatedType;
    }

    /**
     * Hydrate a raw record into this collection's (generated) type. Prefers the
     * search schema's generated type when this collection is registered there (so
     * query results and getByKey() results are the same class); otherwise builds
     * from this collection's own definition.
     */
    hydrate(record) {
        if(record == null)
            return null;
        const searchSchema = this.model.searchSchema;
        if(searchSchema && searchSchema.has(this.name))
            return searchSchema.get(this.name).hydrate(record);
        return new this.generatedType(record, this.model);
    }

    /**
     * Hasura-style search returning hydrated records.
     * @param args { where, order_by, limit, offset }
     */
    search(args) {
        return this.searcher.search(args);
    }

    /**
     * Hasura-style aggregate over the (filtered) collection.
     * @param args { where, fields }
     */
    aggregate(args) {
        return this.searcher.aggregate(args);
    }

    log(severity, ...messageParts) {
        if(typeof this.model.log === "function")
            this.model.log(severity, ...messageParts);
    }
}

export default ModelCollection;
