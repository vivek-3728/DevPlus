# Deploying DevPulse: Render (API), Vercel (web app), Neon (database)

Three pieces, set up in this order because each needs the address of the one before.

```
Browser ──> Vercel (the pages in public/) ──calls──> Render (API, scheduler) ──> Neon (PostgreSQL)
```

Free plans change over time, so check each host's current limits before relying on them.

## 1. Database: Neon

1. Create a project at neon.tech and pick the region nearest your Render region.
2. Copy the **connection string** (it starts with `postgresql://` and ends with `?sslmode=require`).
3. Keep it private. It contains the database password.

Render's own free PostgreSQL is deleted after a trial period, which is why Neon is the better fit for a project you want to keep running. Any PostgreSQL works if you prefer another.

## 2. API: Render

1. Push the repository to GitHub.
2. In Render choose **New, Blueprint**, select the repository, and it reads `render.yaml`.
3. When asked, enter:
   - `DATABASE_URL`: the Neon connection string.
   - `CORS_ALLOWED_ORIGINS`: leave a placeholder for now. You set it in step 4, once Vercel gives you an address.
   - `JWT_SECRET` is generated for you.
4. Deploy. The service runs the migrations, then starts. Open `https://<your-service>.onrender.com/health`. It should answer `ok`.

## 3. Web app: Vercel

1. In Vercel choose **Add New, Project** and import the same repository. Leave the framework as **Other**. `vercel.json` already sets the build and the `public` output folder.
2. Add one environment variable: `DEVPULSE_API_ORIGIN` = your Render address, for example `https://devpulse-api.onrender.com` (no path, no trailing slash).
3. Deploy and note the address Vercel gives you, for example `https://devpulse-web.vercel.app`.

## 4. Connect them

Back in Render, set `CORS_ALLOWED_ORIGINS` to the exact Vercel address (`https://devpulse-web.vercel.app`, no trailing slash) and let the service redeploy. Until you do, the browser will refuse the API's answers. Add every address that should be allowed, separated by commas, for example a custom domain later.

Then open the Vercel address, create an account and add a site.

## Settings reference

| Variable | Where | Notes |
|---|---|---|
| `DATABASE_URL` | Render | Neon connection string |
| `DB_SSL` | Render | `true` (set by `render.yaml`) |
| `JWT_SECRET` | Render | Generated. Changing it logs everyone out |
| `CORS_ALLOWED_ORIGINS` | Render | The Vercel address(es) |
| `TRUST_PROXY_HOPS` | Render | `1` (set by `render.yaml`) so rate limits see real visitor addresses |
| `MONITORING_ENABLED` | Render | Leave unset to run scheduled checks. `false` turns the scheduler off |
| `REDIS_URL` | Render | Optional. Enables caching and the analytics queue |
| `DEVPULSE_API_ORIGIN` | Vercel | The Render address |

Never commit `.env`. It is already ignored by git.

## Things to know

- **Free Render services sleep when idle**, so the first visit after a quiet spell takes about a minute, and scheduled checks and alerts pause while it sleeps. For monitoring that must not miss a failure, use a plan that stays awake.
- Tokens last one hour by default (`JWT_EXPIRES_IN`). The web app returns users to the login page when one expires.
- The SDK sends to your **Render** address (`https://<service>.onrender.com`), not the Vercel one.
- Public status pages open at your Vercel address, `/status/<id>`.
- Everything on one server also works: skip Vercel and open the Render address, which serves the pages itself (`config.js` stays empty, no CORS setting needed).
- The security headers on the Vercel pages come from `vercel.json`. Its `connect-src` allows `*.onrender.com`. If you move the API to another host, edit that line.
- To run the whole stack on your own machine instead, see `DOCKER.md`.
