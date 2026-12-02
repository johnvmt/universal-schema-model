# usm-adapter-postgres

**Universal Schema Model** — the Postgres/knex adapter for [`usm-core`](../usm-core).

Provides the concrete, SQL-facing half of the engine:

- **`KnexCollectionSearcher`** — implements the `usm-core` `Searcher` contract:
  compiles Hasura-style `where` / `order_by` / `limit` / `offset` / `distinct_on`
  and aggregates into knex queries and hydrates rows. Relationship filters become
  correlated `EXISTS` subqueries; `where` count predicates become correlated count
  subqueries; a `distinct_on` becomes a `DISTINCT ON` subquery the caller's
  ordering, limit and aggregates are applied over (so a count counts groups).
- **`WhereBuilder` / `OrderByBuilder`** — the query compiler.
- **`KnexModelCollection`** — extends core's `ModelCollection`, implementing the
  batched key loader against a Postgres table via knex. App collections extend
  this and declare `static searchFields` / `searchRelationships`.
- **`knexSearchSchema(model)`** — reflects the model's collections (via core) and
  wires them to a knex searcher factory.
- **`NotifyChangeSource`** + **`PostgresDatabaseListener`** — a `LISTEN/NOTIFY`
  change source for near-real-time subscriptions.
- **`installChangeTriggers(knex, { tables, channel })`** — installs
  statement-level triggers that emit one NOTIFY per mutating statement (the
  table name as payload). Bulk-load safe.
- **`connectKnexClient` / `connectPostgresClient`** — connection helpers.

## Install

```bash
npm install usm-adapter-postgres knex pg
```

`knex` and `pg` are peer dependencies.

## Usage

A collection declares its whole shape as one `static definition`; the model type is
generated from it, so no hand-written `ModelType` subclass is needed.

```js
import { KnexModelCollection, knexSearchSchema, connectKnexClient } from "usm-adapter-postgres";

class AuthorCollection extends KnexModelCollection {
    static definition = {
        table: "authors",
        primaryKey: "id",
        fields: { id: "ID", name: "String" },
        relationships: {
            books: {
                to: "Book", type: "many",
                joins: [{ table: "books", column: "id", references: "author_id" }]
            }
        }
    };
}

class Model {
    constructor(knex){
        this.knex = knex;
        this._collections = { Author: new AuthorCollection(this, "Author") /* , ... */ };
        this._searchSchema = knexSearchSchema(this);
    }
    get collections(){ return this._collections; }
    get searchSchema(){ return this._searchSchema; }
    log(){}
}

const knex = await connectKnexClient({ url: process.env.DB_URL });
const model = new Model(knex);
await model.collections.Author.search({ where: { name: { _ilike: "%a%" } }, limit: 10 });
```

### Relationship joins

`joins` is an ordered list of hops. Each hop's `column` names a column on the
previous table (the collection's own table for the first hop) and `references` the
matching column on that hop's `table`. The last hop's table is the target, so a
junction is just two hops:

```js
categories: {
    to: "Category", type: "many",
    joins: [
        { table: "books_categories", column: "id", references: "book_id" },
        { table: "categories", column: "category_id", references: "id" }
    ]
}
```

A hop keyed on more than one column uses `on` instead, listing every pair. All
pairs are correlated together, so composite primary keys traverse and filter
correctly:

```js
// election_candidacies (race_id, candidate_id) -> election_candidacy_states
states: {
    to: "CandidacyState", type: "many",
    joins: [{
        table: "election_candidacy_states",
        on: [
            { column: "race_id", references: "race_id" },
            { column: "candidate_id", references: "candidate_id" }
        ]
    }]
}
```

`{ column, references }` is shorthand for a single-pair `on`, so the two forms mix
freely within one path.

## Subscriptions

```js
import { NotifyChangeSource, PostgresDatabaseListener, connectPostgresClient, installChangeTriggers } from "usm-adapter-postgres";

// once, against the DB you own:
await installChangeTriggers(knex, { tables: ["authors", "books"], channel: "app_change" });

// at startup:
const listener = new PostgresDatabaseListener(await connectPostgresClient({ url: process.env.DB_URL }));
const changeSource = new NotifyChangeSource(listener, { channel: "app_change", tables: "*" });
await changeSource.start();
// hand changeSource to a usm-core SubscriptionManager
```

## Caching relationship reads

Relationship reads are batched per tick and otherwise read every time, unless a
`RelationshipCache` covers the target's table. Covering a table is only safe once
its changes are reported row by row, which is what the key triggers do: one NOTIFY
per statement on a second channel, carrying the changed rows' key and join columns
(or just the table, past NOTIFY's 8000 bytes).

```js
import {
    installKeyChangeTriggers, keyChangeTriggerTables, knexSearchSchema, NotifyChangeSource, RelationshipCache
} from "usm-adapter-postgres";

// once: each table with the columns its notifications report - its primary key, and
// the `references` of every relationship that ends on it
await installKeyChangeTriggers(knex, {
    tables: { books: ["id", "author_id"] },
    channel: "app_change_keys"
});

// in the model constructor:
this._relationshipCache = new RelationshipCache({ ttl: 60000, max: 20000 });
this._searchSchema = knexSearchSchema(this, { relationshipCache: this._relationshipCache });

// at startup:
const changeSource = new NotifyChangeSource(listener, { channel: "app_change", keysChannel: "app_change_keys" });
await changeSource.start();

for(const table of await keyChangeTriggerTables(knex)) {
    changeSource.subscribeKeys(table, rows => {
        model.collections[table].clearByRows(rows); // key reads
        relationshipCache.clearRows(table, rows); // relationship reads
    });
}
changeSource.onConnectionLost(() => relationshipCache.uncover());
relationshipCache.cover(await keyChangeTriggerTables(knex));
```

Only one-hop relationships are cached, with a `where` on the target's own fields
and a parent key of text, a number or a boolean; anything else is read every time.

A database whose writer can't be given triggers reports no changes, so nothing could
be covered and everything would be read every time. `uncoveredTTL` keeps reads of
uncovered tables for that long anyway, trading that much staleness for the reads:

```js
new RelationshipCache({ ttl: 60000, max: 20000, uncoveredTTL: 10000 });
```

An entry lives `ttl` when everything it read is covered and `uncoveredTTL` otherwise.
`knexSearchSchema(model, { byKeyReads: true })` sends by-key reads through each
collection's own key loader too, so they share its batching and cache.

## Computed fields

A collection's `computed` fields are read through a database function taking the
record's row first, then named arguments — `places_priority_label(place, localization_id
=> 'es')`. Reads are batched per field and arguments, one statement for every record
asking in a tick. An argument left out is left out of the call, so the function's own
default applies; one sent as null is passed as null.

A function returning a scalar is selected per record. One returning rows (`SETOF`, or a
single composite) is joined laterally, filtered, ordered and windowed per record, and
its all-null rows (a function returning a null composite) are dropped. A collection
with no primary key (a view) hands its records to the function as `jsonb_populate_record`
over the record's values. Answers are cached like relationship reads, cleared by the
record's row and by changes to the target and `watches` tables.

## Ordering and nested aggregates

`order_by` reaches through to-one relationships (`{ author: { name: asc } }`) and
through the aggregates of to-many ones (`{ books_aggregate: { count: desc } }`), each as
a correlated subquery. A to-many's aggregate under each parent
(`books_aggregate { aggregate { count } }`) is batched into one grouped statement, or
windowed per parent when it carries a limit or offset.

## Local development note

The inter-package dependency on `usm-core` is declared as `file:../usm-core` for
in-repo development. When publishing, replace it with a version range (e.g.
`"usm-core": "^0.1.0"`), or use a workspace / `npm install --install-links`.
