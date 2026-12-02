import ModelType from "./ModelType.js";

// Generates a ModelType subclass from a (normalized) CollectionSchema, so app
// code never hand-writes a *Type class. Every field becomes a getter and every
// relationship an accessor method:
//   - field getter -> the raw record value (by column, defaulting to the field
//     name); a field `resolve(record)` overrides it (computed fields).
//   - relationship accessor(args) -> delegates traversal to the adapter via
//     `model.searchSchema.relate(collectionName, relationshipName, record, args)`
//     (returns one record for type "one", an array for type "many"); a
//     relationship `resolve(record, args)` short-circuits the adapter entirely
//     (e.g. to use a cached membership loader).
//   - computed accessor(args) -> delegates to the adapter via
//     `model.searchSchema.compute(collectionName, computedName, record, args)`,
//     or to the computed field's own `resolve(record, args)`.
// The generated instances hold the raw record as `properties`; hydrate() wraps a
// row as `new GeneratedType(row, model)`.
const buildModelType = (collectionSchema) => {
    class GeneratedModelType extends ModelType {
        constructor(properties, model) {
            super(model);
            this._properties = properties;
        }

        // Raw underlying record (column-keyed). Used by adapters (e.g. to read a
        // relationship's base column value) and by field getters.
        get properties() {
            return this._properties;
        }
    }

    const prototype = GeneratedModelType.prototype;

    for(const field of Object.values(collectionSchema.fields)) {
        const { name, column, resolve } = field;
        const source = column ?? name;
        Object.defineProperty(prototype, name, {
            get() {
                return resolve ? resolve(this) : this._properties[source];
            },
            enumerable: false,
            configurable: true
        });
    }

    const collectionName = collectionSchema.name;
    for(const relationship of Object.values(collectionSchema.relationships)) {
        const { name, resolve } = relationship;
        if(resolve) {
            prototype[name] = function(args = {}) {
                return resolve(this, args);
            };
        }
        else {
            prototype[name] = function(args = {}) {
                return this.model.searchSchema.relate(collectionName, name, this, args);
            };
        }
    }

    // computed fields take arguments, so they read as accessors like relationships do
    for(const computed of Object.values(collectionSchema.computed ?? {})) {
        const { name, resolve } = computed;
        prototype[name] = resolve
            ? function(args = {}) { return resolve(this, args); }
            : function(args = {}) { return this.model.searchSchema.compute(collectionName, name, this, args); };
    }

    return GeneratedModelType;
};

export default buildModelType;
