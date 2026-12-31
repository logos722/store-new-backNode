#!/usr/bin/env bash
# Read-only production export for AC-23. Does not stop services or run migration.
set -Eeuo pipefail
umask 077
[[ $# == 2 && $EUID == 0 && ${SUDO_UID:-0} != 0 ]] || exit 64
script=$(realpath -e -- "$1")
target=$(realpath -m -- "$2")
[[ -f $script && ! -L $1 && $target == "$(dirname "$script")/catalog.ndjson" && ! -e $target && ! -L $target ]] || exit 65
# Execute the exact reviewed exporter, even if a staging file changes between
# the operator's checksum check and this invocation. Keep the private copy open
# only to root and compare its bytes, not a mutable pathname.
expected_sha256=d9205ac3e77100ec6868f2570cf44beab6d0c94f3d891de8ab050b868438c7e9
verified=$(mktemp)
partial=''
cleanup() {
  rm -f -- "$verified"
  if [[ -n $partial ]]; then rm -f -- "$partial"; fi
}
trap cleanup EXIT
cat -- "$script" >"$verified"
actual_sha256=$(sha256sum -- "$verified")
[[ ${actual_sha256%% *} == "$expected_sha256" ]] || { echo 'Unreviewed exporter bytes' >&2; exit 65; }
exec 9>/run/lock/gelion.lock
flock -w 60 9
cd /opt/gelion
[[ ! -e maintenance ]] || exit 65
container=$(docker compose --env-file images.env -f compose.yml ps -q backend)
[[ $container =~ ^[a-f0-9]{12,64}$ ]]
partial=$(mktemp "${target}.partial.XXXXXX")
docker exec -i "$container" node <"$verified" >"$partial"
test -s "$partial"
chown "$SUDO_UID:${SUDO_GID:?}" "$partial"
mv -T -- "$partial" "$target"
docker inspect --format 'Backend image: {{.Config.Image}}; image ID: {{.Image}}' "$container"
sha256sum -- "$target"
echo 'Read-only catalog export completed; production data and services unchanged'
