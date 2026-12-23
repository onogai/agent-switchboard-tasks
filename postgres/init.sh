#!/bin/bash
set -euo pipefail
umask 077
password="$(cat /run/secrets/pgpassword)"
[[ "$password" =~ ^[A-Za-z0-9_-]{64}$ ]] || { echo 'Invalid Tasks database credential' >&2; exit 1; }
# No secret-bearing argv, environment or SQL diagnostics. The temporary server
# is socket-only. The final HBA permits only the application over TCP.
if ! {
    printf "SET password_encryption = 'scram-sha-256';\n"
    printf "ALTER ROLE postgres PASSWORD NULL;\n"
    printf "CREATE ROLE tasks LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD NULL;\n"
    printf "CREATE DATABASE tasks OWNER tasks;\n"
    printf "REVOKE CONNECT,TEMP ON DATABASE postgres,template0,template1 FROM PUBLIC;\n"
    printf "REVOKE CONNECT,TEMP ON DATABASE tasks FROM PUBLIC;\n"
} | psql -X -w -q -v ON_ERROR_STOP=1 -U postgres -d postgres >/dev/null 2>&1; then
    echo 'Tasks PostgreSQL role/database initialization failed' >&2
    exit 1
fi
# psql's password command sends an encrypted SCRAM verifier, not plaintext SQL.
if ! printf '%s\n%s\n' "$password" "$password" |
    psql -X -w -q -v ON_ERROR_STOP=1 -U postgres -d postgres -c '\password tasks' >/dev/null 2>&1; then
    echo 'Tasks PostgreSQL application credential initialization failed' >&2
    exit 1
fi
# Outside PGDATA, but inside the single retained PostgreSQL bind. The last
# successful bootstrap operation publishes the completion marker.
printf '17\n' > /var/lib/postgresql/data/.initialized
