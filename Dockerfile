FROM node:22-alpine AS base

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

FROM base AS dev

COPY . .
RUN mkdir -p /app/logs && chown -R node:node /app/logs

ENV NODE_ENV=development

USER node

EXPOSE 3000

CMD ["npm", "run", "dev"]

FROM base AS production

RUN npm prune --omit=dev

COPY src ./src
COPY drizzle ./drizzle
COPY drizzle.config.js ./

RUN mkdir -p /app/logs && chown -R node:node /app/logs

ENV NODE_ENV=production

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-3000}/health" || exit 1

CMD ["node", "src/index.js"]
