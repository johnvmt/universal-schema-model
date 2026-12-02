// Minimal push-based async iterator for GraphQL subscriptions. Values pushed
// while no consumer is waiting are buffered; a consumer's next() resolves as
// soon as a value is available. graphql-js calls return() when the client
// disconnects, which runs the supplied onClose (used to leave the cohort).
class PushAsyncIterator {
    constructor(onClose = null) {
        this._queue = [];      // buffered values awaiting a consumer
        this._resolvers = [];  // pending next() resolvers awaiting a value
        this._closed = false;
        this._onClose = onClose;
    }

    push(value) {
        if(this._closed)
            return;

        if(this._resolvers.length)
            this._resolvers.shift()({ value, done: false });
        else
            this._queue.push(value);
    }

    next() {
        if(this._queue.length)
            return Promise.resolve({ value: this._queue.shift(), done: false });

        if(this._closed)
            return Promise.resolve({ value: undefined, done: true });

        return new Promise(resolve => this._resolvers.push(resolve));
    }

    return() {
        this._close();
        return Promise.resolve({ value: undefined, done: true });
    }

    throw(error) {
        this._close();
        return Promise.reject(error);
    }

    _close() {
        if(this._closed)
            return;

        this._closed = true;

        while(this._resolvers.length)
            this._resolvers.shift()({ value: undefined, done: true });

        if(this._onClose) {
            const onClose = this._onClose;
            this._onClose = null;
            onClose();
        }
    }

    [Symbol.asyncIterator]() {
        return this;
    }
}

export default PushAsyncIterator;
