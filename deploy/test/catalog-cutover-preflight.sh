#!/usr/bin/env bash
# Confined Linux mocks for read-only operator wrapper; never contacts Docker/VPS.
set -Eeuo pipefail
[[ $EUID == 0 ]] || exit 77
root=$(cd "$(dirname "$0")/../.." && pwd)
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
mkdir "$fixture/mock"
cat >"$fixture/mock/systemctl" <<'SH'
#!/usr/bin/env bash
if [[ $1 == is-active ]]; then
  if [[ $SCENARIO == timer-inactive ]]; then echo inactive; exit 3; fi
  echo active
elif [[ $1 == is-enabled ]]; then echo enabled
elif [[ $1 == show ]]; then echo success
else exit 99; fi
SH
cat >"$fixture/mock/docker" <<'SH'
#!/usr/bin/env bash
echo "$*" >>"$CASE/docker.calls"
if [[ $* == *'ps -q backend'* ]]; then printf '%064d\n' 0
elif [[ $1 == exec ]]; then
  cat >"$CASE/received.cjs"
  if [[ $SCENARIO == probe-error ]]; then echo 'PRIVATE_DRIVER_ERROR' >&2; exit 1; fi
  echo '{"preflight":"passed","sourceUnchanged":true,"products":556}'
elif [[ $1 == inspect ]]; then echo 'Backend image: fixture-pinned'
else exit 99; fi
SH
printf '#!/bin/sh\nexit 0\n' >"$fixture/mock/curl"
chmod +x "$fixture/mock/"*
for scenario in success timer-inactive stale-backup changed-plan changed-probe probe-error; do
  export CASE="$fixture/$scenario" SCENARIO="$scenario"
  mkdir -p "$CASE/host/state" "$CASE/stage"
  printf 'production-sentinel\n' >"$CASE/host/production"
  date -u +%s >"$CASE/host/state/backup-success"
  if [[ $scenario == stale-backup ]]; then echo 0 >"$CASE/host/state/backup-success"; fi
  python3 - "$root" "$CASE" "$fixture/mock" <<'PY'
import hashlib, pathlib, sys
root, case, mock = map(pathlib.Path, sys.argv[1:])
plan = b'{"fixture":"SENSITIVE_PLAN"}\n'
(case / 'stage/plan.json').write_bytes(plan)
(case / 'stage/catalog-cutover-probe.cjs').write_bytes((root / 'deploy/checks/catalog-cutover-probe.cjs').read_bytes())
text = (root / 'deploy/bin/prepare-catalog-cutover.sh').read_text()
text = text.replace('/opt/gelion', str(case / 'host'))
text = text.replace('/run/lock/gelion.lock', str(case / 'lock'))
text = text.replace('/home/gelion-admin/ac24-cutover-preflight-*', str(case / 'stage'))
text = text.replace('export PATH=/usr/sbin:', 'export PATH=' + str(mock) + ':/usr/sbin:')
text = text.replace('expected_plan=23289a8e14764b2a692d2a29d541bd7ec02eda189ac266fc741d64744631697d',
                    'expected_plan=' + hashlib.sha256(plan).hexdigest())
(case / 'stage/prepare-catalog-cutover.sh').write_text(text)
if case.name == 'changed-plan':
    (case / 'stage/plan.json').write_text('{}')
if case.name == 'changed-probe':
    (case / 'stage/catalog-cutover-probe.cjs').write_text('throw new Error("unreviewed")')
PY
  if bash "$CASE/stage/prepare-catalog-cutover.sh" >"$CASE/report" 2>&1; then
    [[ $scenario == success ]]
    grep -q 'sourceUnchanged.*true' "$CASE/report"
    [[ -s $CASE/received.cjs ]]
  else
    [[ $scenario != success ]]
    if [[ $scenario != probe-error && -e $CASE/docker.calls ]]; then exit 1; fi
  fi
  if grep -Eq 'PRIVATE_DRIVER_ERROR|SENSITIVE_PLAN' "$CASE/report"; then exit 1; fi
  if [[ -e $CASE/docker.calls ]] && grep -Eq '(^| )(stop|start|up|run|cp|create)( |$)' "$CASE/docker.calls"; then exit 1; fi
  [[ $(cat "$CASE/host/production") == production-sentinel ]]
done
echo 'Read-only cutover wrapper: reviewed bytes, backup/timer guards and private error handling passed'
