// Nested reads under a live-query payload, resolved once for every subscriber.
//
// A cohort refetches its own rows once and hands the same payload to every member,
// but graphql-js executes the selection again for each of them: every relationship
// under those rows is read once per subscriber, and for a document of a few hundred
// rows with their own relationships that is nearly the whole cost. A newcomer to a
// cohort that already has a payload paid it again on joining.
//
// So a relationship read during a subscription is remembered against the payload it
// was read under — graphql-js executes each event with the payload as its rootValue —
// and against the record it was read off. A second member resolving the same field
// of the same record under the same payload gets the same answer, and the records in
// that answer are the same objects, so the reads under them are shared in turn.
//
// The payload is the scope because it is the unit of freshness: anything that would
// change the nested data pushes a new payload, which starts with nothing remembered.
// A record alone would not do — a record read through a collection's key cache
// outlives any one request, and what was read off it would outlive the tables it was
// read from.
//
// Queries and mutations are not shared. Their root value is not a payload, and each
// one is a fresh read by definition.

const sharedByPayload = new WeakMap(); // payload -> WeakMap(record -> Map(key -> Promise))

const sharingScope = (info) => {
    const rootValue = info?.rootValue;

    if(info?.operation?.operation !== "subscription" || rootValue === null || typeof rootValue !== "object")
        return null;

    return rootValue;
};

/**
 * Read `read()` once per payload, record and key during a subscription; read it
 * every time otherwise.
 *
 * A read that fails is forgotten, so the next member reads it again rather than
 * being handed the same failure.
 *
 * @param {object} info the resolver's GraphQLResolveInfo
 * @param {object} record the parent record the relationship is read off
 * @param {string} key what is being read, arguments and selection included
 * @param {() => any} read
 */
const sharedRead = (info, record, key, read) => {
    const scope = sharingScope(info);

    if(!scope || record === null || typeof record !== "object")
        return read();

    let byRecord = sharedByPayload.get(scope);
    if(!byRecord) {
        byRecord = new WeakMap();
        sharedByPayload.set(scope, byRecord);
    }

    let byKey = byRecord.get(record);
    if(!byKey) {
        byKey = new Map();
        byRecord.set(record, byKey);
    }

    if(byKey.has(key))
        return byKey.get(key);

    // Read now rather than a turn later, so the read joins the batch its siblings are
    // being collected into.
    let pending;
    try {
        pending = Promise.resolve(read());
    }
    catch(error) {
        pending = Promise.reject(error);
    }

    byKey.set(key, pending);
    pending.catch(() => {
        if(byKey.get(key) === pending)
            byKey.delete(key);
    });

    return pending;
};

const projectedByPayload = new WeakMap(); // payload -> Map(field -> projection)

/**
 * The object a by_pk subscription yields for a payload, the same one for every member.
 *
 * It is what graphql-js executes the selection against, so it has to be shared for
 * the reads under it to be.
 *
 * @param {object} payload what the subscription manager pushed
 * @param {string} field the by_pk field name
 * @param {() => object} project
 */
const sharedProjection = (payload, field, project) => {
    if(payload === null || typeof payload !== "object")
        return project();

    let byField = projectedByPayload.get(payload);
    if(!byField) {
        byField = new Map();
        projectedByPayload.set(payload, byField);
    }

    if(!byField.has(field))
        byField.set(field, project());

    return byField.get(field);
};

export { sharedRead, sharedProjection };
