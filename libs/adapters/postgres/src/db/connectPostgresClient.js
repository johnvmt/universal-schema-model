// connectPostgresClient v0.2.0
import Pool from "pg-pool";
import Client from "pg/lib/client.js";

/**
 * True when the failure was the server refusing SSL (so a plaintext retry makes sense),
 * rather than an auth/network error.
 * @param {any} error
 */
const serverLacksSslSupport = (error) =>
    typeof error?.message === "string" && error.message.includes("does not support SSL");

/**
 * Connect a pg client/pool.
 *
 * SSL behavior (`sslRejectUnauthorized`):
 *   - undefined  "prefer": try SSL (rejectUnauthorized: false) and, if the server does not
 *                support SSL, transparently reconnect without SSL.
 *   - false      force SSL with certificate verification OFF (no fallback).
 *   - true       force SSL with certificate verification ON (no fallback).
 */
const connectDBClient = async ({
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

    // use URL when it is specified
    const baseConfig = typeof url === "string"
        ? { connectionString: url }
        : { host, port, user, password, database }

    const allowPlaintextFallback = sslRejectUnauthorized === undefined || sslRejectUnauthorized === null;
    const initialSsl = sslRejectUnauthorized === true
        ? { rejectUnauthorized: true }
        : { rejectUnauthorized: false }; // used for both "prefer" and explicit false

    // Build (and, when needed, test) a client/pool for a given ssl config.
    // Passing sslConfig === false forces a plaintext connection.
    const build = async (sslConfig) => {
        const config = { ...baseConfig };
        if(sslConfig)
            config.ssl = sslConfig;
        else
            config.ssl = false; // explicit plaintext (overrides any URL sslmode default)

        if(pool) { // use pool
            const dbClientPool = new Pool({
                ...config,
                max: max,
                allowExitOnIdle: true
            });

            // Test the connection when asked, or when we may need to fall back.
            if(connect || allowPlaintextFallback) {
                try {
                    const dbClient = await dbClientPool.connect();
                    await dbClient.release();
                }
                catch(error) {
                    await dbClientPool.end().catch(() => {});
                    throw error;
                }
            }

            return dbClientPool;
        }
        else { // use single client
            const client = new Client({ ...config });

            try {
                await client.connect();
            }
            catch(error) {
                await client.end().catch(() => {});
                throw error;
            }

            return client;
        }
    }

    try {
        return await build(initialSsl);
    }
    catch(error) {
        // "prefer" mode: the server refused SSL — reconnect without it.
        if(allowPlaintextFallback && serverLacksSslSupport(error))
            return await build(false);

        throw error;
    }
}

export default connectDBClient;
