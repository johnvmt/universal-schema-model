// Installs statement-level triggers that say which rows a statement changed, for
// a NotifyChangeSource's keysChannel - and through it, for caches that clear only
// the reads a change can affect.
//
// Each table gets three triggers, one per INSERT/UPDATE/DELETE (a trigger with
// transition tables can only fire on one event). Each fires once per statement
// and emits a single NOTIFY whose payload is JSON:
//   { "table": "...", "rows": [{ column: value, ... }, ...] }
// the changed rows - old and new, for an update - reduced to the columns named
// for that table, which are its key and whatever its readers look rows up by.
// A payload past what NOTIFY carries becomes { "table": "..." }, any row.
//
// A notification must never fail the write it reports, so a column list the
// table does not have reports any row rather than raising.

const PAYLOAD_LIMIT = 7900; // NOTIFY carries fewer than 8000 bytes

export const keyChangeTriggerFunctionSQL = ({ channel = "datastore_change_keys", functionName = "notify_change_keys" } = {}) =>
    `CREATE OR REPLACE FUNCTION ${functionName}() RETURNS trigger\n` +
    `LANGUAGE plpgsql AS $$\n` +
    `DECLARE\n` +
    `    key_columns text;\n` +
    `    changed_rows text;\n` +
    `    any_row boolean := false;\n` +
    `    payload text;\n` +
    `BEGIN\n` +
    `    SELECT string_agg(format('%I', column_name), ', ') INTO key_columns FROM unnest(TG_ARGV) AS column_name;\n` +
    `\n` +
    `    BEGIN\n` +
    `        IF TG_OP = 'UPDATE' THEN\n` +
    `            EXECUTE format('SELECT json_agg(row_to_json(changed))::text FROM (SELECT %1$s FROM old_rows UNION SELECT %1$s FROM new_rows) AS changed', key_columns) INTO changed_rows;\n` +
    `        ELSIF TG_OP = 'INSERT' THEN\n` +
    `            EXECUTE format('SELECT json_agg(row_to_json(changed))::text FROM (SELECT DISTINCT %s FROM new_rows) AS changed', key_columns) INTO changed_rows;\n` +
    `        ELSE\n` +
    `            EXECUTE format('SELECT json_agg(row_to_json(changed))::text FROM (SELECT DISTINCT %s FROM old_rows) AS changed', key_columns) INTO changed_rows;\n` +
    `        END IF;\n` +
    `    EXCEPTION WHEN others THEN\n` +
    `        any_row := true;\n` +
    `    END;\n` +
    `\n` +
    `    IF NOT any_row AND changed_rows IS NULL THEN\n` +
    `        RETURN NULL; -- the statement changed nothing\n` +
    `    END IF;\n` +
    `\n` +
    `    IF NOT any_row THEN\n` +
    `        payload := json_build_object('table', TG_TABLE_NAME, 'rows', changed_rows::json)::text;\n` +
    `    END IF;\n` +
    `\n` +
    `    IF any_row OR octet_length(payload) > ${PAYLOAD_LIMIT} THEN\n` +
    `        payload := json_build_object('table', TG_TABLE_NAME)::text;\n` +
    `    END IF;\n` +
    `\n` +
    `    PERFORM pg_notify('${channel}', payload);\n` +
    `    RETURN NULL;\n` +
    `END;\n` +
    `$$;`;

const EVENTS = [
    { event: "INSERT", suffix: "insert", referencing: "NEW TABLE AS new_rows" },
    { event: "UPDATE", suffix: "update", referencing: "OLD TABLE AS old_rows NEW TABLE AS new_rows" },
    { event: "DELETE", suffix: "delete", referencing: "OLD TABLE AS old_rows" }
];

export const keyChangeTriggerName = (table, suffix) => `${table}_notify_keys_${suffix}`;

/**
 * Create (idempotently) the trigger function and each table's three triggers.
 * @param knex a connected knex instance
 * @param tables { table: [column, ...] } - the columns each table's notifications report
 * @param channel NOTIFY channel (must match NotifyChangeSource's keysChannel)
 * @param functionName name for the trigger function
 */
export const installKeyChangeTriggers = async (knex, { tables, channel = "datastore_change_keys", functionName = "notify_change_keys" }) => {
    const entries = Object.entries(tables ?? {});
    if(entries.length === 0)
        throw new Error("installKeyChangeTriggers requires a non-empty `tables` object");

    await knex.raw(keyChangeTriggerFunctionSQL({ channel, functionName }));

    for(const [table, columns] of entries) {
        // trigger arguments are literals in the DDL itself, which takes no bound parameters
        const columnArguments = columns.map(column => `'${String(column).replace(/'/g, "''")}'`).join(", ");

        for(const { event, suffix, referencing } of EVENTS) {
            const triggerName = keyChangeTriggerName(table, suffix);
            await knex.raw("DROP TRIGGER IF EXISTS ?? ON ??", [triggerName, table]);
            await knex.raw(
                `CREATE TRIGGER ?? AFTER ${event} ON ?? REFERENCING ${referencing} ` +
                `FOR EACH STATEMENT EXECUTE FUNCTION ${functionName}(${columnArguments})`,
                [triggerName, table]
            );
        }
    }

    return entries.map(([table]) => table);
};

/**
 * The tables whose every event has a trigger calling `functionName` - those whose
 * changes the key channel reports, as the database has them rather than as a
 * deploy expects them.
 */
export const keyChangeTriggerTables = async (knex, { functionName = "notify_change_keys" } = {}) => {
    const result = await knex.raw(
        `SELECT c.relname AS table_name
         FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_proc p ON p.oid = t.tgfoid
         WHERE p.proname = ? AND NOT t.tgisinternal AND t.tgenabled <> 'D'
         GROUP BY c.relname
         HAVING count(DISTINCT t.tgtype) = ?`,
        [functionName, EVENTS.length]
    );

    return result.rows.map(row => row.table_name);
};

export default installKeyChangeTriggers;
