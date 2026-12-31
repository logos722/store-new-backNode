#!/usr/bin/env bash
# Logical restore into a NEW isolated app/database; never touch production data.
source /opt/gelion/bin/common.sh
[[ $# == 1 && $1 =~ ^[a-f0-9]{8,64}$ ]] || { echo 'Usage: restore-drill.sh <snapshot-id>'; exit 64; }
lock
set -a
source /opt/gelion/backup.env
set +a
target=$(mktemp -d /opt/gelion-restore.XXXXXX)
container="gelion-restore-$(date +%s)-$$"
application="$container-app"
network="$container-net"
cleanup() {
  result=$?
  trap - EXIT
  docker rm -f "$application" "$container" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
  rm -f "$target/app.env"
  echo "Restored files retained in $target"
  exit "$result"
}
trap cleanup EXIT
restic restore "$1" --target "$target"
archive="$target/var/lib/gelion-backup-current"
test -s "$archive/mongo.archive.gz"
test -s "$archive/manifest.json"
image=$(sed -n 's/^BACKEND_IMAGE=//p' "$archive/images.env")
[[ $image =~ ^ghcr.io/logos722/store-new-backnode@sha256:[a-f0-9]{64}$ ]] || exit 65
mkdir "$target/files" "$target/mongo"
tar -xzf "$archive/files.tar.gz" -C "$target/files"
for directory in images xml uploads media; do test -d "$target/files/$directory"; done
# Internal network, no published ports, no SMTP variables, workers off. Database
# credentials remain in private env files and are never passed in process argv.
docker network create --internal "$network" >/dev/null
docker run -d --name "$container" --hostname "$container" --network "$network" --env-file mongo.env \
  -v "$target/mongo:/data/db" -v /opt/gelion/mongo-init.js:/docker-entrypoint-initdb.d/gelion.js:ro \
  mongo:8.0.34@sha256:b9924c330a8bbc5800fe9c69f04a84e221eca7b28fd049a0354147d9908fa142 --setParameter ttlMonitorEnabled=false >/dev/null
ready=0
for _ in {1..60}; do
  if ! docker exec "$container" sh -c 'test "$(cat /proc/1/comm)" = mongod'; then sleep 2; continue; fi
  if docker exec "$container" sh -c 'mongosh --quiet --username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --eval "quit(db.adminCommand({ping:1}).ok ? 0 : 1)"' >/dev/null 2>&1; then ready=1; break; fi
  sleep 2
done
[[ $ready == 1 ]]
docker exec -i "$container" sh -c 'exec mongorestore --host 127.0.0.1 --username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --archive --gzip' <"$archive/mongo.archive.gz"
# shellcheck disable=SC2016 # Expanded inside isolated Mongo, never logged.
docker exec "$container" sh -c 'printf "MONGO_URI=mongodb://%s:%s@%s:27017/gelion?authSource=gelion\n" "$MONGO_APP_USER" "$MONGO_APP_PASSWORD" "$HOSTNAME"' >"$target/app.env"
printf 'NODE_ENV=test\nPORT=5000\nIMPORT_WORKER_ENABLED=false\nMEDIA_ROOT=/var/lib/gelion/media\n' >>"$target/app.env"
chown 1000:1000 "$archive/manifest.json"
docker run -d --name "$application" --network "$network" --env-file "$target/app.env" --init \
  --memory 1536m --cap-drop ALL --security-opt no-new-privileges:true \
  -v "$target/files/images:/app/public/images:ro" -v "$target/files/xml:/app/data:ro" \
  -v "$target/files/uploads:/var/lib/gelion/uploads:ro" -v "$target/files/media:/var/lib/gelion/media:ro" \
  -v "$archive/manifest.json:/restore/manifest.json:ro" "$image" node scripts/restore-application.cjs >/dev/null
ready=0
for _ in {1..60}; do
  if docker exec "$application" node -e "fetch('http://127.0.0.1:5000/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; then ready=1; break; fi
  sleep 2
done
[[ $ready == 1 ]]
docker exec "$application" node scripts/catalog-maintenance.cjs verify /restore/manifest.json
echo 'Isolated restore drill completed successfully'
