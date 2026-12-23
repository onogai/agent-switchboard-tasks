FROM node:22.16.0-bookworm-slim AS build
WORKDIR /src
COPY --chmod=0644 package.json package-lock.json tsconfig.json ./
RUN npm ci --include=dev --no-audit --no-fund
COPY src/ ./src/
COPY --chmod=0644 tests/*.ts tests/mcp-catalog.json ./tests/
COPY --chmod=0644 scripts/package-runtime.mjs scripts/emit-entrypoints.mjs ./scripts/
RUN npm run build && node scripts/package-runtime.mjs api

FROM node:22.16.0-bookworm-slim AS runtime-base
WORKDIR /app
COPY --chmod=0644 package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --from=build /src/runtime-dist/api/ ./
COPY --chmod=0644 ui/ /app/ui/
RUN chmod 0755 /app /app/ui
USER 10001:10001
EXPOSE 8776
CMD ["node","server.js"]

FROM runtime-base AS test
COPY --from=build --chmod=0644 /src/dist/tests/usage-smoke.js /src/dist/tests/usage-analytics-smoke.js /src/dist/tests/mcp-catalog.json /src/dist/tests/task-smoke.js /src/dist/tests/operator-smoke.js ./tests/
USER root
RUN chmod 0755 /app/tests
USER 10001:10001

FROM runtime-base AS runtime
