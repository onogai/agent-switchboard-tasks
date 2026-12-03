FROM node:22.16.0-bookworm-slim AS build
WORKDIR /src
COPY --chmod=0644 package.json package-lock.json tsconfig.json ./
RUN npm ci --include=dev --no-audit --no-fund
COPY --chmod=0644 *.ts result.schema.json ./
COPY --chmod=0644 tests/*.ts tests/mcp-catalog.json ./tests/
RUN npm run build

FROM node:22.16.0-bookworm-slim AS runtime-base
WORKDIR /app
COPY --chmod=0644 package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --from=build --chmod=0644 /src/dist/server.js /src/dist/job-artifacts.js /src/dist/contracts.js /src/dist/db-config.js /src/dist/runtime-gate.js /src/dist/queue-control.js /src/dist/multi-step-definition.js /src/dist/multi-step-execution.js /src/dist/multi-step-worker.js /src/dist/multi-step-control.js ./
RUN chmod 0755 /app
USER 10001:10001
EXPOSE 8776
CMD ["node","server.js"]

FROM runtime-base AS test
COPY --from=build --chmod=0644 /src/dist/*-smoke.js /src/dist/smoke.js ./
COPY --from=build --chmod=0644 /src/dist/tests/schema-upgrade.js /src/dist/tests/ack-smoke.js /src/dist/tests/external-worker.js /src/dist/tests/mcp-catalog.json /src/dist/tests/multi-step-smoke.js ./tests/
USER root
RUN chmod 0755 /app/tests
USER 10001:10001

FROM runtime-base AS runtime
