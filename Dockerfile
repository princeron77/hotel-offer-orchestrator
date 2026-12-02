# syntax=docker/dockerfile:1

# why Debian (bookworm) and not Alpine: the Temporal worker ships a native Rust core, built
# against glibc. Alpine uses musl.
FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM deps AS build
COPY tsconfig.json ./
COPY src ./src
COPY test ./test
RUN npm run build

# Test image: dev dependencies + compiled tests. Used by the `test` service in docker-compose.
FROM build AS test
ENV NODE_ENV=test
CMD ["npm", "run", "test:all"]

# Runtime image: production dependencies + compiled app only. Runs the API or the worker.
FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist/src ./dist/src
USER node
EXPOSE 3000
CMD ["node", "dist/src/main.api.js"]
