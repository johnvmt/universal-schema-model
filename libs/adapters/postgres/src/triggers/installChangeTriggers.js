// Installs statement-level change-notification triggers so a NotifyChangeSource
// can drive near-real-time subscriptions.
//
// Each trigger fires once per *mutating statement* (INSERT/UPDATE/DELETE),
// emitting a single NOTIFY on `channel` with the table name as payload. Firing
// per statement (not per row) is bulk-load safe, and Postgres collapses
// duplicate (channel, payload) notifications within a transaction. We only need
// "table X changed" — the API refetches the actual query.

// SDL for the trigger function alone (useful for migrations / review).
export const changeTriggerFunctionSQL = ({ channel = "datastore_change", functionName = "notify_change" } = {}) =>
    `CREATE OR REPLACE FUNCTION ${functionName}() RETURNS trigger\n` +
    `LANGUAGE plpgsql AS $$\n` +
    `BEGIN\n` +
    `    PERFORM pg_notify('${channel}', TG_TABLE_NAME);\n` +
    `    RETURN NULL;\n` +
    `END;\n` +
    `$$;`;

/**
 * Create (idempotently) the trigger function and a per-table statement trigger.
 * @param knex a connected knex instance
 * @param tables array of table names to cover
 * @param channel NOTIFY channel (must match NotifyChangeSource's channel)
 * @param functionName name for the trigger function
 */
export const installChangeTriggers = async (knex, { tables, channel = "datastore_change", functionName = "notify_change" }) => {
    if (!Array.isArray(tables) || tables.length === 0)
        throw new Error("installChangeTriggers requires a non-empty `tables` array");

    await knex.raw(changeTriggerFunctionSQL({ channel, functionName }));

    for (const table of tables) {
        const triggerName = `${table}_notify_change`;
        await knex.raw("DROP TRIGGER IF EXISTS ?? ON ??", [triggerName, table]);
        await knex.raw(
            `CREATE TRIGGER ?? AFTER INSERT OR UPDATE OR DELETE ON ?? ` +
            `FOR EACH STATEMENT EXECUTE FUNCTION ${functionName}()`,
            [triggerName, table]
        );
    }

    return tables;
};

export default installChangeTriggers;
