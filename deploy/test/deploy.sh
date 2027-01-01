#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
mkdir -p "$fixture/bin" "$fixture/mock" "$fixture/state"
sed "s|/opt/gelion|$fixture|g; s|/run/lock/gelion.lock|$fixture/lock|g; s|export PATH=.*|export PATH=$fixture/mock:/usr/bin:/bin|" "$root/bin/common.sh" >"$fixture/bin/common.sh"
sed "s|/opt/gelion|$fixture|g" "$root/bin/deploy.sh" >"$fixture/bin/deploy.sh"
cat >"$fixture/mock/docker" <<'SH'
#!/usr/bin/env bash
echo "$*" >>docker.calls
if [[ $* == *'up -d'* && -f fail-update ]]; then rm fail-update; exit 1; fi
SH
cat >"$fixture/mock/curl" <<'SH'
#!/usr/bin/env bash
echo "$*" >>curl.calls
if [[ $* == *'127.0.0.1:5000/health/ready'* && -e fail-internal ]]; then exit 22; fi
if [[ $* == *'%{http_code}'* ]]; then
  if [[ -e public-open ]]; then printf 200; else printf 503; fi
fi
SH
printf '#!/bin/sh\nexit 0\n' >"$fixture/mock/logger"
chmod +x "$fixture/mock/"*
old=$(printf a%.0s {1..64})
new=$(printf b%.0s {1..64})
printf 'FRONTEND_IMAGE=ghcr.io/logos722/store-new@sha256:%s\nBACKEND_IMAGE=ghcr.io/logos722/store-new-backnode@sha256:%s\n' "$old" "$old" >"$fixture/images.env"
bash "$fixture/bin/deploy.sh" frontend "sha256:$new"
grep -q "FRONTEND_IMAGE=.*$new" "$fixture/images.env"
grep -q "BACKEND_IMAGE=.*$old" "$fixture/images.env"
grep -q "$old" "$fixture/state/frontend.previous"
touch "$fixture/fail-update"
if bash "$fixture/bin/deploy.sh" backend "sha256:$new"; then echo 'Expected update failure'; exit 1; fi
grep -q "BACKEND_IMAGE=.*$old" "$fixture/images.env"
if bash "$fixture/bin/deploy.sh" mongo "sha256:$new"; then exit 1; fi
if bash "$fixture/bin/deploy.sh" backend latest; then exit 1; fi
if grep -q ' down' "$fixture/docker.calls"; then exit 1; fi
touch "$fixture/maintenance"
count=$(wc -l <"$fixture/docker.calls")
if bash "$fixture/bin/deploy.sh" backend "sha256:$new"; then exit 1; fi
[[ $(wc -l <"$fixture/docker.calls") == "$count" ]]
maintenance_image=$(printf c%.0s {1..64})
bash "$fixture/bin/deploy.sh" frontend "sha256:$maintenance_image"
[[ -f $fixture/maintenance ]]
grep -q "FRONTEND_IMAGE=.*$maintenance_image" "$fixture/images.env"
grep -q '127.0.0.1:3000/health' "$fixture/curl.calls"
grep -q '127.0.0.1:5000/api/categories' "$fixture/curl.calls"
for failure in fail-internal public-open; do
  touch "$fixture/$failure"
  if bash "$fixture/bin/deploy.sh" frontend "sha256:$new"; then exit 1; fi
  [[ -f $fixture/maintenance ]]
  grep -q "FRONTEND_IMAGE=.*$maintenance_image" "$fixture/images.env"
  grep -q "BACKEND_IMAGE=.*$old" "$fixture/images.env"
  rm "$fixture/$failure"
done
echo 'Deploy success, maintenance frontend/internal health, backend block and rollback validation passed'
