#!/usr/bin/env bash
# Explicit operator approval required. Success leaves maintenance ON and import OFF.
set -Eeuo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
export DOCKER_CONFIG=/root/.docker
umask 077
[[ $EUID == 0 ]] || exit 77
[[ ( $# == 1 && $1 == --apply ) || ( $# == 2 && $1 == --resume ) ]] || exit 64
stage=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
[[ $stage == /home/gelion-admin/ac24-offline-cutover-* ]] || exit 65
expected_image=ghcr.io/logos722/store-new-backnode@sha256:046cb1c8176363c2379e8b0cc75c4ee8b98aee4a3b857c6387f3aff1cbace616
expected_runner=5697954d2a0f8c3986a743f6a37b39ccf4206aa95ed3181d83e55702fc9d7e75
expected_config=b553dfb20d0b67806576c6fc34a49a68e3245e1106f451aaa422bb57ab09bacd
expected_plan=23289a8e14764b2a692d2a29d541bd7ec02eda189ac266fc741d64744631697d
verify_hash() {
  local actual
  [[ -f $1 && ! -L $1 ]]
  actual=$(sha256sum "$1")
  [[ ${actual%% *} == "$2" ]]
}
verify_hash /opt/gelion/bin/common.sh e80412c37999a5484452726de6b9543fa836a159047273cf09c77a569e4a3e6c
verify_hash /opt/gelion/bin/backup.sh ce8f77487c182d5d56cc0385680886ebf59c4bbe106ae2ff78009a5cdde98d42
verify_hash /opt/gelion/compose.yml 5c3544e809e9ec3910231cedecb51191e676506bf025f153344a683a9e889798
source /opt/gelion/bin/common.sh
resume=0
if [[ $1 == --resume ]]; then
  resume=1
  [[ $2 =~ ^/opt/gelion-cutover\.[A-Za-z0-9]{6}$ && ! -L $2 ]]
  work=$(realpath -e "$2")
  [[ $work == "$2" && $(stat -c '%u:%a' "$work") == 0:700 ]]
  [[ -e maintenance && -s $work/backup-snapshot.id ]]
else
  work=$(mktemp -d /opt/gelion-cutover.XXXXXX)
fi
attempt=$(mktemp -d "$work/attempt.XXXXXX")
phase=preflight
stopped=0
writer_locked=0
ttl_changed=0
runner="gelion-cutover-${work##*.}-$$"
runner_active=0
env_candidate=''
ready() { curl --fail --silent --max-time 15 http://127.0.0.1:5000/health/ready >/dev/null; }
mongo_eval() {
  # shellcheck disable=SC2016 # Credentials expand inside Mongo, not on the host.
  compose exec -T mongo sh -c 'exec mongosh --quiet --host 127.0.0.1 --username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --eval "$1"' sh "$1"
}
restore_ttl() {
  if [[ $ttl_changed == 1 ]]; then
    local original
    original=$(cat "$work/ttl-original")
    [[ $original == true || $original == false ]] || return 65
    mongo_eval "db.adminCommand({setParameter:1,ttlMonitorEnabled:$original})" >>"$attempt/private.log" 2>&1 || return 1
    ttl_changed=0
  fi
}
remove_runner() {
  local name=$1
  if docker container inspect "$name" >/dev/null 2>&1; then
    [[ $(docker inspect --format '{{index .Config.Labels "com.gelion.cutover.work"}}' "$name") == "$work" ]] || return 65
    docker rm -f "$name" >>"$attempt/private.log" 2>&1 || return 1
  fi
}
cleanup() {
  result=$?
  trap - EXIT
  if [[ $runner_active == 1 ]]; then remove_runner "$runner" || result=1; fi
  if [[ -n $env_candidate ]]; then rm -f -- "$env_candidate"; fi
  if ! restore_ttl; then echo 'TTL recovery failed; maintenance retained'; result=1; fi
  if [[ $writer_locked == 1 ]]; then writers_unlock; fi
  if [[ $result != 0 && ( $resume == 1 || $stopped == 1 || -e $work/migration-started ) ]]; then
    if [[ $resume == 0 && ! -e $work/migration-started && $ttl_changed == 0 ]] && compose start --wait --wait-timeout 180 backend >>"$attempt/private.log" 2>&1 && ready; then
      rm -f maintenance
      echo 'No migration writes started; previous backend resumed'
    else
      compose stop -t 30 backend >>"$attempt/private.log" 2>&1 || true
      touch maintenance
      echo 'Maintenance retained; no data restore/legacy fallback performed. Resume this exact work after diagnosis.'
    fi
  fi
  printf 'Cutover phase=%s exit=%s; private work: %s\n' "$phase" "$result" "$work"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
lock
echo "Private cutover work: $work"
[[ $(systemctl is-active gelion-backup.timer) == active && $(systemctl is-enabled gelion-backup.timer) == enabled ]]
if [[ $resume == 0 ]]; then
  [[ ! -e maintenance ]]
  ready
  for file in plan.json catalog-cutover-runner.cjs catalog-cutover-config.py; do
    [[ -f $stage/$file && ! -L $stage/$file ]]
    install -m 0600 "$stage/$file" "$work/$file"
  done
fi
verify_hash "$work/plan.json" "$expected_plan"
verify_hash "$work/catalog-cutover-runner.cjs" "$expected_runner"
verify_hash "$work/catalog-cutover-config.py" "$expected_config"
backend=$(compose ps -a -q backend)
[[ $backend =~ ^[a-f0-9]{12,64}$ ]]
[[ $(docker inspect --format '{{.Config.Image}}' "$backend") == "$expected_image" ]]
if [[ $resume == 0 ]]; then
  [[ -f backend.env && ! -L backend.env && -f images.env && ! -L images.env ]]
  cp -p backend.env "$work/backend.env.previous"
  cp -p images.env "$work/images.env.previous"
  sha256sum /opt/gelion/backend.env /opt/gelion/images.env /opt/gelion/compose.yml /opt/gelion/bin/common.sh /opt/gelion/bin/backup.sh >"$work/server.sha256"
  compose config --format json >"$work/old-config.json"
  python3 "$work/catalog-cutover-config.py" render backend.env "$work/backend.env.new"
  printf 'services:\n  backend:\n    env_file:\n      - /opt/gelion/backend.env\n      - %s/backend.env.new\n' "$work" >"$work/preview.yml"
  docker compose --env-file images.env -f /opt/gelion/compose.yml -f "$work/preview.yml" config --format json >"$work/new-config.json"
  python3 "$work/catalog-cutover-config.py" verify "$work/old-config.json" "$work/new-config.json"
  phase=backup
  # Existing backup owns its host lock; never wait for it while retaining ours.
  flock -u 9
  exec 9>&-
  started=$(date -u +%s)
  systemctl start gelion-backup.service >>"$attempt/private.log" 2>&1
  [[ $(systemctl show -p Result --value gelion-backup.service) == success && $(cat state/backup-success) -ge $started ]]
  lock
  [[ ! -e maintenance ]]
  sha256sum --strict -c "$work/server.sha256" >>"$attempt/private.log" 2>&1
  set -a
  source /opt/gelion/backup.env
  set +a
  restic snapshots --tag gelion --latest 1 --json >"$work/snapshots.json" 2>>"$attempt/private.log"
  python3 - "$work" "$started" <<'PY'
import datetime, json, pathlib, re, sys
work = pathlib.Path(sys.argv[1])
snapshot = max(json.loads((work / 'snapshots.json').read_text()), key=lambda item: item['time'])
assert re.fullmatch('[a-f0-9]{64}', snapshot['id'])
assert snapshot['paths'] == ['/var/lib/gelion-backup-current']
assert datetime.datetime.fromisoformat(snapshot['time'].replace('Z', '+00:00')).timestamp() >= int(sys.argv[2])
(work / 'backup-snapshot.id').write_text(snapshot['id'] + '\n')
PY
  snapshot=$(cat "$work/backup-snapshot.id")
  restic dump "$snapshot" /var/lib/gelion-backup-current/manifest.json >"$work/backup-manifest.json" 2>>"$attempt/private.log"
  python3 - "$work/backup-manifest.json" <<'PY'
import json, sys
manifest = json.load(open(sys.argv[1]))
assert manifest['version'] == 1 and set(manifest['files']) == {'images', 'xml', 'uploads', 'media'}
assert next(item['count'] for item in manifest['collections'] if item['name'] == 'products') == 556
PY
else
  # Root-owned previous versions and pinned payload define this one recovery.
  for file in /opt/gelion/images.env "$work/images.env.previous" /opt/gelion/backend.env "$work/backend.env.previous" "$work/backend.env.new"; do [[ -f $file && ! -L $file ]]; done
  cmp -s images.env "$work/images.env.previous"
  cmp -s backend.env "$work/backend.env.previous" || cmp -s backend.env "$work/backend.env.new"
fi
[[ $(docker inspect --format '{{.Config.Image}}' "$backend") == "$expected_image" ]]
phase=offline-check
touch maintenance
stopped=1
compose stop -t 30 backend >>"$attempt/private.log" 2>&1
writers_lock
writer_locked=1
if [[ -f $work/runner-name ]]; then
  previous_runner=$(cat "$work/runner-name")
  [[ $previous_runner =~ ^gelion-cutover-[A-Za-z0-9]{6}-[0-9]+$ ]]
  remove_runner "$previous_runner"
fi
# Refuse any additional container mounting catalog roots or the shared lock.
running=$(docker ps -q)
[[ -n $running ]]
# shellcheck disable=SC2086 # docker ps emits only hexadecimal IDs.
docker inspect --format '{{json .Mounts}}' $running >"$attempt/mounts.jsonl"
python3 - "$attempt/mounts.jsonl" <<'PY'
import json, os, sys
protected = {'/opt/gelion/coordination/writers.lock', *('/opt/gelion/data/' + name for name in ['images', 'xml', 'uploads', 'media'])}
protected = {os.path.realpath(name) for name in protected}
for line in open(sys.argv[1]):
    for item in json.loads(line):
        if not item.get('Source'):
            continue
        source = os.path.realpath(item['Source'])
        assert not any(os.path.commonpath([source, target]) in {source, target} for target in protected), 'OTHER_CATALOG_CONTAINER'
PY
[[ $(mongo_eval 'print(Boolean(db.currentOp().fsyncLock))') == false ]]
if [[ ! -e $work/ttl-original ]]; then
  original=$(mongo_eval 'print(db.adminCommand({getParameter:1,ttlMonitorEnabled:1}).ttlMonitorEnabled)')
  [[ $original == true || $original == false ]]
  printf '%s\n' "$original" >"$work/ttl-original"
fi
ttl_changed=1
mongo_eval 'db.adminCommand({setParameter:1,ttlMonitorEnabled:false})' >>"$attempt/private.log" 2>&1
run_program() {
  local action=$1
  python3 "$work/catalog-cutover-config.py" program "$work" "$attempt/$action.cjs"
  if [[ $action == http ]]; then
    docker exec -i "$backend" node <"$attempt/$action.cjs" >"$attempt/$action.json" 2>>"$attempt/private.log"
  else
    if docker container inspect "$runner" >/dev/null 2>&1; then return 65; fi
    printf '%s\n' "$runner" >"$work/runner-name"
    runner_active=1
    compose run --rm -T --no-deps --name "$runner" --label "com.gelion.cutover.work=$work" --entrypoint node \
      -e AC24_OFFLINE_CUTOVER=true -e IMPORT_WORKER_ENABLED=false backend - <"$attempt/$action.cjs" >"$attempt/$action.json" 2>>"$attempt/private.log"
    runner_active=0
  fi
}
run_program check
phase=migration
touch "$work/migration-started"
if [[ $resume == 1 ]]; then run_program resume; else run_program apply; fi
restore_ttl
phase=persistent-start
env_candidate=$(mktemp /opt/gelion/.backend-cutover.XXXXXX)
install -m 0600 -o root -g root "$work/backend.env.new" "$env_candidate"
mv -T -f -- "$env_candidate" /opt/gelion/backend.env
env_candidate=''
writers_unlock
writer_locked=0
compose up -d --no-deps --force-recreate --pull never --wait --wait-timeout 180 backend >>"$attempt/private.log" 2>&1
backend=$(compose ps -q backend)
[[ $(docker inspect --format '{{.Config.Image}}' "$backend") == "$expected_image" ]]
ready
run_program http
python3 - "$attempt/http.json" <<'PY'
import json, sys
report = json.load(open(sys.argv[1]))
assert report['status'] == 'verified' and report['verified'] == 556 and report['categories'] == 20
print(json.dumps(report))
PY
touch "$work/verified"
stopped=0
phase=verified-under-maintenance
echo 'Migration verified; maintenance remains ON, import worker remains OFF. Frontend acceptance/opening is a separate approved step.'
