#!/usr/bin/env bash
source /opt/gelion/bin/common.sh
lock
[[ ! -e maintenance ]] || { echo 'Existing maintenance requires operator review' >&2; exit 65; }
set -a
source /opt/gelion/backup.env
set +a
stage=$(mktemp -d /var/lib/gelion-backup.XXXXXX)
stopped=0
writer_locked=0
mongo_locked=0
resume_allowed=1
mongo_eval() {
  # shellcheck disable=SC2016 # Credentials expand only inside Mongo.
  compose exec -T mongo sh -c 'exec mongosh --quiet --host 127.0.0.1 --username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --eval "$1"' sh "$1"
}
unlock_mongo() {
  if [[ $mongo_locked == 1 ]]; then
    mongo_eval 'db.fsyncUnlock()' >/dev/null || return 1
    mongo_locked=0
  fi
}
cleanup() {
  result=$?
  trap - EXIT
  if ! unlock_mongo; then
    echo 'Mongo unlock failed; maintenance retained, operator intervention required' >&2
    result=1
  fi
  if [[ $writer_locked == 1 ]]; then writers_unlock; fi
  if [[ $stopped == 1 && $mongo_locked == 0 && $resume_allowed == 1 ]]; then
    if compose start --wait --wait-timeout 120 backend; then rm -f maintenance; else result=1; fi
  fi
  rm -rf -- "$stage"
  rm -f /var/lib/gelion-backup-current/*
  exit "$result"
}
trap cleanup EXIT
touch maintenance
stopped=1
compose stop -t 30 backend
writers_lock
writer_locked=1
# TTL is also a writer, independent of the app. fsyncLock drains current writes
# and freezes all collections while allowing mongodump and manifest reads.
already_locked=$(mongo_eval 'print(Boolean(db.currentOp().fsyncLock))')
if [[ $already_locked != false ]]; then resume_allowed=0; exit 65; fi
mongo_locked=1
mongo_eval 'db.fsyncLock()' >/dev/null
# All application writes are stopped; credentials stay inside the Mongo container.
# shellcheck disable=SC2016 # Variables expand inside the container, not on the host.
compose exec -T mongo sh -c 'exec mongodump --host 127.0.0.1 --username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --db gelion --archive --gzip' >"$stage/mongo.archive.gz"
compose run --rm --no-deps --entrypoint node backend scripts/catalog-maintenance.cjs manifest >"$stage/manifest.json"
tar -C /opt/gelion/data -czf "$stage/files.tar.gz" images xml uploads media
cp images.env "$stage/images.env"
unlock_mongo
writers_unlock
writer_locked=0
compose start --wait --wait-timeout 120 backend
stopped=0
rm -f maintenance
# Keep a fixed path in restic so daily runs share one retention group.
mkdir -p /var/lib/gelion-backup-current
install -m 600 "$stage/"* /var/lib/gelion-backup-current/
restic backup --tag gelion /var/lib/gelion-backup-current
restic forget --tag gelion --group-by host,paths --keep-daily 14 --keep-weekly 8 --prune
restic check
date -u +%s >/opt/gelion/state/backup-success
rm -f /var/lib/gelion-backup-current/*
