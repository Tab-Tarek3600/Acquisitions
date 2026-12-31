# syntax=docker/dockerfile:1
#
# Acquisitions API — multi-target image, one image for both Neon setups:
#
#   docker build --target dev        .  # dev stack, used with docker-compose.yml / .dev.yml
#   docker build --target production .  # slim runtime, Neon Cloud only (docker-compose.prod.yml)
#
# Select the target with `build.target` in the Compose files. Which Neon
# database the container talks to is decided at RUNTIME by DATABASE_URL (+
# NODE_ENV) — see README, "How DATABASE_URL switches dev ↔ prod".

ARG NODE_VERSION=22
ARG NODE_IMAGE=node:${NODE_VERSION}-alpine

# ---------------------------------------------------------------------------
# Dependency layers (throwaway): carry the toolchain needed to *build* native
# modules. bcrypt ships musl prebuilds, so this is only insurance for platforms
# without one. Neither layer ends up in the runtime images.
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS deps
RUN apk add --no-cache python3 make g++ libc6-compat
# WORKDIR creates /app as root; --chown on COPY only fixes the copied files, so the
# directory itself has to be handed to the node user or `npm ci` cannot create
# /app/node_modules (EACCES).
RUN mkdir -p /app && chown node:node /app
WORKDIR /app
ENV NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false NPM_CONFIG_AUDIT=false
COPY --chown=node:node package.json package-lock.json ./
USER node
RUN npm ci

FROM ${NODE_IMAGE} AS prod-deps
RUN apk add --no-cache python3 make g++ libc6-compat
RUN mkdir -p /app && chown node:node /app
WORKDIR /app
ENV NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false NPM_CONFIG_AUDIT=false
COPY --chown=node:node package.json package-lock.json ./
USER node
RUN npm ci --omit=dev

# ---------------------------------------------------------------------------
# dev: full dependencies (drizzle-kit, eslint, …), code bind-mounted at runtime.
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS dev
ENV NODE_ENV=development \
    PORT=3000 \
    HOST=0.0.0.0 \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false
WORKDIR /app
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json package-lock.json drizzle.config.js ./
COPY --chown=node:node src ./src
COPY --chown=node:node ./drizzle ./drizzle
COPY --chown=node:node scripts ./scripts
# /app itself is root-owned (WORKDIR); give the whole tree to the runtime user so
# npm/node can write logs and scratch files.
RUN mkdir -p logs && chown -R node:node /app
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=5 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-3000}/health" >/dev/null || exit 1
CMD ["npm", "run", "dev"]

# ---------------------------------------------------------------------------
# production: runtime dependencies only, no dev tooling, no Neon Local.
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS production
ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false
WORKDIR /app
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node drizzle ./drizzle
COPY --chown=node:node scripts ./scripts
# /app itself is root-owned (WORKDIR); give the whole tree to the runtime user so
# npm/node can write logs and scratch files.
RUN mkdir -p logs && chown -R node:node /app
USER node
EXPOSE 3000
# `wget` comes from busybox in the alpine base image.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-3000}/health" >/dev/null || exit 1
# All configuration (DATABASE_URL, JWT_SECRET, ARCJET_KEY, …) is injected as
# environment variables — nothing is baked into this layer.
CMD ["node", "src/index.js"]
