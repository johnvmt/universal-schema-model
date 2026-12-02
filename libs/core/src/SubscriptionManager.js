import objectHash from "object-hash";
import PushAsyncIterator from "./PushAsyncIterator.js";

// How a where names a count over a relationship rather than the relationship itself
const AGGREGATE_SUFFIX = "_aggregate";

// Multiplexes subscriptions into cohorts (Hasura's core scaling trick): clients
// running the same subscription (same collection + same query args + same related
// tables) share a single cohort, so one refetch serves all of them. A cohort
// pushes a new payload when its (hashed) result set changes, or whenever a table
// it reads through a relationship changes — a cohort only ever fetches its own
// rows, so nested data moving is invisible to the hash.
//
// Each cohort is driven by one of two mechanisms, decided per collection:
//   - NOTIFY: if the change source covers the collection's table, the cohort
//     refetches (debounced) whenever that table — or a related table — signals
//     a change. Near-real-time, no fixed interval.
//   - polling: otherwise, the cohort refetches on a fixed interval derived from
//     the client's poll_interval arg (or a configured default), clamped to a
//     minimum.
//
// The manager is API-agnostic: it produces async iterators of `{ [table]: rows }`
// payloads that a GraphQL (or other) layer consumes.
//
// Every member of a cohort is handed the same payload object, and a newcomer is
// handed the last one rather than a copy of it. An API layer can then resolve
// whatever hangs off the rows once per payload and share it between members (see
// usm-api-graphql's sharedResolution): the payload is the unit of freshness, since
// anything that would change the nested data pushes a new one.
class SubscriptionManager {
    constructor(searchSchema, changeSource = null, {
        defaultPollInterval = 2000,
        minPollInterval = 250,
        minRefreshInterval = 1000,
        debounceInterval = 50,
        notifyBackstopInterval = 0,
        logger = null
    } = {}) {
        this._schema = searchSchema;
        this._changeSource = changeSource; // null => everything polls
        this._defaultPollInterval = defaultPollInterval;
        this._minPollInterval = minPollInterval;
        this._minRefreshInterval = minRefreshInterval;
        this._debounceInterval = debounceInterval;
        this._notifyBackstopInterval = notifyBackstopInterval;
        this._logger = logger;
        this._cohorts = new Map(); // key -> cohort

        /*
         * What the subscriptions have cost, since nothing else can say.
         *
         * A cohort refetching is a query and a result set hydrated; a cohort pushing is that
         * result set resolved and serialized for everyone reading it. Both are counted, because
         * the difference between them is how much of the work was wasted on an answer nobody
         * needed, and neither is visible from outside a process that is simply busy.
         */
        this._counts = { refetches: 0, pushes: 0, rows: 0, failures: 0 };
    }

    /**
     * What the manager is doing, for whoever logs it. Counts run from startup, so a reader
     * wanting a rate takes the difference between two readings.
     */
    get stats() {
        let members = 0;

        for(const cohort of this._cohorts.values())
            members += cohort.members.size;

        return { cohorts: this._cohorts.size, members, ...this._counts };
    }

    /**
     * Returns an async iterator of subscription payloads for the given
     * collection and args (as passed to a searcher's search(), plus an optional
     * poll_interval). Suitable as a GraphQL `subscribe`.
     *
     * `relatedTables` names the tables the caller reads *through* this
     * collection — for a GraphQL subscription, the tables behind the nested
     * relationship fields it selects. They are watched for changes alongside the
     * collection's own table, and because a change in one of them cannot be seen
     * in the collection's own rows, it always pushes a payload rather than
     * waiting for those rows to differ. Omit them (the default) and only changes
     * to the collection's own rows are delivered.
     */
    subscribe(collectionName, args, { relatedTables = null } = {}) {
        const { poll_interval, refresh_interval, ...queryArgs } = args ?? {};

        const collection = this._schema.get(collectionName);

        // A refresh interval asks for the answer on a clock rather than on every change,
        // whatever the change source covers: a document too heavy to re-read per write,
        // wanted every so often by everyone showing it. The cohort reads it once per
        // tick for all of them, where the same query sent by each would be read by each.
        const refreshes = refresh_interval != null;
        const usesNotify = !refreshes && this._changeSource != null && this._changeSource.hasTable(collection.table);

        const interval = refreshes
            ? Math.max(this._minRefreshInterval, refresh_interval)
            : Math.max(this._minPollInterval, poll_interval ?? this._defaultPollInterval);

        const related = this._relatedTables(collection, relatedTables);

        // Cohort identity: same collection + same query + same related tables
        // share a refetch. The related tables participate because they decide
        // both what wakes the cohort and what counts as a change. For polling,
        // the interval also participates (different freshness => different
        // cohort); for NOTIFY the interval is irrelevant.
        const keyParts = [collectionName, objectHash(queryArgs), objectHash(related)];
        if(!usesNotify)
            keyParts.push(`${refreshes ? "refresh" : "poll"}:${interval}`);
        const key = keyParts.join(":");

        let cohort = this._cohorts.get(key);
        if(!cohort) {
            cohort = this._createCohort({ key, collection, queryArgs, related, usesNotify, interval });
            this._cohorts.set(key, cohort);
        }

        return this._join(cohort);
    }

    _createCohort({ key, collection, queryArgs, related, usesNotify, interval }) {
        const cohort = {
            key,
            collection,
            fieldName: collection.table, // payload is keyed by the table name
            searcher: this._schema.searcher(collection.name),
            fieldNames: Object.keys(collection.fields),
            queryArgs,
            members: new Set(),
            related,
            // A newcomer can be given the last payload as it stands only if every
            // table it reads through wakes the cohort. A related table the change
            // source does not cover is never watched, so data resolved under the last
            // payload may have moved since; such a newcomer gets a payload of its own
            // and reads the nested data fresh. Polling forces a push every interval.
            sharesLastPayload: !usesNotify ||
                related.every(table => this._changeSource.hasTable(table)),
            lastSnapshot: undefined,
            lastRows: undefined,
            lastPayload: undefined,
            refetching: false,
            pending: false,
            forcePush: false,
            debounceTimer: null,
            stopDriver: null
        };

        // A cohort with related tables carries data its own rows cannot account
        // for, so a poll has to push every time: the interval is the only thing
        // that tells it the related data may have moved.
        const refetch = () => { this._refetch(cohort, { force: related.length > 0 }); };

        if(usesNotify) {
            // A table the caller reads through this collection forces a push; a
            // table watched only because a nested filter depends on it does not,
            // since such a change shows up in the collection's own rows.
            const forced = new Set(related);
            const unsubscribers = this._dependencyTables(collection, related, queryArgs?.where).map(table =>
                this._changeSource.subscribe(table, () =>
                    this._scheduleRefetch(cohort, { force: forced.has(table) })));

            let backstopTimer = null;
            if(this._notifyBackstopInterval > 0)
                backstopTimer = setInterval(refetch, this._notifyBackstopInterval);

            cohort.stopDriver = () => {
                unsubscribers.forEach(unsubscribe => unsubscribe());
                if(backstopTimer)
                    clearInterval(backstopTimer);
            };
        }
        else {
            const timer = setInterval(refetch, interval);
            cohort.stopDriver = () => clearInterval(timer);
        }

        return cohort;
    }

    // The tables the caller reads through this collection, normalized against the
    // schema's own tables and never including the collection's own.
    _relatedTables(collection, relatedTables) {
        if(!relatedTables?.length)
            return [];

        return [...new Set(relatedTables)]
            .filter(table => table !== collection.table)
            .sort(); // stable, so the same reads always land in the same cohort
    }

    /*
     * What a cohort wakes on: its own table, whatever the caller reads through it, and the
     * tables its filter asks questions of — a nested where against a related table has to
     * refetch when that table changes, the answer being somewhere other than in the rows.
     *
     * Not every table the collection could reach. A relationship a subscription neither reads
     * through nor filters on cannot change its answer, and waking every cohort on every table
     * its collection declares a relationship to is, for a schema whose central table relates to
     * most of the others, every cohort woken by every write: a screen showing nothing but the
     * names of races refetching twice a second all night because votes are being counted.
     *
     * A field the model computes from another table is the exception this cannot see — nothing
     * in the query names the table it reads — and such a field was only ever covered here by
     * accident. A collection that has one should say so in `watches`.
     */
    _dependencyTables(collection, related = [], where = null) {
        const tables = new Set([
            collection.table,
            ...related,
            ...(collection.watches ?? []),
            ...this._filterTables(collection, where)
        ]);

        return [...tables].filter(table => this._changeSource.hasTable(table));
    }

    /**
     * The tables a `where` reaches through, at any depth: each relationship it names, the
     * junctions that relationship joins through, and whatever the nested where under it names
     * in turn.
     * @private
     */
    _filterTables(collection, where, tables = new Set()) {
        if(!where || typeof where !== "object")
            return tables;

        for(const [key, value] of Object.entries(where)) {
            if(key === "_and" || key === "_or") {
                for(const clause of [].concat(value ?? []))
                    this._filterTables(collection, clause, tables);

                continue;
            }

            if(key === "_not") {
                this._filterTables(collection, value, tables);

                continue;
            }

            // `<relationship>_aggregate: { count: { predicate, filter } }`, whose filter is a
            // where against the target like any other
            const aggregate = key.endsWith(AGGREGATE_SUFFIX);
            const relationship = collection.relationship
                ? collection.relationship(aggregate ? key.slice(0, -AGGREGATE_SUFFIX.length) : key)
                : null;

            if(!relationship) // a comparison against one of the collection's own fields
                continue;

            const target = this._schema.get(relationship.to);

            tables.add(target.table);

            for(const hop of relationship.joins ?? [])
                tables.add(hop.table);

            this._filterTables(target, aggregate ? value?.count?.filter : value, tables);
        }

        return tables;
    }

    _scheduleRefetch(cohort, { force = false } = {}) {
        if(force)
            cohort.forcePush = true;

        if(cohort.debounceTimer)
            return; // a refetch is already scheduled; coalesce

        cohort.debounceTimer = setTimeout(() => {
            cohort.debounceTimer = null;
            this._refetch(cohort);
        }, this._debounceInterval);
    }

    async _refetch(cohort, { force = false } = {}) {
        if(cohort.members.size === 0)
            return;

        if(force)
            cohort.forcePush = true;

        if(cohort.refetching) {
            cohort.pending = true; // coalesce overlapping refetches
            return;
        }

        cohort.refetching = true;

        const forcePush = cohort.forcePush;
        cohort.forcePush = false;

        try {
            const rows = await cohort.searcher.search(cohort.queryArgs);
            const snapshot = SubscriptionManager._snapshot(rows, cohort.fieldNames);

            this._counts.refetches++;
            this._counts.rows += rows.length;

            if(snapshot !== cohort.lastSnapshot || forcePush) {
                this._counts.pushes++;

                cohort.lastSnapshot = snapshot;
                cohort.lastRows = rows;

                const payload = { [cohort.fieldName]: rows };
                cohort.lastPayload = payload;

                for(const member of cohort.members)
                    member.push(payload);
            }
        }
        catch(error) {
            this._counts.failures++;

            if(this._logger)
                this._logger.warn(`Subscription refetch failed for ${cohort.key}: ${error.message}`);
        }
        finally {
            cohort.refetching = false;
            if(cohort.pending) {
                cohort.pending = false;
                this._refetch(cohort);
            }
        }
    }

    _join(cohort) {
        let member;

        const iterator = new PushAsyncIterator(() => this._leave(cohort, member));
        member = { push: value => iterator.push(value) };

        const firstMember = cohort.members.size === 0;
        cohort.members.add(member);

        if(cohort.lastRows !== undefined)
            // newcomer gets the current state immediately
            member.push(cohort.sharesLastPayload
                ? cohort.lastPayload
                : { [cohort.fieldName]: cohort.lastRows });
        else if(firstMember)
            // prime the cohort now that it has a member (drivers only refetch)
            this._refetch(cohort);

        return iterator;
    }

    _leave(cohort, member) {
        cohort.members.delete(member);

        if(cohort.members.size === 0) {
            if(cohort.debounceTimer)
                clearTimeout(cohort.debounceTimer);
            if(cohort.stopDriver)
                cohort.stopDriver();
            this._cohorts.delete(cohort.key);
        }
    }

    get cohortCount() {
        return this._cohorts.size;
    }

    // Stable, comparable snapshot over the collection's declared fields. Dates
    // are normalized to ISO strings so equal instants compare equal.
    static _snapshot(rows, fieldNames) {
        return JSON.stringify(rows.map(row => fieldNames.map(name => {
            const value = row[name];
            return value instanceof Date ? value.toISOString() : value;
        })));
    }
}

export default SubscriptionManager;
