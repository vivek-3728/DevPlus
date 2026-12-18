# DevPulse with Docker Compose

Docker packages the API and analytics worker with the same Node.js runtime and
production dependencies. PostgreSQL remains the source of truth; Redis provides
optional API caching and the required BullMQ queue transport.

## Prerequisites and environment

Install Docker Desktop or Docker Engine with the Compose plugin. Copy the example
configuration, then replace both placeholder secrets before starting anything:

```powershell
Copy-Item .env.example .env
```

At minimum, set private values for `DB_PASSWORD` and `JWT_SECRET`. Compose uses
`DB_HOST=postgres` and `REDIS_URL=redis://redis:6379` inside containers regardless
of the local `.env` host values. Local Node.js development continues to use the
existing `DB_HOST=localhost` and `REDIS_URL=redis://localhost:6379` settings.

Important variables include:

- `PORT`: host port for the API; defaults to `5000`.
- `DB_USER`, `DB_NAME`, `DB_PASSWORD`: PostgreSQL database settings.
- `JWT_SECRET`: private token-signing secret; never commit it.
- `CORS_ALLOWED_ORIGINS`: comma-separated browser origins.
- `REDIS_PROJECT_TTL_SECONDS`: project cache base lifetime.
- `PROJECT_ANALYTICS_QUEUE_NAME` and `BULLMQ_PREFIX`: must match for API and worker.
- `PROJECT_ANALYTICS_WORKER_CONCURRENCY`: worker parallelism, default `1`.

PostgreSQL and Redis are not published to host ports. Use their Compose service
names from other containers. This avoids accidentally exposing development data
stores and illustrates why `localhost` cannot identify another container.

## Build and run

Build only the production API image:

```powershell
docker build -t devpulse-api:local .
```

Run migrations and then the API manually when PostgreSQL and Redis are already
reachable from the container. On Docker Desktop, `host.docker.internal` refers
to services on the host (Linux Engine may require an explicit host-gateway entry):

```powershell
docker run --rm --env-file .env -e NODE_ENV=production -e DB_HOST=host.docker.internal -e REDIS_URL=redis://host.docker.internal:6379 devpulse-api:local npm run migrate
docker run --rm --name devpulse-api --env-file .env -e NODE_ENV=production -e PORT=5000 -e DB_HOST=host.docker.internal -e REDIS_URL=redis://host.docker.internal:6379 -p 5000:5000 devpulse-api:local
```

Compose is the recommended development path because its internal DNS works the
same way on Docker Desktop and Linux without host-specific addresses.

For the complete development stack, start PostgreSQL, Redis, the one-shot
migration service, API, and separate analytics worker:

```powershell
docker compose up --build -d
docker compose ps
```

The migration container exits successfully after applying or skipping every
versioned migration. The API and worker start only after that successful exit.

## Health, logs, jobs, and shutdown

Check process liveness and PostgreSQL readiness separately:

```powershell
Invoke-RestMethod http://localhost:5000/health
Invoke-RestMethod http://localhost:5000/ready
```

`/health` answers when the Node.js process is alive. `/ready` returns success only
when PostgreSQL is usable. Redis is intentionally not part of API readiness, so a
cache outage does not remove otherwise healthy PostgreSQL-backed API traffic.

Follow structured API and worker logs:

```powershell
docker compose logs -f api
docker compose logs -f worker
```

After registering/logging in, enqueue analytics through the existing authenticated
endpoint `POST /api/projects/:id/analytics-jobs`. A `202` response contains the
BullMQ job ID; the worker log records processing and completion.

Stop containers without deleting PostgreSQL data:

```powershell
docker compose down
```

The named volume `devpulse-postgres-data` survives `docker compose down` and
container recreation. Deliberately delete all persisted development database data
only when it is no longer needed:

```powershell
docker compose down --volumes
```

Docker sends `SIGTERM`; DevPulse stops accepting HTTP/Socket.IO traffic and then
closes BullMQ, Redis, and PostgreSQL resources during its configured grace period.
