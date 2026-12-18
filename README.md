# DevPulse

DevPulse checks how a website is doing. Add the address of a site you run and it
reports whether the site is up, how fast it answers, whether its HTTPS
certificate is healthy, which security headers are missing, and what to fix. It
keeps a history of checkups so you can see a trend.

It can also watch a site on a schedule and send a Slack or Discord message when
the site goes down, recovers, or its certificate is close to expiring. For a
look inside the app (memory use, slow routes, errors), the owner adds the small
[DevPulse SDK](sdk/README.md).

It is a Node.js (Express 5) API with a small web app served from `public/`.

## What a checkup looks at

| Area | Details |
|---|---|
| Availability | Up, degraded or down, HTTP status, redirects (loops are detected) |
| Speed | Time until the server starts answering |
| HTTPS | Certificate trusted, issuer, expiry date, plain HTTP redirecting to HTTPS |
| Security headers | HSTS, CSP, X-Content-Type-Options, X-Frame-Options, Referrer-Policy, Permissions-Policy |
| Leaks | `X-Powered-By`, versioned `Server` header, cookies missing `HttpOnly`/`Secure` |
| Page | Title, meta description, viewport, size |
| Health endpoint | Whether `/health` answers |

Each checkup produces a 0 to 100 score, a letter grade and a list of issues with
a suggested fix. Checkups are passive: they only load the home page the way a
visitor's browser would.

## Run it with Docker

Needs Docker Desktop (or Docker Engine with Compose).

```
copy .env.example .env      (Linux/macOS: cp .env.example .env)
```

Edit `.env` and set private values for `DB_PASSWORD` and `JWT_SECRET`, then:

```
docker compose up --build -d
```

Open http://localhost:5000. See [DOCKER.md](DOCKER.md) for logs, health checks and
stopping the stack.

## Run it without Docker

Needs Node.js 22 or newer and PostgreSQL. Redis is optional (it enables caching
and the analytics queue).

```
npm install
copy .env.example .env      (fill in the database and JWT values)
npm run migrate
npm start
```

## Using the API

Register, log in, then send the token as `Authorization: Bearer <token>`.

| Method and path | Purpose |
|---|---|
| `POST /api/auth/register` | `{ name, email, password }` |
| `POST /api/auth/login` | `{ email, password }`, returns `{ token, user }` |
| `GET /api/projects/overview` | Every site with its newest checkup |
| `POST /api/projects` | `{ name, environment }` (`production` or `development`) |
| `PUT /api/projects/:id/site` | `{ url }`, the address to monitor |
| `POST /api/projects/:id/checks` | Run a checkup now (15 second cooldown per site) |
| `GET /api/projects/:id/checks` | History, newest first (`page`, `limit`) |
| `GET /api/projects/:id/checks/latest` | Newest full report |
| `GET /api/projects/:id/site` | The saved address and its monitoring settings |
| `GET /api/projects/:id/verification` | How to prove you own the site: a file and a DNS TXT record |
| `POST /api/projects/:id/verification` | Look for that proof now (10 second cooldown) |
| `PUT /api/projects/:id/status-page` | `{ enabled }`, publish or unpublish the public status page (verified sites only) |
| `GET /api/status/:slug` | Public, no login: status, uptime and past downtime of a published page |
| `PUT /api/projects/:id/monitoring` | `{ intervalMinutes, webhookUrl }`. Interval is 5, 10, 15, 30, 60, 360 or 1440, or `null` for off |
| `POST /api/projects/:id/monitoring/test` | Send a test message to the saved webhook |
| `GET /api/projects/:id/stats` | Uptime for 24 hours, 7 and 30 days, average response, recent incidents |
| `POST /api/projects/:id/keys` | `{ name }`, creates an SDK key. The key is shown once |
| `GET /api/projects/:id/keys`, `DELETE /api/projects/:id/keys/:keyId` | List and revoke keys |
| `GET /api/projects/:id/agent` | What the SDK reported: health, memory trend, grouped errors |
| `DELETE /api/projects/:id/agent/errors/:errorId` | Dismiss an error group |
| `POST /api/ingest` | Used by the SDK. Authenticated with `Authorization: Bearer dp_live_...` |
| `GET`, `PUT`, `DELETE /api/projects/:id` | Read, rename and delete a project |
| `GET /health`, `GET /ready` | Liveness, and readiness (database reachable) |

Live updates use Socket.IO. Connect with `io({ auth: { token } })` and listen for
`site:checked`, `agent:updated`, `project:created`, `project:updated` and `project:deleted`.

The full request and response shapes are in [docs/openapi.yaml](docs/openapi.yaml).

## Ownership and the public status page

Scheduled checks send repeated requests to a website, so they are only allowed
once the owner proves control of it. Manual checkups never need this. Either
works: a file at `/.well-known/devpulse-verification.txt` containing the project's
token, or a DNS TXT record on `_devpulse.<your-host>` with the value
`devpulse-verification=<token>`. The proof belongs to one hostname; pointing the
project at a different host clears it, turns the schedule off and unpublishes the
status page.

A verified site can publish a status page at `/status/<random id>`. Visitors see
the site's name and host, whether it is up, 24 hour, 7 day and 30 day uptime, and
past downtime. Scores, issues, URL paths, certificates and alert settings are
never shown. The page is not listed anywhere and is kept out of search engines;
only people with the link can open it, and unpublishing makes the link stop working.

## Scheduled monitoring and alerts

Each site can be checked every 5 minutes to once a day. The schedule runs inside
the API process and keeps its state in PostgreSQL, so nothing else (no Redis, no
worker) is needed. Several API instances can run at once without double checks.
A "down" message is sent after 2 failed checks in a row, a "recovered" message
when it comes back, and a certificate warning at 14 days before expiry. Webhook
addresses must be https and public. Set `MONITORING_ENABLED=false` to turn the
scheduler off on an instance.

## Safety

The server fetches addresses that users type in, so every request is restricted
to public websites. Localhost, private networks and cloud metadata addresses are
refused, the address is re-checked when the connection is made, redirects are
re-validated, and responses are size and time limited. Users only see their own
sites; administrators see all.

## Tests

```
npm test
```

The database tests need a reachable PostgreSQL configured in `.env`.

## Deploying

See [DEPLOY.md](DEPLOY.md): the API on Render, the web app on Vercel, the database on Neon. It also runs as a single service.
