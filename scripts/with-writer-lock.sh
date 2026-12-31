#!/bin/sh
set -eu
# Never replace the host inode. Exec keeps the descriptor open through shutdown.
if [ -n "${HOST_WRITER_LOCK:-}" ]; then
  test -f "$HOST_WRITER_LOCK"
  exec flock --shared --no-fork "$HOST_WRITER_LOCK" "$@"
fi
exec "$@"
