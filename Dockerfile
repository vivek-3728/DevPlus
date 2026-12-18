# syntax=docker/dockerfile:1

# Node 24 is an active LTS release. The slim Debian variant keeps the runtime
# smaller than the full development image while retaining familiar glibc behavior.
FROM node:24-bookworm-slim AS production-dependencies

WORKDIR /app

# Copy dependency manifests first. Docker can reuse the npm layer until either
# manifest changes, even when application source files change frequently.
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:24-bookworm-slim AS runtime

ENV NODE_ENV=production \
    PORT=5000

WORKDIR /app

COPY --from=production-dependencies --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node migrations ./migrations
COPY --chown=node:node public ./public

# The official Node image provides this unprivileged user. Running the API as
# node limits the damage a compromised process could do inside the container.
USER node

# EXPOSE documents the default container port; PORT can still be changed when
# using docker run. Compose deliberately keeps the container port at 5000.
EXPOSE 5000

# This image-level probe checks process liveness only. Compose overrides the API
# probe with /ready when it needs to know whether PostgreSQL can serve traffic.
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD ["node", "-e", "const port=process.env.PORT||5000;fetch(`http://127.0.0.1:${port}/health`).then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]

# Docker sends SIGTERM on stop. DevPulse already handles it and closes HTTP,
# Socket.IO, BullMQ, Redis, and PostgreSQL within the configured grace period.
STOPSIGNAL SIGTERM
CMD ["node", "src/server.js"]
