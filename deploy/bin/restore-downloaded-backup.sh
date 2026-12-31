#!/usr/bin/env bash
# Verify the PC-downloaded encrypted repository in a NEW isolated Mongo/app.
set -Eeuo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
export DOCKER_CONFIG=/root/.docker
umask 077
[[ $EUID == 0 && $# == 0 ]] || { echo 'Run with sudo, without arguments'; exit 64; }
stage=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
[[ $stage == /home/gelion-admin/ac24-local-restore-* ]] || exit 65
cd /opt/gelion
exec 9>/run/lock/gelion.lock
flock -w 60 9
target=$(mktemp -d /opt/gelion-local-restore.XXXXXX)
phase=checksum
mongo_created=0
app_created=0
network_created=0
prefix="gelion-local-restore-$(date +%s)-$$"
mongo="$prefix-mongo"
application="$prefix-app"
network="$prefix-net"
cleanup() {
  result=$?
  trap - EXIT
  if [[ $app_created == 1 ]]; then docker rm -f "$application" >>"$target/private.log" 2>&1 || result=1; fi
  if [[ $mongo_created == 1 ]]; then docker rm -f "$mongo" >>"$target/private.log" 2>&1 || result=1; fi
  if [[ $network_created == 1 ]]; then docker network rm "$network" >>"$target/private.log" 2>&1 || result=1; fi
  rm -f -- "$target/app.env"
  printf 'Drill phase=%s exit=%s; private restored files retained in %s\n' "$phase" "$result" "$target"
  exit "$result"
}
trap cleanup EXIT
printf 'Private drill target: %s\n' "$target"
read -r expected _ <"$stage/gelion-backup.tar.sha256"
[[ $expected =~ ^[a-fA-F0-9]{64}$ ]]
actual=$(sha256sum "$stage/gelion-backup.tar")
[[ ${actual%% *} == "${expected,,}" ]]
echo 'Downloaded archive SHA-256 verified'
python3 "$stage/safe-backup-extract.py" repository "$stage/gelion-backup.tar" "$target/repository" >>"$target/private.log" 2>&1
phase=repository
# Credentials stay in the existing protected server configuration; the repository
# is ALWAYS overridden to the uploaded copy, never the configured live repository.
set -a
source /opt/gelion/backup.env
set +a
restic_local() { timeout 600 restic --no-lock --repo "$target/repository" --cache-dir "$target/cache" "$@"; }
restic_local check --read-data >>"$target/private.log" 2>&1
restic_local snapshots --json >"$target/snapshots.json" 2>>"$target/private.log"
snapshot=$(python3 - "$target/snapshots.json" <<'PY'
import json, sys
items = json.load(open(sys.argv[1], encoding='utf8'))
if not items:
    raise SystemExit(65)
print(max(items, key=lambda item: item['time'])['id'])
PY
)
[[ $snapshot =~ ^[a-f0-9]{64}$ ]]
printf 'Uploaded repository verified; selected snapshot %s\n' "$snapshot"
phase=restore
restic_local restore "$snapshot" --target "$target/snapshot" >>"$target/private.log" 2>&1
archive="$target/snapshot/var/lib/gelion-backup-current"
test -s "$archive/mongo.archive.gz"
python3 "$stage/safe-backup-extract.py" files "$archive/files.tar.gz" "$target/files" >>"$target/private.log" 2>&1
image=$(sed -n 's/^BACKEND_IMAGE=//p' "$archive/images.env")
[[ $image =~ ^ghcr.io/logos722/store-new-backnode@sha256:[a-f0-9]{64}$ ]]
printf 'Saved application image: %s\n' "$image"
missing_roots=''
for name in uploads media; do
  if [[ ! -d $target/files/$name ]]; then
    missing_roots="$missing_roots $name"
    mkdir "$target/files/$name"
  fi
done
if [[ -n $missing_roots ]]; then printf 'Legacy snapshot omitted roots:%s (empty drill-only roots created)\n' "$missing_roots"; fi
mkdir "$target/mongo" "$target/report"
if [[ -f $archive/manifest.json ]]; then
  cp "$archive/manifest.json" "$target/report/source-manifest.json"
else
  echo 'No source manifest: this drill cannot prove original source parity or full AC-22 coverage'
fi
chown -R 1000:1000 "$target/files" "$target/report"
phase=containers
mongo_image='mongo:8.0.34@sha256:b9924c330a8bbc5800fe9c69f04a84e221eca7b28fd049a0354147d9908fa142'
for candidate in "$image" "$mongo_image"; do
  if ! docker image inspect "$candidate" >/dev/null 2>&1; then docker pull "$candidate" >>"$target/private.log" 2>&1; fi
done
docker network create --internal "$network" >>"$target/private.log" 2>&1
network_created=1
docker create --name "$mongo" --hostname "$mongo" --network "$network" --memory 768m --cpus 1 \
  --env-file /opt/gelion/mongo.env -v "$target/mongo:/data/db" \
  -v /opt/gelion/mongo-init.js:/docker-entrypoint-initdb.d/gelion.js:ro \
  "$mongo_image" --bind_ip_all --wiredTigerCacheSizeGB 0.25 --setParameter ttlMonitorEnabled=false >>"$target/private.log" 2>&1
mongo_created=1
docker start "$mongo" >>"$target/private.log" 2>&1
ready=0
for _ in {1..60}; do
  if docker exec "$mongo" sh -c 'test "$(cat /proc/1/comm)" = mongod && mongosh --quiet --host 127.0.0.1 --username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --eval "quit(db.adminCommand({ping:1}).ok ? 0 : 1)"' >>"$target/private.log" 2>&1; then ready=1; break; fi
  sleep 2
done
[[ $ready == 1 ]]
phase=mongorestore
docker exec -i "$mongo" sh -c 'exec mongorestore --quiet --host 127.0.0.1 --username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --archive --gzip' <"$archive/mongo.archive.gz" >>"$target/private.log" 2>&1
docker exec "$mongo" sh -c 'printf "MONGO_URI=mongodb://%s:%s@%s:27017/gelion?authSource=gelion\n" "$MONGO_APP_USER" "$MONGO_APP_PASSWORD" "$HOSTNAME"' >"$target/app.env"
mode=$(docker exec "$mongo" sh -c 'mongosh --quiet --host 127.0.0.1 --username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin gelion --eval '\''if(db.products.countDocuments({schemaVersion:2})>0){print(db.catalog_migrations.countDocuments({status:"complete"})>0?"persistent":"incomplete")}else{print("legacy")} '\''')
[[ $mode == legacy || $mode == persistent ]]
printf 'NODE_ENV=test\nPORT=5000\nIMPORT_WORKER_ENABLED=false\nCATALOG_READER_MODE=%s\nMEDIA_ROOT=/var/lib/gelion/media\n' "$mode" >>"$target/app.env"
phase=application
docker create --name "$application" --network "$network" --env-file "$target/app.env" --init \
  --entrypoint node --memory 512m --cpus 1 --cap-drop ALL --security-opt no-new-privileges:true \
  -v "$target/files/images:/app/public/images:ro" -v "$target/files/xml:/app/data:ro" \
  -v "$target/files/uploads:/var/lib/gelion/uploads:ro" -v "$target/files/media:/var/lib/gelion/media:ro" \
  -v "$stage/restore-application.cjs:/app/scripts/restore-application.cjs:ro" \
  -v "$stage/downloaded-restore-probe.cjs:/restore-tools/probe.cjs:ro" \
  -v "$target/report:/restore" "$image" /app/scripts/restore-application.cjs >>"$target/private.log" 2>&1
app_created=1
docker start "$application" >>"$target/private.log" 2>&1
ready=0
for _ in {1..60}; do
  if docker exec "$application" node -e "fetch('http://127.0.0.1:5000/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >>"$target/private.log" 2>&1; then ready=1; break; fi
  sleep 2
done
[[ $ready == 1 ]]
phase=verification
docker exec "$application" node /restore-tools/probe.cjs >>"$target/private.log" 2>&1
cat "$target/report/summary.json"
echo
phase=completed
echo 'Downloaded copy restored; saved application, product URLs and file hashes verified in isolation'
