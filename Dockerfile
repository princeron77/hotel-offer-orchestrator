# syntax=docker/dockerfile:1

# why Debian (bookworm) and not Alpine: the Temporal worker ships a native Rust core, built
# against glibc. Alpine uses musl.
FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# why: the npm cache survives between builds, so a rebuild does not download ~300 MB again.
RUN --mount=type=cache,target=/root/.npm npm ci --prefer-offline --no-audit --no-fund

FROM deps AS build
COPY tsconfig.json ./
COPY src ./src
COPY test ./test
RUN npm run build

# Production dependencies only, derived from the install above instead of a second download.
# The Temporal core package ships native binaries for five platforms (~150 MB); keep only the
# one for this image's architecture.
FROM deps AS prod-deps
RUN npm prune --omit=dev --no-audit --no-fund \
 && find node_modules/@temporalio/core-bridge/releases -mindepth 1 -maxdepth 1 \
      ! -name "$(uname -m)-unknown-linux-gnu" -exec rm -rf {} +

# Test image: dev dependencies + compiled tests. Used by the `test` service in docker-compose.
FROM build AS test
ENV NODE_ENV=test
CMD ["npm", "run", "test:all"]

# Runtime image: production dependencies + compiled app only. Runs the API or the worker.
FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist/src ./dist/src
USER node
EXPOSE 3000
CMD ["node", "dist/src/main.api.js"]
