FROM node:22.16.0-bookworm-slim AS build
WORKDIR /src
COPY --chmod=0644 package.json package-lock.json tsconfig.json ./
RUN npm ci --include=dev --no-audit --no-fund
COPY --chmod=0644 *.ts ./
COPY --chmod=0644 tests/*.ts tests/mcp-catalog.json ./tests/
COPY --chmod=0644 examples/chollometro-hot.json ./examples/
RUN npm run build

FROM node:22.16.0-bookworm-slim AS runtime-base
WORKDIR /app
COPY --chmod=0644 package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --from=build --chmod=0644 /src/dist/server.js /src/dist/usage-storage.js /src/dist/job-artifacts.js /src/dist/contracts.js /src/dist/db-config.js /src/dist/claim-gate.js /src/dist/definition.js /src/dist/codex-tool-overrides.js /src/dist/executor-control.js /src/dist/schedule-control.js /src/dist/job-query.js /src/dist/operator-api.js ./
COPY --chmod=0644 ui/ /app/ui/
RUN chmod 0755 /app /app/ui
USER 10001:10001
EXPOSE 8776
CMD ["node","server.js"]

FROM runtime-base AS test
COPY --from=build --chmod=0644 /src/examples/chollometro-hot.json ./tests/chollometro-hot.json
COPY --from=build --chmod=0644 /src/dist/tests/usage-smoke.js /src/dist/tests/mcp-catalog.json /src/dist/tests/task-smoke.js /src/dist/tests/operator-smoke.js ./tests/
USER root
RUN chmod 0755 /app/tests
USER 10001:10001

FROM runtime-base AS runtime
