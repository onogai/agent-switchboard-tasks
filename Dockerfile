FROM node:22.16.0-bookworm-slim
WORKDIR /app
COPY --chmod=0644 package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --chmod=0644 server.mjs smoke.mjs executor.mjs executor-control.mjs executor-smoke.mjs db-config.mjs runtime-gate.mjs queue-control.mjs gate-smoke.mjs availability-smoke.mjs runner-gate-smoke.mjs outage-job-smoke.mjs ./
COPY --chmod=0644 tests/schema-upgrade.mjs tests/ack-proxy.mjs tests/ack-smoke.mjs tests/external-worker.mjs ./tests/
RUN chmod 0755 /app /app/tests
USER 10001:10001
EXPOSE 8776
CMD ["node","server.mjs"]
