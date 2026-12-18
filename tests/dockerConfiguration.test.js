const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const read = filename => fs.readFileSync(path.join(root, filename), "utf8");
const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("Dockerfile uses an LTS runtime, production dependencies, and a non-root user", () => {
    const dockerfile = read("Dockerfile");

    assert.match(dockerfile, /FROM node:24-bookworm-slim AS production-dependencies/);
    assert.match(dockerfile, /npm ci --omit=dev/);
    assert.match(dockerfile, /FROM node:24-bookworm-slim AS runtime/);
    assert.match(dockerfile, /USER node/);
    assert.match(dockerfile, /EXPOSE 5000/);
    assert.match(dockerfile, /CMD \["node", "src\/server\.js"\]/);
    assert.doesNotMatch(dockerfile, /COPY .*\.env/);
});

test("Docker build context excludes secrets and development artifacts", () => {
    const dockerignore = read(".dockerignore");

    for (const requiredPattern of [
        "node_modules", ".git", ".env", "coverage", "tests", "*.log"
    ]) {
        assert.match(
            dockerignore,
            new RegExp(`^${escapeRegExp(requiredPattern)}$`, "m")
        );
    }
});

test("Compose uses private service networking and persistent PostgreSQL storage", () => {
    const compose = read("compose.yaml");

    for (const service of ["postgres", "redis", "migrate", "api", "worker"]) {
        assert.match(compose, new RegExp(`^  ${service}:$`, "m"));
    }
    assert.match(compose, /DB_HOST: postgres/);
    assert.match(compose, /REDIS_URL: redis:\/\/redis:6379/);
    assert.match(compose, /postgres-data:\/var\/lib\/postgresql\/data/);
    assert.match(compose, /name: devpulse-postgres-data/);
    assert.match(compose, /name: devpulse-backend/);

    // Only the API publishes a host port. PostgreSQL and Redis stay reachable
    // solely through the private Compose network.
    const publishedPorts = compose.match(/^    ports:$/gm) ?? [];
    assert.equal(publishedPorts.length, 1);
});

test("Compose separates migrations, API readiness, and the BullMQ worker", () => {
    const compose = read("compose.yaml");

    assert.match(compose, /command: \["npm", "run", "migrate"\]/);
    assert.match(compose, /condition: service_completed_successfully/);
    assert.match(compose, /fetch\('http:\/\/127\.0\.0\.1:5000\/ready'\)/);
    assert.match(compose, /command: \["npm", "run", "worker:analytics"\]/);
    assert.match(compose, /PROJECT_ANALYTICS_WORKER_CONCURRENCY:/);
    assert.match(compose, /healthcheck:\r?\n      disable: true/);
});
