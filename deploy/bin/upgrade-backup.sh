#!/usr/bin/env bash
# Operator-run rollout from a reviewed staging bundle; no image release/migration.
set -Eeuo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
export DOCKER_CONFIG=/root/.docker
umask 077
[[ $EUID == 0 && $# == 0 ]] || exit 64
stage=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
[[ $stage == /home/gelion-admin/ac24-backup-upgrade-* ]] || exit 65
cd /opt/gelion
exec 9>/run/lock/gelion.lock
flock -w 900 9
work=$(mktemp -d /opt/gelion-backup-upgrade.XXXXXX)
mkdir "$work/payload" "$work/previous"
phase=preflight
changed=0
compose() { docker compose --env-file /opt/gelion/images.env -f /opt/gelion/compose.yml "$@"; }
ready() { curl --fail --silent --max-time 15 http://127.0.0.1:5000/health/ready >/dev/null; }
cleanup() {
  result=$?
  trap - EXIT
  if [[ $changed == 1 && ( $phase == install || $phase == restart ) ]]; then
    echo 'Installation failed; restoring previous scripts and Compose'
    rollback_ok=1
    for file in common.sh backup.sh prepare-storage.sh; do
      if [[ -f $work/previous/$file ]]; then
        cp -p -- "$work/previous/$file" "/opt/gelion/bin/$file" || rollback_ok=0
      else
        rm -f -- "/opt/gelion/bin/$file" || rollback_ok=0
      fi
    done
    cp -p -- "$work/previous/compose.yml" /opt/gelion/compose.yml || rollback_ok=0
    if [[ $rollback_ok == 1 ]] && compose up -d --no-deps --force-recreate --pull never --wait --wait-timeout 180 backend >>"$work/private.log" 2>&1 && ready; then
      rm -f maintenance
      echo 'Previous backend configuration restored and ready'
    else
      echo 'Rollback incomplete; maintenance retained, operator intervention required'
    fi
  fi
  printf 'Backup rollout phase=%s exit=%s; private evidence/previous versions: %s\n' "$phase" "$result" "$work"
  exit "$result"
}
trap cleanup EXIT
printf 'Private rollout target: %s\n' "$work"
for file in common.sh backup.sh prepare-storage.sh compose.yml payload.sha256 baseline.json; do
  [[ -f $stage/$file && ! -L $stage/$file ]]
  install -m 0600 "$stage/$file" "$work/payload/$file"
done
python3 - "$work/payload" <<'PY'
import hashlib, json, os, pathlib, re, sys
payload = pathlib.Path(sys.argv[1])
expected = {'common.sh', 'backup.sh', 'prepare-storage.sh', 'compose.yml'}
hashes = {}
for line in (payload / 'payload.sha256').read_text().splitlines():
    match = re.fullmatch(r'([a-f0-9]{64})  ([a-z.-]+)', line)
    assert match and match[2] not in hashes, 'INVALID_PAYLOAD_MANIFEST'
    hashes[match[2]] = match[1]
assert set(hashes) == expected, 'INCOMPLETE_PAYLOAD_MANIFEST'
for name, digest in hashes.items():
    assert hashlib.sha256((payload / name).read_bytes()).hexdigest() == digest
baseline = json.loads((payload / 'baseline.json').read_text())
paths = {'/opt/gelion/bin/common.sh', '/opt/gelion/bin/backup.sh',
         '/opt/gelion/bin/prepare-storage.sh', '/opt/gelion/compose.yml',
         '/etc/systemd/system/gelion-backup.service',
         '/etc/systemd/system/gelion-backup.timer', '/opt/gelion/bin/notify.sh'}
assert set(baseline) == paths, 'INCOMPLETE_SERVER_BASELINE'
for name, digest in baseline.items():
    path = pathlib.Path(name)
    if digest is None:
        assert name == '/opt/gelion/bin/prepare-storage.sh' and not os.path.lexists(path)
    else:
        assert isinstance(digest, str) and re.fullmatch(r'[a-f0-9]{64}', digest)
        assert path.is_file() and not path.is_symlink()
        assert hashlib.sha256(path.read_bytes()).hexdigest() == digest, 'SERVER_BASELINE_CHANGED'
PY
[[ ! -e maintenance ]]
[[ $(systemctl is-active gelion-backup.timer || true) == inactive ]]
[[ $(systemctl is-enabled gelion-backup.timer || true) == disabled ]]
[[ $(systemctl is-active gelion-backup.service || true) == inactive ]]
for file in /opt/gelion /opt/gelion/bin /opt/gelion/data /opt/gelion/state /opt/gelion/coordination /opt/gelion/coordination/writers.lock; do
  [[ ! -L $file ]]
done
for name in images xml uploads media; do
  [[ -d /opt/gelion/data/$name && ! -L /opt/gelion/data/$name ]]
done
for file in /opt/gelion/bin/common.sh /opt/gelion/bin/backup.sh /opt/gelion/bin/prepare-storage.sh /opt/gelion/compose.yml; do
  [[ ! -L $file && ( ! -e $file || -f $file ) ]]
done
[[ -s backup.env && -s mongo.env && -s images.env && -s alert-email ]]
command -v msmtp >/dev/null
command -v restic >/dev/null
command -v python3 >/dev/null
ready
backend=$(compose ps -q backend)
[[ -n $backend ]]
image_id=$(docker inspect --format '{{.Image}}' "$backend")
docker exec "$backend" sh -c 'test -r /app/scripts/catalog-maintenance.cjs && test -r /app/scripts/with-writer-lock.sh && command -v flock >/dev/null' >>"$work/private.log" 2>&1
compose config --format json >"$work/old-config.json"
docker compose --project-directory /opt/gelion --env-file /opt/gelion/images.env -f "$work/payload/compose.yml" config --format json >"$work/new-config.json"
# Compare resolved configs privately: credentials never reach the public report.
python3 - "$work/old-config.json" "$work/new-config.json" <<'PY'
import json, sys
old, new = [json.load(open(name)) for name in sys.argv[1:]]
backend = new['services']['backend']
assert backend['environment'].pop('HOST_WRITER_LOCK') == '/run/gelion/writers.lock'
if not backend['environment']:
    backend.pop('environment')
matches = [item for item in backend['volumes'] if item.get('target') == '/run/gelion/writers.lock']
assert len(matches) == 1
volume = matches[0]
backend['volumes'].remove(volume)
# Compose versions may omit false defaults in canonical JSON (bind: {}).
binding = volume.pop('bind', {})
assert binding.pop('create_host_path', False) is False and not binding
assert volume == {'type': 'bind', 'source': '/opt/gelion/coordination/writers.lock',
                  'target': '/run/gelion/writers.lock'}
assert old == new, 'ONLY_WRITER_LOCK_COMPOSE_CHANGE_ALLOWED'
PY
# Read the configured repository before changing the server; output no env values.
set -a
source /opt/gelion/backup.env
set +a
restic snapshots --json >"$work/before-snapshots.json" 2>>"$work/private.log"
for file in common.sh backup.sh prepare-storage.sh; do
  if [[ -e /opt/gelion/bin/$file ]]; then cp -p -- "/opt/gelion/bin/$file" "$work/previous/$file"; fi
done
cp -p compose.yml "$work/previous/compose.yml"
cp -p /etc/systemd/system/gelion-backup.{service,timer} "$work/previous/"
# Prepare the inode under the same host lock; never call a nested lock-taking script.
if [[ ! -e coordination ]]; then install -d -m 0755 coordination; fi
[[ -d coordination ]]
if [[ ! -e coordination/writers.lock ]]; then
  (set -o noclobber; : >coordination/writers.lock)
fi
[[ -f coordination/writers.lock ]]
chown root:1000 coordination/writers.lock
chmod 0660 coordination/writers.lock
phase=install
touch maintenance
changed=1
for file in common.sh backup.sh prepare-storage.sh; do
  install -m 0755 -o root -g root "$work/payload/$file" "/opt/gelion/bin/$file"
done
install -m 0644 -o root -g root "$work/payload/compose.yml" compose.yml
phase=restart
compose up -d --no-deps --force-recreate --pull never --wait --wait-timeout 180 backend >>"$work/private.log" 2>&1
backend=$(compose ps -q backend)
[[ $(docker inspect --format '{{.Image}}' "$backend") == "$image_id" ]]
docker exec "$backend" sh -c 'test "$HOST_WRITER_LOCK" = /run/gelion/writers.lock && test -f "$HOST_WRITER_LOCK"' >>"$work/private.log" 2>&1
# A real exclusive probe must be blocked by the backend lifetime shared lock.
if flock -n -x /opt/gelion/coordination/writers.lock true; then exit 65; else [[ $? == 1 ]]; fi
ready
rm -f maintenance
echo 'Same backend image is ready; shared writer lock verified'
phase=backup
changed=0
# The systemd backup acquires the host lock itself. Release before waiting for it.
flock -u 9
exec 9>&-
started=$(date -u +%s)
systemctl start gelion-backup.service >>"$work/private.log" 2>&1
[[ $(systemctl show -p Result --value gelion-backup.service) == success ]]
[[ $(cat state/backup-success) -ge $started ]]
[[ ! -e maintenance ]]
ready
restic snapshots --tag gelion --latest 1 --json >"$work/after-snapshots.json" 2>>"$work/private.log"
snapshot=$(python3 - "$work/before-snapshots.json" "$work/after-snapshots.json" <<'PY'
import json, sys
before, after = [json.load(open(name)) for name in sys.argv[1:]]
latest = max(after, key=lambda item: item['time'])
assert latest['id'] not in {item['id'] for item in before}, 'NEW_SNAPSHOT_REQUIRED'
assert latest['paths'] == ['/var/lib/gelion-backup-current']
print(latest['id'])
PY
)
[[ $snapshot =~ ^[a-f0-9]{64}$ ]]
restic dump "$snapshot" /var/lib/gelion-backup-current/manifest.json >"$work/manifest.json" 2>>"$work/private.log"
python3 - "$work/manifest.json" <<'PY'
import json, sys
manifest = json.load(open(sys.argv[1]))
assert manifest['version'] == 1 and manifest['collections']
assert set(manifest['files']) == {'images', 'xml', 'uploads', 'media'}
print('Full backup manifest verified; file counts: ' + json.dumps({name: len(files) for name, files in manifest['files'].items()}))
PY
printf 'New full snapshot: %s\n' "$snapshot"
phase=completed
echo 'Backup upgraded and first full snapshot created; timer remains disabled until downloaded-copy restore verification'
