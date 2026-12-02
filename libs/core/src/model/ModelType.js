// Base class for a hydrated record ("type"). A collection hydrates DB rows into
// instances of a ModelType subclass, which expose fields as getters and
// relationships as methods.
class ModelType {
    constructor(model) {
        if(!model)
            throw new Error("Missing model");

        this._model = model;
    }

    get model() {
        return this._model;
    }

    log(severity, ...messageParts) {
        this.model.log(severity, ...messageParts);
    }
}

export default ModelType;
