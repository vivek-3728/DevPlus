const REQUIRED_DATABASE_VARIABLES = [
    "DB_USER",
    "DB_HOST",
    "DB_NAME",
    "DB_PASSWORD",
    "DB_PORT"
];

const requireNonEmpty = (env, name) => {
    if (typeof env[name] !== "string" || !env[name].trim()) {
        throw new Error(`${name} environment variable is required`);
    }
    return env[name];
};

const readPort = (env) => {
    const value = requireNonEmpty(env, "DB_PORT");
    if (!/^\d+$/.test(value)) {
        throw new Error("DB_PORT must be an integer from 1 to 65535");
    }
    const port = Number(value);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
        throw new Error("DB_PORT must be an integer from 1 to 65535");
    }
    return port;
};

// Hosted PostgreSQL providers hand out one connection URL instead of five
// separate settings. When DATABASE_URL is present it replaces the DB_* values.
// Error messages name the variable but never echo the URL, which holds a password.
const readConnectionString = (env) => {
    const value = env.DATABASE_URL;
    if (typeof value !== "string" || !value.trim()) return undefined;

    const connectionString = value.trim();
    let parsed;
    try {
        parsed = new URL(connectionString);
    } catch {
        throw new Error("DATABASE_URL must be a valid PostgreSQL connection URL");
    }
    if (!["postgres:", "postgresql:"].includes(parsed.protocol) || !parsed.hostname) {
        throw new Error("DATABASE_URL must be a valid PostgreSQL connection URL");
    }
    return connectionString;
};

// Most hosted databases require TLS. DB_SSL=true turns it on and verifies the
// server certificate unless DB_SSL_REJECT_UNAUTHORIZED=false is set explicitly.
const readSsl = (env) => {
    const flag = typeof env.DB_SSL === "string" ? env.DB_SSL.trim().toLowerCase() : "";
    if (flag === "" || flag === "false") return undefined;
    if (flag !== "true") throw new Error("DB_SSL must be true or false");

    const verify = typeof env.DB_SSL_REJECT_UNAUTHORIZED === "string"
        ? env.DB_SSL_REJECT_UNAUTHORIZED.trim().toLowerCase()
        : "";
    return { rejectUnauthorized: verify !== "false" };
};

const getDatabaseConfig = (env = process.env) => {
    const ssl = readSsl(env);
    const connectionString = readConnectionString(env);
    if (connectionString) {
        return { connectionString, ...(ssl ? { ssl } : {}) };
    }

    for (const name of REQUIRED_DATABASE_VARIABLES) requireNonEmpty(env, name);

    return {
        user: env.DB_USER.trim(),
        host: env.DB_HOST.trim(),
        database: env.DB_NAME.trim(),
        // The password is passed directly to pg and is never logged.
        password: env.DB_PASSWORD,
        port: readPort(env),
        ...(ssl ? { ssl } : {})
    };
};

module.exports = { getDatabaseConfig, REQUIRED_DATABASE_VARIABLES };
