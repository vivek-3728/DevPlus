const test = require("node:test");
const assert = require("node:assert/strict");

const { getDatabaseConfig } = require("../src/config/database");

const separateSettings = {
    DB_USER: "app",
    DB_HOST: "localhost",
    DB_NAME: "devpulse",
    DB_PASSWORD: "secret",
    DB_PORT: "5432"
};

test("separate DB_* settings keep their original configuration shape", () => {
    assert.deepEqual(getDatabaseConfig(separateSettings), {
        user: "app",
        host: "localhost",
        database: "devpulse",
        password: "secret",
        port: 5432
    });
});

test("DATABASE_URL replaces the separate settings", () => {
    const url = "postgres://user:pw@db.example.com:5432/devpulse";
    assert.deepEqual(getDatabaseConfig({ DATABASE_URL: ` ${url} ` }), {
        connectionString: url
    });
});

test("DATABASE_URL must be a PostgreSQL URL and is never echoed in errors", () => {
    for (const bad of ["not a url", "mysql://user:topsecret@host/db"]) {
        assert.throws(
            () => getDatabaseConfig({ DATABASE_URL: bad }),
            error => /DATABASE_URL must be a valid PostgreSQL/.test(error.message)
                && !error.message.includes("topsecret")
        );
    }
});

test("DB_SSL enables certificate verification by default", () => {
    const config = getDatabaseConfig({ ...separateSettings, DB_SSL: "true" });
    assert.deepEqual(config.ssl, { rejectUnauthorized: true });
});

test("DB_SSL_REJECT_UNAUTHORIZED=false is an explicit opt-out", () => {
    const config = getDatabaseConfig({
        DATABASE_URL: "postgresql://u:p@h/d",
        DB_SSL: "TRUE",
        DB_SSL_REJECT_UNAUTHORIZED: "false"
    });
    assert.deepEqual(config.ssl, { rejectUnauthorized: false });
});

test("DB_SSL=false adds no ssl option and other values are rejected", () => {
    assert.equal("ssl" in getDatabaseConfig({ ...separateSettings, DB_SSL: "false" }), false);
    assert.throws(
        () => getDatabaseConfig({ ...separateSettings, DB_SSL: "maybe" }),
        /DB_SSL must be true or false/
    );
});

test("missing settings still name the missing variable", () => {
    assert.throws(() => getDatabaseConfig({}), /DB_USER environment variable is required/);
});
