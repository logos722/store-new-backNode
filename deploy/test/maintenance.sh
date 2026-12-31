#!/usr/bin/env bash
# Real Linux flock and SIGTERM; Docker/restic are confined fixture adapters.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
fixture=$(mktemp -d)
worker=''
cleanup() { if [[ -n $worker ]]; then kill "$worker" 2>/dev/null || true; fi; rm -rf -- "$fixture"; }
trap cleanup EXIT
mkdir -p "$fixture/host/bin" "$fixture/host/data/"{images,xml,uploads,media} "$fixture/host/state" "$fixture/host/coordination" "$fixture/mock" "$fixture/current"
for script in common backup deploy catalog-maintenance; do
  sed "s|/opt/gelion|$fixture/host|g; s|/run/lock/gelion.lock|$fixture/lock|g; s|/var/lib/gelion-backup-current|$fixture/current|g; s|/var/lib/gelion-backup|$fixture/stage|g; s|export PATH=.*|export PATH=$fixture/mock:/usr/bin:/bin|" "$root/deploy/bin/$script.sh" >"$fixture/host/bin/$script.sh"
done
: >"$fixture/host/coordination/writers.lock"
: >"$fixture/host/backup.env"
for name in images xml uploads media; do echo "$name" >"$fixture/host/data/$name/fixture"; done
old=$(printf a%.0s {1..64})
new=$(printf b%.0s {1..64})
printf 'FRONTEND_IMAGE=ghcr.io/logos722/store-new@sha256:%s\nBACKEND_IMAGE=ghcr.io/logos722/store-new-backnode@sha256:%s\n' "$old" "$old" >"$fixture/host/images.env"
cat >"$fixture/worker.sh" <<'SH'
#!/usr/bin/env bash
trap 'sleep 0.3; touch worker-drained; exit 0' TERM
echo $$ >backend.pid
touch worker-running
while :; do sleep 0.05; done
SH
cat >"$fixture/mock/docker" <<'SH'
#!/usr/bin/env bash
echo "$*" >>docker.calls
if [[ $* == *'currentOp().fsyncLock'* ]]; then echo false; fi
if [[ $* == *'stop -t 30 backend'* ]] && kill -0 "$(cat backend.pid)" 2>/dev/null; then kill -TERM "$(cat backend.pid)"; fi
if [[ $* == *'mongodump '* || $* == *'catalog-maintenance.cjs manifest'* ]]; then
  [[ -f worker-drained ]] || exit 91
  # Must be held exclusively by backup, not merely absent from the worker.
  if flock -n -s coordination/writers.lock true; then exit 92; fi
  echo fixture
fi
if [[ $* == *'start --wait'* && -f fail-start ]]; then exit 93; fi
SH
cat >"$fixture/mock/restic" <<'SH'
#!/usr/bin/env bash
if [[ $1 == backup ]]; then
  touch backup-entered
  while [[ ! -e backup-release ]]; do sleep 0.05; done
fi
SH
for utility in curl logger; do printf '#!/bin/sh\nexit 0\n' >"$fixture/mock/$utility"; done
chmod +x "$fixture/mock/"* "$fixture/host/bin/"*
cd "$fixture/host"
HOST_WRITER_LOCK="$fixture/host/coordination/writers.lock" sh "$root/scripts/with-writer-lock.sh" bash "$fixture/worker.sh" &
worker=$!
for _ in {1..100}; do [[ -e worker-running ]] && break; sleep 0.05; done
[[ -f worker-running ]]
if flock -n -x coordination/writers.lock true; then echo 'Worker is not holding shared lock'; exit 1; fi
bash bin/backup.sh &
backup=$!
for _ in {1..100}; do [[ -e backup-entered ]] && break; sleep 0.05; done
[[ -f backup-entered && -f worker-drained ]]
wait "$worker"
worker=''
bash bin/deploy.sh backend "sha256:$new" &
deploy=$!
sleep 0.2
grep -q "BACKEND_IMAGE=.*$old" images.env
for name in images xml uploads media; do tar -tzf "$fixture/current/files.tar.gz" | grep -q "^$name/fixture$"; done
touch backup-release
wait "$backup"
wait "$deploy"
grep -q "BACKEND_IMAGE=.*$new" images.env
[[ -s state/backup-success && ! -e maintenance ]]
# A failed restart must leave Nginx maintenance in place.
touch fail-start
if bash bin/catalog-maintenance.sh cleanup --dry-run; then exit 1; fi
[[ -f maintenance ]]
calls=$(wc -l <docker.calls)
if bash "$root/deploy/bin/import.sh" --replace-catalog; then exit 1; fi
[[ $(wc -l <docker.calls) == "$calls" ]]
echo 'Shared writer lock, graceful drain, backup/deploy exclusion, four file roots and failure maintenance passed'
