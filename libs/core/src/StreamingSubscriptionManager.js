// Streaming subscriptions: cursor-based delivery of a collection's rows, and the
// counterpart to SubscriptionManager's live queries. A live query answers "what
// does this result set look like now" and re-sends the whole set whenever any of
// it changes; a stream answers "what has arrived since I last looked" and sends
// each row once, in cursor order, in batches. Hasura draws the same distinction
// and this follows its semantics: the client names a column to read in order and
// the value to start after, and each payload carries the next batch past the one
// before it.
//
// The cursor is server-side state, one per subscriber, advanced after every batch
// to the last row delivered. That is what a stream buys over a live query on a
// table that only grows — an append-only log of results, say — where a live query
// would re-read and re-send the whole window on every write.
//
// Streams over the same query share their reads once they have caught up. Two clients
// streaming the same thing start at different points in it, so each reads its own way
// to the present; from there on they want the same rows, and a group of them is read
// once per wake-up and each member handed what it has not yet seen. Without that, every
// open stream on a table is a query on every write to it, and the cost of a busy table
// is multiplied by everyone watching it. A stream over a table the change source covers
// reads when that table signals, and falls back to an interval only when it does not.
//
// The manager is API-agnostic: it produces async iterables of `{ [table]: rows }`
// payloads, the same shape SubscriptionManager pushes, for a GraphQL (or other)
// layer to consume.

const ORDER_DIRECTION = { ASC: "asc", DESC: "desc" };

import objectHash from "object-hash";

import PushAsyncIterator from "./PushAsyncIterator.js";

// Reading forward past the cursor's value, and reading forward from it — see the
// boundary discussion above _batch for why a stream needs both.
const AFTER_CURSOR = { ASC: "_gt", DESC: "_lt" };
const FROM_CURSOR = { ASC: "_gte", DESC: "_lte" };

/**
 * Wakes a stream when its table may have new rows: on a change signal where the
 * source covers the table, on an interval where it does not.
 *
 * Waiting is interruptible. An idle stream sits here indefinitely, and a client
 * that disconnects while it does must not have to wait for the next write to be
 * cleaned up — an async generator suspended on a promise runs neither its teardown
 * nor anything else until that promise settles.
 */
class ChangeWaiter {
    constructor(changeSource, table, { pollInterval, debounceInterval }) {
        this._debounceInterval = debounceInterval;
        this._signalled = false;
        this._resume = null;
        this._timer = null;
        this.closed = false;

        const signal = () => this._signal();

        this._unsubscribe = changeSource?.hasTable(table)
            ? changeSource.subscribe(table, signal)
            : null;

        this._poll = this._unsubscribe ? null : setInterval(signal, pollInterval);
    }

    /**
     * Resolves once the table may have new rows, or as soon as the waiter closes.
     * A burst of writes signals several times over; the wait ends a debounce
     * interval after the first of them, so the read that follows covers the burst
     * rather than chasing each statement in it.
     */
    async wait() {
        if(!this._signalled && !this.closed)
            await new Promise(resolve => { this._resume = resolve; });

        this._signalled = false;

        if(this.closed || this._debounceInterval <= 0)
            return;

        await new Promise(resolve => {
            const done = () => {
                clearTimeout(this._timer);
                this._timer = null;
                this._resume = null;
                resolve();
            };

            this._timer = setTimeout(done, this._debounceInterval);
            this._resume = done; // closing cuts the debounce short
        });
    }

    close() {
        if(this.closed)
            return;

        this.closed = true;
        this._unsubscribe?.();

        if(this._poll)
            clearInterval(this._poll);

        this._wake();
    }

    _signal() {
        this._signalled = true;
        this._wake();
    }

    _wake() {
        const resume = this._resume;
        this._resume = null;
        resume?.();
    }
}

class StreamingSubscriptionManager {
    constructor(searchSchema, changeSource = null, {
        defaultBatchSize = 100,
        maxBatchSize = 1000,
        maxCursorGroup = 10000,
        pollInterval = 1000,
        debounceInterval = 50,
        logger = null
    } = {}) {
        this._schema = searchSchema;
        this._changeSource = changeSource; // null => every stream polls
        this._defaultBatchSize = defaultBatchSize;
        this._maxBatchSize = maxBatchSize;
        this._maxCursorGroup = maxCursorGroup;
        this._pollInterval = pollInterval;
        this._debounceInterval = debounceInterval;
        this._logger = logger;
        this._streamCount = 0;
        this._groups = new Map(); // key -> group
    }

    /**
     * Returns an async iterable of `{ [table]: rows }` payloads carrying the
     * collection's rows in cursor order, each batch picking up where the last one
     * ended. Suitable as a GraphQL `subscribe`.
     *
     * Only rows past `initialValue` are delivered, so a client that reconnects with
     * the last value it saw resumes rather than starting over. Omit it to stream the
     * collection from the beginning.
     *
     * A resume is at-least-once where the cursor value a client holds is coarser than
     * the one the store compares against — a Postgres timestamp keeps microseconds
     * where the Date it is read back as keeps milliseconds — since the rows inside
     * that last, rounded-down value are indistinguishable to a server that has just
     * met this client. Within one connection they are tracked and sent once.
     *
     * @param collectionName
     * @param {{
     *     where?: object,
     *     cursor: {column: string, initialValue?: *, ordering?: "ASC"|"DESC"},
     *     batchSize?: number
     * }} options where filters the stream the way a search does; cursor names the
     *     column to read in order and where to start; batchSize caps how many rows
     *     one payload carries
     */
    subscribe(collectionName, { where = null, cursor = {}, batchSize = null } = {}) {
        const collection = this._schema.get(collectionName);
        const { column, initialValue = null, ordering = "ASC" } = cursor ?? {};

        if(!column)
            throw new Error(`A streaming subscription on ${collectionName} needs a cursor column`);

        const field = collection.field(column);

        // A computed field has no column for the adapter to order or compare
        // against, so it can be read but never streamed on.
        if(!field || field.resolve)
            throw new Error(`"${column}" is not a stored field of ${collectionName}, so it cannot be a cursor`);

        if(!ORDER_DIRECTION[ordering])
            throw new Error(`Unknown cursor ordering "${ordering}" (expected ASC or DESC)`);

        const subscription = { closed: false, member: null };
        const size = Math.min(Math.max(batchSize ?? this._defaultBatchSize, 1), this._maxBatchSize);

        const stream = this._stream({
            collection,
            searcher: this._schema.searcher(collection.name),
            where,
            column,
            ordering,
            initialValue,
            batchSize: size,
            groupKey: [collection.name, objectHash(where ?? {}), column, ordering, size].join(":"),
            subscription
        });

        // Leaving first releases a stream idling on its group, so a client that
        // disconnects between batches is torn down then rather than whenever the next
        // row happens to land.
        const close = () => {
            subscription.closed = true;
            subscription.member?.queue.return();
        };

        return {
            [Symbol.asyncIterator]() { return this; },
            next: () => stream.next(),
            return: (value) => {
                close();
                return stream.return(value);
            },
            throw: (error) => {
                close();
                return stream.throw(error);
            }
        };
    }

    /** How many streams are open, for metrics alongside SubscriptionManager's cohortCount */
    get streamCount() {
        return this._streamCount;
    }

    /** How many reads the open streams share between them: one per group per wake-up */
    get groupCount() {
        return this._groups.size;
    }

    /*
     * One subscriber's stream: its own reads until it has caught up, then its group's.
     *
     * Caught up means a read came back short of a batch, so there was nothing more past
     * the cursor when it ran. That alone does not make it safe to join: the group may have
     * read since, and rows it handed out then are rows this subscriber has not seen. So it
     * joins only where it holds everything the group has handed out, and reads again where
     * it does not. A read that finds nothing at all while the group is ahead means the rows
     * between have been written forward past the group — and the group will hand them out
     * again where they now are — so the subscriber takes the group's position as its own.
     */
    async *_stream({ collection, searcher, where, column, ordering, initialValue, batchSize, groupKey, subscription }) {
        // Where the subscriber has read to. `boundary` is what has already been
        // delivered at the cursor's own value; null means the client is cleanly past
        // that value and nothing at it is owed, which is how a stream starts, since a
        // client resuming from a value has seen it.
        let position = { value: initialValue ?? null, boundary: null };
        let read = false;

        this._streamCount += 1;

        try {
            while(!subscription.closed) {
                let rows;

                try {
                    rows = await this._batch({
                        searcher, collection, where, column, ordering,
                        cursorValue: position.value, boundary: position.boundary, batchSize
                    });
                }
                catch(error) {
                    // A stream that has never read anything is a bad request — an
                    // unfilterable column, say — and the client should hear about it
                    // rather than watch an empty stream. One that has been working
                    // just met a blip: the cursor has not moved, so the rows it was
                    // about to read are still owed on the next try.
                    if(!read)
                        throw error;

                    this._log("warn", `Stream over ${collection.table} could not read: ${error.message}`);
                    await new Promise(resolve => setTimeout(resolve, this._pollInterval));
                    continue;
                }

                read = true;

                if(subscription.closed)
                    return;

                if(rows.length)
                    position = this._advance(collection, column, position, rows);

                // A full batch usually has more behind it. Short of one, this is the
                // present, and the group is joined before the rows are handed over so
                // that nothing written while the client takes them goes unread.
                if(rows.length < batchSize) {
                    const group = this._group(groupKey, { collection, searcher, where, column, ordering, batchSize });

                    if(group.position && !this._covers(ordering, position, group.position) && !rows.length)
                        position = this._copyPosition(group.position);

                    if(!group.position || this._covers(ordering, position, group.position))
                        subscription.member = this._join(group, position);
                }

                if(rows.length)
                    yield { [collection.table]: rows };

                if(subscription.member)
                    break;
            }

            const member = subscription.member;

            while(member && !subscription.closed) {
                const { value, done } = await member.queue.next();

                if(done)
                    return;

                yield value;
            }
        }
        finally {
            this._streamCount -= 1;

            if(subscription.member)
                this._leave(subscription.member);
        }
    }

    _group(key, { collection, searcher, where, column, ordering, batchSize }) {
        let group = this._groups.get(key);

        if(!group) {
            group = {
                key, collection, searcher, where, column, ordering, batchSize,
                position: null,
                members: new Set(),
                waiter: new ChangeWaiter(this._changeSource, collection.table, {
                    pollInterval: this._pollInterval,
                    debounceInterval: this._debounceInterval
                }),
                running: false
            };
            this._groups.set(key, group);
        }

        return group;
    }

    _join(group, position) {
        const member = {
            group,
            position: this._copyPosition(position),
            queue: new PushAsyncIterator()
        };

        group.members.add(member);

        if(!group.position)
            group.position = this._copyPosition(position);

        if(!group.running)
            this._runGroup(group);

        return member;
    }

    _leave(member) {
        const group = member.group;

        member.queue.return();

        if(!group.members.delete(member) || group.members.size > 0)
            return;

        group.waiter.close();

        if(this._groups.get(group.key) === group)
            this._groups.delete(group.key);
    }

    /*
     * A group's reads: one per wake-up for everyone in it, reading on without waiting
     * while batches come back full. Each member is handed the rows past its own
     * position — a member that joined ahead of the group is not handed what it read for
     * itself — and moves up to the group's position once that is past its own.
     */
    async _runGroup(group) {
        const { collection, searcher, where, column, ordering, batchSize } = group;

        group.running = true;

        try {
            while(group.members.size > 0) {
                let rows;

                try {
                    rows = await this._batch({
                        searcher, collection, where, column, ordering,
                        cursorValue: group.position.value, boundary: group.position.boundary, batchSize
                    });
                }
                catch(error) {
                    // the position has not moved, so the rows are still owed on the next wake-up
                    this._log("warn", `Stream over ${collection.table} could not read: ${error.message}`);
                    rows = [];
                }

                if(group.members.size === 0)
                    return;

                if(!rows.length) {
                    await group.waiter.wait();
                    continue;
                }

                group.position = this._advance(collection, column, group.position, rows);

                for(const member of group.members) {
                    const owed = rows.filter(row => this._isPast(collection, column, ordering, row, member.position));

                    if(this._covers(ordering, group.position, member.position))
                        member.position = this._copyPosition(group.position);

                    if(owed.length)
                        member.queue.push({ [collection.table]: owed });
                }
            }
        }
        finally {
            group.running = false;
        }
    }

    // A position moved past the rows just read, which are in cursor order.
    _advance(collection, column, position, rows) {
        const value = rows[rows.length - 1][column];

        return {
            value,
            boundary: this._advanceBoundary({
                collection, rows, column, value,
                delivered: this._sameValue(value, position.value) ? position.boundary : null
            })
        };
    }

    _copyPosition({ value, boundary }) {
        return { value, boundary: boundary ? new Set(boundary) : null };
    }

    // Whether a row is one a subscriber at `position` has not yet been handed.
    _isPast(collection, column, ordering, row, position) {
        if(position.value == null)
            return true;

        const order = this._compare(ordering, row[column], position.value);

        if(order !== 0)
            return order > 0;

        return position.boundary != null && !position.boundary.has(this._rowKey(collection, row));
    }

    // Whether everything handed out up to `other` has been handed out up to `position`.
    _covers(ordering, position, other) {
        if(other.value == null)
            return true;

        if(position.value == null)
            return false;

        const order = this._compare(ordering, position.value, other.value);

        if(order !== 0)
            return order > 0;

        // no boundary is cleanly past the value: everything at it has been handed out
        if(position.boundary == null)
            return true;

        if(other.boundary == null)
            return false;

        for(const key of other.boundary)
            if(!position.boundary.has(key))
                return false;

        return true;
    }

    // Two cursor values in the order the stream reads them: above zero where `value` comes later.
    _compare(ordering, value, otherValue) {
        const ordinal = StreamingSubscriptionManager._ordinal(value);
        const otherOrdinal = StreamingSubscriptionManager._ordinal(otherValue);

        let order;

        if(typeof ordinal === "number" && typeof otherOrdinal === "number")
            order = ordinal - otherOrdinal;
        else
            order = String(ordinal) < String(otherOrdinal) ? -1 : String(ordinal) > String(otherOrdinal) ? 1 : 0;

        return ordering === "DESC" ? -order : order;
    }

    /**
     * The next batch of rows in cursor order.
     *
     * The obvious read — everything past the cursor's value — is not quite enough,
     * for two reasons that both come down to a cursor value not identifying a row.
     *
     * Rows can share one: a statement commonly stamps every row it touches with the
     * same timestamp. Reading strictly past the last value delivered would drop the
     * rest of that group, so the read starts *at* the cursor value and skips only the
     * rows already delivered at it, by primary key. (Hasura reaches for FETCH FIRST n
     * WITH TIES here, which keeps such a group whole in one batch but still leaves
     * behind rows written at that value afterwards.)
     *
     * And a cursor value can lose precision on the way back: Postgres keeps
     * microseconds where a JavaScript Date keeps milliseconds, so a value read off a
     * row is rounded down, and reading strictly past it returns that very row again —
     * forever. Skipping what has been delivered is what makes that harmless.
     *
     * The skip is deliberately narrow: a row is skipped only where it still carries
     * the cursor's own value. One that has since been written forward — a row updated
     * after it was delivered — reads as new again at its new value, which is what a
     * stream over a table of mutable rows is for.
     *
     * The read over-fetches by however many rows it is skipping, so a batch still
     * fills. Rows at the cursor's value come first, so that is enough.
     */
    async _batch({ searcher, collection, where, column, ordering, cursorValue, boundary, batchSize }) {
        const operator = boundary ? FROM_CURSOR[ordering] : AFTER_CURSOR[ordering];

        const rows = await searcher.search({
            where: this._where(where, cursorValue == null ? null : { [column]: { [operator]: cursorValue } }),
            order_by: this._orderBy(collection, column, ordering),
            limit: batchSize + (boundary?.size ?? 0)
        });

        if(!boundary)
            return rows;

        return rows
            .filter(row => !(this._sameValue(row[column], cursorValue) && boundary.has(this._rowKey(collection, row))))
            .slice(0, batchSize);
    }

    /**
     * The rows delivered at the cursor's new value, which the next read skips.
     *
     * Every read at one value carries this set, so a value shared by an implausible
     * number of rows is dropped rather than grown without limit: a cursor that coarse
     * cannot be read exactly once anyway, and the alternative is a read that keeps
     * getting heavier. Where that happens the stream moves strictly past the value and
     * says so.
     */
    _advanceBoundary({ collection, rows, column, value, delivered }) {
        const boundary = delivered ?? new Set();

        for(const row of rows)
            if(this._sameValue(row[column], value))
                boundary.add(this._rowKey(collection, row));

        if(boundary.size <= this._maxCursorGroup)
            return boundary;

        this._log("warn",
            `Stream over ${collection.table} has more than ${this._maxCursorGroup} rows at one ${column} value; ` +
            "moving past it, which skips any of them not yet read");

        return null;
    }

    _where(where, cursorPredicate) {
        if(!cursorPredicate)
            return where ?? undefined;

        return where ? { _and: [where, cursorPredicate] } : cursorPredicate;
    }

    // The cursor column decides the order; the primary key settles rows that share a
    // value, so every read of that group returns it in the same order and a batch
    // resumes where the last one ended rather than somewhere in the middle of it.
    _orderBy(collection, column, ordering) {
        const direction = ORDER_DIRECTION[ordering];

        return [
            { [column]: direction },
            ...collection.primaryKey
                .filter(pkColumn => pkColumn !== column)
                .map(pkColumn => ({ [pkColumn]: direction }))
        ];
    }

    _rowKey(collection, row) {
        return collection.primaryKey.map(column => String(row[column])).join("\u0000");
    }

    _sameValue(value, otherValue) {
        return StreamingSubscriptionManager._comparable(value) === StreamingSubscriptionManager._comparable(otherValue);
    }

    _log(level, message) {
        this._logger?.[level]?.(message);
    }

    // A cursor value as something to put in order: a time as its instant, whether it
    // arrived as a Date off a row or as a string from a client resuming a stream.
    static _ordinal(value) {
        if(value instanceof Date)
            return value.getTime();

        if(typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value)) {
            const time = Date.parse(value);

            if(!Number.isNaN(time))
                return time;
        }

        return value;
    }

    // Dates are normalized so equal instants compare equal, whether they arrived as a
    // Date off a row or as a string from a client resuming a stream.
    static _comparable(value) {
        if(value instanceof Date)
            return value.toISOString();

        return value;
    }
}

export default StreamingSubscriptionManager;
