#!/bin/sh
set -eu
umask 077
: "${PGDATA:?}"
# initdb needs a passwd entry for the installer-selected numeric UID.
if ! getent passwd "$(id -u)" >/dev/null; then
  cp /etc/passwd /tmp/tasks2-passwd
  printf 'tasks2:x:%s:%s:Tasks2:/tmp:/bin/sh\n' "$(id -u)" "$(id -g)" >> /tmp/tasks2-passwd
  export NSS_WRAPPER_PASSWD=/tmp/tasks2-passwd NSS_WRAPPER_GROUP=/etc/group
  export LD_PRELOAD="$(find /usr/lib -name libnss_wrapper.so -print -quit)"
  test -n "$LD_PRELOAD"
fi
mkdir -p "$PGDATA"
chmod 0700 "$PGDATA"
if [ ! -s "$PGDATA/PG_VERSION" ]; then
  # Do not erase a partially initialized or unknown data directory.
  initdb -D "$PGDATA" --username=tasks2 --pwfile=/run/secrets/pgpassword --auth-local=trust --auth-host=scram-sha-256
fi
exec postgres -D "$PGDATA" -c listen_addresses='*' -c unix_socket_directories=/tmp -c password_encryption=scram-sha-256
