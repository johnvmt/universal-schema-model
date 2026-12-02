// connectKnexClient v0.2.0
import startKnex from "knex";
import pgConnectionString from "pg-connection-string";

/**
 * True when the failure was the server refusing SSL (so a plaintext retry makes sense),
 * rather than an auth/network error.
 * @param {any} error
 */
const serverLacksSslSupport = (error) =>
    typeof error?.message === "string" && error.message.includes("does not support SSL");

/**
 * Connect a knex (pg) client.
 *
 * SSL behavior (`sslRejectUnauthorized`):
 *   - undefined  "prefer": try SSL (rejectUnauthorized: false) and, if the server does not
 *                support SSL, transparently reconnect without SSL. Probes with `select 1`.
 *   - false      force SSL with certificate verification OFF (no fallback, lazy connect).
 *   - true        force SSL with certificate verification ON (no fallback, lazy connect).
 */
const connectKnexClient = async ({
     url,
     host,
     port,
     user,
     password,
     database,
     pool = false,
     max = 10,
     connect = true,
     sslRejectUnauthorized
 }) => {
    if(typeof url !== "string" && typeof host !== "string")
        throw new Error("Database URL or Host must be specified");

    const allowPlaintextFallback = sslRejectUnauthorized === undefined || sslRejectUnauthorized === null;
    const initialSsl = sslRejectUnauthorized === true
        ? { rejectUnauthorized: true }
        : { rejectUnauthorized: false }; // used for both "prefer" and explicit false

    // Build a knex instance for a given ssl config. Passing sslConfig === false forces plaintext.
    const build = (sslConfig) => {
        const knexConfig = {
            client: "pg",
            connection: typeof url === "string"
                ? pgConnectionString.parse(url)
                : {
                    host,
                    port,
                    user,
                    password,
                    database
                }
        }

        if(pool)
            knexConfig.pool = { min: 0, max: max }

        if(sslConfig)
            knexConfig.connection.ssl = sslConfig;
        else
            delete knexConfig.connection.ssl; // explicit plaintext (drop any URL-derived ssl)

        return startKnex(knexConfig);
    }

    // Explicit true/false: build lazily (connection happens on first query), as before.
    if(!allowPlaintextFallback)
        return build(initialSsl);

    // "prefer" mode: probe SSL up front so we can fall back to plaintext if it's unsupported.
    const knex = build(initialSsl);
    try {
        await knex.raw("select 1");
        return knex;
    }
    catch(error) {
        await knex.destroy().catch(() => {});

        if(serverLacksSslSupport(error))
            return build(false); // reconnect without SSL

        throw error;
    }
}

export default connectKnexClient;
