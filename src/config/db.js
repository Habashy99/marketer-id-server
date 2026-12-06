
import sql from "mssql";
import dotenv from "dotenv";

dotenv.config();

/* -------------------------------------------------------------------------- */
/* Validate Configuration                                                     */
/* -------------------------------------------------------------------------- */

const requiredEnv = [
    "DB_USER",
    "DB_PASSWORD",
    "DB_SERVER",
    "DB_NAME",
    "SECURITY_DB_USER",
    "SECURITY_DB_PASSWORD",
    "SECURITY_DB_SERVER",
    "SECURITY_DB_NAME",
];

const missingEnv = requiredEnv.filter(
    (key) => !process.env[key]
);

if (missingEnv.length > 0) {
    throw new Error(
        `Missing database environment variables: ${missingEnv.join(", ")}`
    );
}

/* -------------------------------------------------------------------------- */
/* Retail Database - Primary / Fallback                                       */
/* -------------------------------------------------------------------------- */

const retailServers = [
    process.env.DB_SERVER,
    process.env.DB_FALLBACK_SERVER,
]
    .filter(Boolean)
    .map((server) => server.trim())
    .filter((server, index, array) => array.indexOf(server) === index);

const createRetailConfig = (server) => ({
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    server,
    port: process.env.DB_PORT
        ? Number(process.env.DB_PORT)
        : undefined,
    database: process.env.DB_NAME,

    options: {
        encrypt: false,
        trustServerCertificate: true,
    },

    pool: {
        max: 10,
        min: 0,
        idleTimeoutMillis: 30000,
    },

    connectionTimeout: 8000,
    requestTimeout: 30000,
});

/* -------------------------------------------------------------------------- */
/* Security Database - Unchanged                                              */
/* -------------------------------------------------------------------------- */

const securityConfig = {
    user: process.env.SECURITY_DB_USER,
    password: process.env.SECURITY_DB_PASSWORD,
    server: process.env.SECURITY_DB_SERVER,
    port: process.env.SECURITY_DB_PORT
        ? Number(process.env.SECURITY_DB_PORT)
        : undefined,
    database: process.env.SECURITY_DB_NAME,

    options: {
        encrypt: false,
        trustServerCertificate: true,
    },

    pool: {
        max: 10,
        min: 0,
        idleTimeoutMillis: 30000,
    },

    connectionTimeout: 30000,
    requestTimeout: 30000,
};

/* -------------------------------------------------------------------------- */
/* Retail Connection Manager                                                  */
/* -------------------------------------------------------------------------- */

let activeRetailPool = null;
let retailReconnectPromise = null;

async function connectRetailWithFailover() {
    let lastError = null;

    for (const server of retailServers) {
        let pool = null;

        try {
            console.log(`Trying Retail DB server: ${server}`);

            pool = new sql.ConnectionPool(
                createRetailConfig(server)
            );

            await pool.connect();

            activeRetailPool = pool;

            console.log(
                `Retail DB connected successfully: ${server}`
            );

            pool.on("error", (error) => {
                console.error(
                    `Retail DB pool error (${server}):`,
                    error.message
                );

                handleRetailPoolFailure(pool);
            });

            return pool;
        } catch (error) {
            lastError = error;

            console.error(
                `Retail DB connection failed (${server}):`,
                error.message
            );

            if (pool) {
                try {
                    await pool.close();
                } catch {
                    // Ignore errors while closing a failed pool.
                }
            }
        }
    }

    throw new Error(
        `All Retail DB servers are unavailable. Last error: ${
            lastError?.message || "Unknown error"
        }`
    );
}

/* -------------------------------------------------------------------------- */
/* Retail Reconnection                                                        */
/* -------------------------------------------------------------------------- */

function handleRetailPoolFailure(failedPool) {
    // Ignore errors from old pools.
    if (activeRetailPool !== failedPool) {
        return;
    }

    activeRetailPool = null;

    // Avoid starting multiple reconnect attempts simultaneously.
    if (retailReconnectPromise) {
        return;
    }

    console.warn(
        "Retail DB connection lost. Starting failover..."
    );

    const reconnectPromise = connectRetailWithFailover();

    retailReconnectPromise = reconnectPromise;

    retailPoolPromise = reconnectPromise.finally(() => {
        if (retailReconnectPromise === reconnectPromise) {
            retailReconnectPromise = null;
        }
    });
}

/* -------------------------------------------------------------------------- */
/* Initial Retail Connection                                                  */
/* -------------------------------------------------------------------------- */

export let retailPoolPromise = connectRetailWithFailover();

/* -------------------------------------------------------------------------- */
/* Security Connection                                                        */
/* -------------------------------------------------------------------------- */

const securityPool = new sql.ConnectionPool(securityConfig);

export const securityPoolPromise = securityPool.connect();

/* -------------------------------------------------------------------------- */
/* Security Diagnostics                                                       */
/* -------------------------------------------------------------------------- */

securityPoolPromise
    .then((pool) => {
        console.log(
            "Security DB connected successfully:",
            pool.config.database
        );
    })
    .catch((error) => {
        console.error(
            "Security DB connection failed:",
            error.message
        );
    });

securityPool.on("error", (error) => {
    console.error(
        "Security DB pool error:",
        error.message
    );
});

/* -------------------------------------------------------------------------- */
/* Exports                                                                    */
/* -------------------------------------------------------------------------- */

export { sql };
