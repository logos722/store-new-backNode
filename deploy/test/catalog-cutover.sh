#!/usr/bin/env bash
# Root in a disposable Linux fixture. Real flock, mocked Docker/systemd/restic.
set -Eeuo pipefail
[[ $EUID == 0 ]] || exit 77
root=$(cd "$(dirname "$0")/../.." && pwd)
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
mkdir "$fixture/mock"
cat >"$fixture/mock/systemctl" <<'SH'
#!/usr/bin/env bash
if [[ $1 == is-active ]]; then echo active
elif [[ $1 == is-enabled ]]; then echo enabled
elif [[ $1 == show ]]; then echo success
elif [[ $1 == start ]]; then
  flock -n -x "$CASE/host.lock" true || exit 91
  [[ $SCENARIO != backup-failure ]] || exit 1
  date -u +%s >"$CASE/host/state/backup-success"
else exit 99; fi
SH
cat >"$fixture/mock/restic" <<'SH'
#!/usr/bin/env bash
if [[ $1 == dump ]]; then
  echo '{"version":1,"files":{"images":[],"xml":[],"uploads":[],"media":[]},"collections":[{"name":"products","count":556}]}'
else
  printf '[{"id":"%s","time":"%s","paths":["/var/lib/gelion-backup-current"]}]\n' "$(printf b%.0s {1..64})" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
fi
SH
cat >"$fixture/mock/docker" <<'SH'
#!/usr/bin/env bash
echo "$*" >>"$CASE/docker.calls"
if [[ $1 == container && $2 == inspect ]]; then exit 1
elif [[ $1 == ps ]]; then printf '%064d\n' 1
elif [[ $* == *'{{json .Mounts}}'* ]]; then
  if [[ $SCENARIO == ancestor-container ]]; then printf '[{"Source":"%s/host/data"}]\n' "$CASE"
  elif [[ $SCENARIO == descendant-container ]]; then printf '[{"Source":"%s/host/data/media/unexpected"}]\n' "$CASE"
  else echo '[]'; fi
elif [[ $* == *'{{.Config.Image}}'* ]]; then echo ghcr.io/logos722/store-new-backnode@sha256:046cb1c8176363c2379e8b0cc75c4ee8b98aee4a3b857c6387f3aff1cbace616
elif [[ $* == *'ps -a -q backend'* || $* == *'ps -q backend'* ]]; then printf '%064d\n' 0
elif [[ $* == *'config --format json'* ]]; then
  if [[ $* == *preview.yml* ]]; then cat "$CASE/new-config.json"; else cat "$CASE/old-config.json"; fi
elif [[ $* == *'currentOp().fsyncLock'* ]]; then echo false
elif [[ $* == *'getParameter:1,ttlMonitorEnabled:1'* ]]; then echo true
elif [[ $* == *'ttlMonitorEnabled:false'* ]]; then echo false >"$CASE/ttl"
elif [[ $* == *'ttlMonitorEnabled:true'* ]]; then
  [[ $SCENARIO != ttl-failure ]] || exit 1
  echo true >"$CASE/ttl"
elif [[ $* == *'run --rm -T'* || $1 == exec ]]; then
  if [[ $* == *'run --rm -T'* ]]; then [[ ${@: -1} == - ]] || exit 93; fi
  input=$(cat)
  action=$(printf '%s\n' "$input" | sed -n 's/^const cutoverAction = "\([a-z]*\)";.*/\1/p')
  [[ -n $action ]]
  if [[ $action != http ]]; then
    if flock -n -s "$CASE/host/coordination/writers.lock" true; then exit 92; fi
  fi
  if [[ ( $action == check && $SCENARIO == source-changed ) || ( $action == apply && $SCENARIO == migration-failure ) || ( $action == http && $SCENARIO == http-failure ) ]]; then
    echo PRIVATE_DRIVER_ERROR >&2; exit 1
  fi
  if [[ $action == http ]]; then echo '{"status":"verified","verified":556,"categories":20,"legacyImages":521,"media":521}'
  else echo '{"status":"complete","products":556,"sourceHash":"fixture"}'; fi
fi
SH
printf '#!/bin/sh\nexit 0\n' >"$fixture/mock/curl"
chmod +x "$fixture/mock/"*
for scenario in success baseline-changed backup-failure ancestor-container descendant-container source-changed migration-failure http-failure ttl-failure; do
  export CASE="$fixture/$scenario" SCENARIO="$scenario"
  mkdir -p "$CASE/host/bin" "$CASE/host/coordination" "$CASE/host/state" "$CASE/stage"
  : >"$CASE/host/coordination/writers.lock"
  printf 'JWT_SECRET=SENSITIVE_VALUE\nCATALOG_READER_MODE=legacy\n' >"$CASE/host/backend.env"
  printf 'fixture\n' >"$CASE/host/images.env"
  printf '# fixture\n' >"$CASE/host/backup.env"
  printf 'fixture\n' >"$CASE/host/compose.yml"
  printf 'fixture\n' >"$CASE/host/bin/backup.sh"
  printf 'sentinel\n' >"$CASE/host/production"
  python3 - "$root" "$CASE" "$fixture/mock" <<'PY'
import hashlib, json, pathlib, sys
root, case, mock = map(pathlib.Path, sys.argv[1:])
common = (root / 'deploy/bin/common.sh').read_text().replace('/opt/gelion', str(case / 'host')).replace('/run/lock/gelion.lock', str(case / 'host.lock'))
common = common.replace('export PATH=/usr/sbin:', 'export PATH=' + str(mock) + ':/usr/sbin:')
(case / 'host/bin/common.sh').write_text(common)
for name in ['catalog-cutover-config.py', 'catalog-cutover-runner.cjs']:
    (case / 'stage' / name).write_bytes((root / 'deploy/checks' / name).read_bytes())
plan = b'{"fixture":"SENSITIVE_PLAN"}\n'
(case / 'stage/plan.json').write_bytes(plan)
text = (root / 'deploy/bin/catalog-cutover.sh').read_text().replace('/opt/gelion', str(case / 'host'))
text = text.replace('/run/lock/gelion.lock', str(case / 'host.lock'))
text = text.replace('/home/gelion-admin/ac24-offline-cutover-*', str(case / 'stage'))
text = text.replace('export PATH=/usr/sbin:', 'export PATH=' + str(mock) + ':/usr/sbin:')
for name, original in [('bin/common.sh', 'e80412c37999a5484452726de6b9543fa836a159047273cf09c77a569e4a3e6c'),
                       ('bin/backup.sh', 'ce8f77487c182d5d56cc0385680886ebf59c4bbe106ae2ff78009a5cdde98d42'),
                       ('compose.yml', '5c3544e809e9ec3910231cedecb51191e676506bf025f153344a683a9e889798')]:
    text = text.replace(original, hashlib.sha256((case / 'host' / name).read_bytes()).hexdigest())
text = text.replace('expected_plan=23289a8e14764b2a692d2a29d541bd7ec02eda189ac266fc741d64744631697d',
                    'expected_plan=' + hashlib.sha256(plan).hexdigest())
(case / 'stage/catalog-cutover.sh').write_text(text)
old = {'services': {'backend': {'environment': {'JWT_SECRET': 'SENSITIVE_VALUE', 'CATALOG_READER_MODE': 'legacy'}, 'ports': ['127.0.0.1:5000:5000']}}}
new = json.loads(json.dumps(old))
values = {'IMPORT_UPLOAD_ROOT':'/var/lib/gelion/uploads', 'IMPORT_7Z_PATH':'/usr/bin/7z', 'MEDIA_ROOT':'/var/lib/gelion/media',
          'COMMERCE_ML_PRICE_TYPE_ID':'841092a8-e3d3-11e6-ab94-d017c2d57ada', 'CATALOG_READER_MODE':'persistent', 'IMPORT_WORKER_ENABLED':'false'}
new['services']['backend']['environment'].update(values)
(case / 'old-config.json').write_text(json.dumps(old)); (case / 'new-config.json').write_text(json.dumps(new))
if case.name == 'baseline-changed':
    (case / 'host/compose.yml').write_text('unexpected')
PY
  if bash "$CASE/stage/catalog-cutover.sh" --apply >"$CASE/report" 2>&1; then
    [[ $scenario == success ]]
  else [[ $scenario != success ]]; fi
  work=$(find "$CASE" -maxdepth 1 -type d -name 'host-cutover.*' -print)
  case "$scenario" in
    baseline-changed) [[ -z $work && ! -e $CASE/host/maintenance ]];;
    backup-failure) [[ ! -e $CASE/host/maintenance ]];;
    ancestor-container|descendant-container)
      [[ ! -e $CASE/host/maintenance && ! -e $work/migration-started ]]
      grep -q '^CATALOG_READER_MODE=legacy$' "$CASE/host/backend.env";;
    source-changed)
      [[ ! -e $CASE/host/maintenance && $(cat "$CASE/ttl") == true ]]
      grep -q 'previous backend resumed' "$CASE/report"
      # Model SIGKILL after maintenance/TTL-off but before migration-started.
      [[ ! -e $work/migration-started ]]
      touch "$CASE/host/maintenance"
      echo false >"$CASE/ttl"
      export SCENARIO=resume-success
      bash "$CASE/stage/catalog-cutover.sh" --resume "$work" >"$CASE/resume-report" 2>&1
      [[ -f $work/verified && -e $CASE/host/maintenance && $(cat "$CASE/ttl") == true ]];;
    migration-failure|http-failure|ttl-failure)
      [[ -e $CASE/host/maintenance && -e $work/migration-started && ! -e $work/verified ]]
      grep -q 'Maintenance retained' "$CASE/report"
      if [[ $scenario != ttl-failure ]]; then [[ $(cat "$CASE/ttl") == true ]]; fi
      # Explicit resume uses the original backup/config/evidence, never a new dump.
      export SCENARIO=resume-success
      bash "$CASE/stage/catalog-cutover.sh" --resume "$work" >"$CASE/resume-report" 2>&1
      [[ -f $work/verified && -e $CASE/host/maintenance ]]
      grep -q '^IMPORT_WORKER_ENABLED=false$' "$CASE/host/backend.env";;
    success)
      [[ -e $CASE/host/maintenance && -f $work/verified && $(cat "$CASE/ttl") == true ]]
      grep -q '^CATALOG_READER_MODE=persistent$' "$CASE/host/backend.env"
      grep -q '^IMPORT_WORKER_ENABLED=false$' "$CASE/host/backend.env";;
  esac
  if grep -Eq 'SENSITIVE_VALUE|SENSITIVE_PLAN|PRIVATE_DRIVER_ERROR' "$CASE/report"; then exit 1; fi
  [[ $(cat "$CASE/host/production") == sentinel ]]
done
echo 'Cutover host fixture: locks, fresh backup, prewrite resume, fail-closed migration/HTTP/TTL and explicit recovery passed'
