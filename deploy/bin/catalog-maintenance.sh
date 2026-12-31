#!/usr/bin/env bash
source /opt/gelion/bin/common.sh
[[ $# == 2 && $1 == cleanup && ( $2 == --dry-run || $2 == --execute ) ]] || exit 64
# A reviewed dry run is recommended; every deletion also requires a fresh backup.
if [[ $2 == --execute ]]; then /opt/gelion/bin/backup.sh; fi
lock
[[ ! -e maintenance ]] || { echo 'Existing maintenance requires operator review' >&2; exit 65; }
stopped=0
writer_locked=0
cleanup() {
  result=$?
  trap - EXIT
  if [[ $writer_locked == 1 ]]; then writers_unlock; fi
  if [[ $stopped == 1 ]]; then
    if compose start --wait --wait-timeout 120 backend; then rm -f maintenance; else result=1; fi
  fi
  exit "$result"
}
trap cleanup EXIT
touch maintenance
stopped=1
compose stop -t 30 backend
writers_lock
writer_locked=1
compose run --rm --no-deps --entrypoint node -e CATALOG_OFFLINE_MAINTENANCE=true \
  backend scripts/catalog-maintenance.cjs cleanup "$2"
