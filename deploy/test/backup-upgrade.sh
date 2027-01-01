#!/usr/bin/env bash
# Root in a disposable Linux filesystem fixture; no Docker/systemd/network effects.
set -Eeuo pipefail
[[ $EUID == 0 ]] || exit 77
root=$(cd "$(dirname "$0")/../.." && pwd)
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
mkdir "$fixture/mock"
cat >"$fixture/mock/systemctl" <<'SH'
#!/usr/bin/env bash
echo "$*" >>"$CASE/systemd.calls"
case "$1" in
  is-active) echo inactive; exit 3;;
  is-enabled) echo disabled; exit 1;;
  start)
    [[ $SCENARIO != backup-failure ]] || exit 1
    date -u +%s >"$CASE/host/state/backup-success";;
  show) echo success;;
  *) exit 99;;
esac
SH
cat >"$fixture/mock/docker" <<'SH'
#!/usr/bin/env bash
echo "$*" >>"$CASE/docker.calls"
if [[ $* == *'config --format json'* ]]; then
  if [[ $* == *'/payload/compose.yml'* ]]; then cat "$CASE/new.json"; else cat "$CASE/old.json"; fi
elif [[ $* == *'ps -q backend'* ]]; then echo fixture-backend
elif [[ $1 == inspect ]]; then echo sha256:fixture-image
elif [[ $* == *'up -d '* && $SCENARIO == restart-failure && ! -e $CASE/restart-failed ]]; then
  touch "$CASE/restart-failed"; exit 1
fi
SH
cat >"$fixture/mock/restic" <<'SH'
#!/usr/bin/env bash
if [[ $1 == snapshots ]]; then
  if [[ $* == *'--latest 1'* ]]; then
    printf '[{"id":"%s","time":"2026-12-31T22:00:00Z","paths":["/var/lib/gelion-backup-current"]}]\n' "$(printf b%.0s {1..64})"
  else echo '[]'; fi
elif [[ $1 == dump ]]; then
  echo '{"version":1,"collections":[{"name":"products","count":1}],"files":{"images":[],"xml":[],"uploads":[],"media":[]}}'
else exit 99; fi
SH
cat >"$fixture/mock/flock" <<'SH'
#!/usr/bin/env bash
if [[ $1 == -n ]]; then
  [[ $SCENARIO != missing-shared-lock ]] || exit 0
  exit 1
fi
exec /usr/bin/flock "$@"
SH
for utility in curl msmtp; do printf '#!/bin/sh\nexit 0\n' >"$fixture/mock/$utility"; done
chmod +x "$fixture/mock/"*
for scenario in success success-empty-bind stale incomplete-baseline incomplete-payload config-mismatch restart-failure backup-failure missing-shared-lock; do
  export CASE="$fixture/$scenario" SCENARIO="$scenario"
  mkdir -p "$CASE/host/bin" "$CASE/host/data/"{images,xml,uploads,media} "$CASE/host/state" "$CASE/stage" "$CASE/systemd"
  for file in common.sh backup.sh; do printf 'previous\n' >"$CASE/host/bin/$file"; done
  printf 'previous\n' >"$CASE/host/bin/notify.sh"
  printf 'previous\n' >"$CASE/host/compose.yml"
  for file in backup.env mongo.env images.env alert-email; do printf '# fixture\n' >"$CASE/host/$file"; done
  touch "$CASE/systemd/gelion-backup.service" "$CASE/systemd/gelion-backup.timer"
  for file in common.sh backup.sh prepare-storage.sh compose.yml; do printf 'new\n' >"$CASE/stage/$file"; done
  (cd "$CASE/stage" && sha256sum common.sh backup.sh prepare-storage.sh compose.yml >payload.sha256)
  python3 - "$root" "$CASE" "$fixture/mock" <<'PY'
import hashlib, json, pathlib, sys
root, case, mock = map(pathlib.Path, sys.argv[1:])
text = (root / 'deploy/bin/upgrade-backup.sh').read_text()
text = text.replace('/opt/gelion', str(case / 'host'))
text = text.replace('/run/lock/gelion.lock', str(case / 'host.lock'))
text = text.replace('/home/gelion-admin/ac24-backup-upgrade-*', str(case / 'stage'))
text = text.replace('/etc/systemd/system', str(case / 'systemd'))
text = text.replace('export PATH=/usr/sbin:', 'export PATH=' + str(mock) + ':/usr/sbin:')
(case / 'stage/upgrade-backup.sh').write_text(text)
paths = [case / 'host/bin' / name for name in ['common.sh', 'backup.sh', 'prepare-storage.sh', 'notify.sh']]
paths += [case / 'host/compose.yml', case / 'systemd/gelion-backup.service', case / 'systemd/gelion-backup.timer']
baseline = {str(path): hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else None for path in paths}
if case.name == 'incomplete-baseline':
    baseline.pop(str(case / 'host/bin/backup.sh'))
(case / 'stage/baseline.json').write_text(json.dumps(baseline))
if case.name == 'incomplete-payload':
    hashes = (case / 'stage/payload.sha256').read_text().splitlines()
    (case / 'stage/payload.sha256').write_text('\n'.join(hashes[:-1]) + '\n')
if case.name == 'stale':
    (case / 'host/bin/common.sh').write_text('changed')
old = {'services': {'backend': {'volumes': [], 'environment': {'FIXTURE': 'private'}}}}
new = json.loads(json.dumps(old))
new['services']['backend']['environment']['HOST_WRITER_LOCK'] = '/run/gelion/writers.lock'
new['services']['backend']['volumes'].append({'type': 'bind', 'source': str(case / 'host/coordination/writers.lock'),
    'target': '/run/gelion/writers.lock', 'bind': {'create_host_path': False}})
if case.name == 'config-mismatch':
    new['services']['backend']['ports'] = ['5000:5000']
if case.name == 'success-empty-bind':
    new['services']['backend']['volumes'][0]['bind'] = {}
(case / 'old.json').write_text(json.dumps(old))
(case / 'new.json').write_text(json.dumps(new))
PY
  if bash "$CASE/stage/upgrade-backup.sh" >"$CASE/report" 2>&1; then
    [[ $scenario == success || $scenario == success-empty-bind ]]
    grep -q 'New full snapshot:' "$CASE/report"
    grep -q 'phase=completed exit=0' "$CASE/report"
    [[ $(cat "$CASE/host/bin/backup.sh") == new && ! -e $CASE/host/maintenance ]]
  else
    [[ $scenario != success && $scenario != success-empty-bind ]]
    if [[ $scenario == restart-failure || $scenario == missing-shared-lock ]]; then
      [[ $(cat "$CASE/host/compose.yml") == previous && ! -e $CASE/host/maintenance ]]
      [[ ! -e $CASE/host/bin/prepare-storage.sh ]]
      grep -q 'Previous backend configuration restored' "$CASE/report"
    elif [[ $scenario == backup-failure ]]; then
      [[ $(cat "$CASE/host/bin/backup.sh") == new ]]
    else
      [[ $(cat "$CASE/host/compose.yml") == previous && ! -e $CASE/host/coordination ]]
    fi
  fi
  if [[ -e $CASE/systemd.calls ]] && grep -Eq '^(enable|disable|stop)( |$)' "$CASE/systemd.calls"; then exit 1; fi
  if grep -q FIXTURE "$CASE/report"; then exit 1; fi
done
echo 'Backup rollout: baseline/config guards, unchanged image, rollback and first-backup failure isolation passed'
