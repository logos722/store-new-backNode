#!/usr/bin/env bash
# Final operator action after frontend acceptance: enable imports, then open API.
set -Eeuo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077
[[ $EUID == 0 && $# == 0 ]] || exit 64
stage=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
[[ $stage == /home/gelion-admin/ac24-catalog-open-* ]] || exit 65
actual=$(sha256sum /opt/gelion/bin/common.sh)
[[ ${actual%% *} == e80412c37999a5484452726de6b9543fa836a159047273cf09c77a569e4a3e6c ]]
source /opt/gelion/bin/common.sh
lock
[[ -f maintenance && ! -L maintenance ]]
[[ -f /opt/gelion-cutover.vpY2nU/verified && ! -L /opt/gelion-cutover.vpY2nU ]]
[[ $(stat -c '%u:%a' /opt/gelion-cutover.vpY2nU) == 0:700 ]]
[[ $(systemctl is-active gelion-backup.timer) == active && $(systemctl is-enabled gelion-backup.timer) == enabled ]]
backend=$(compose ps -q backend)
frontend=$(compose ps -q frontend)
[[ -n $backend && -n $frontend ]]
backend_image=ghcr.io/logos722/store-new-backnode@sha256:046cb1c8176363c2379e8b0cc75c4ee8b98aee4a3b857c6387f3aff1cbace616
frontend_image=ghcr.io/logos722/store-new@sha256:65c56c6b474acf7b0e3f637d44c54870d61e49886ff94e33c3ac56a035fd349c
[[ $(docker inspect --format '{{.Config.Image}}' "$backend") == "$backend_image" ]]
[[ $(docker inspect --format '{{.Config.Image}}' "$frontend") == "$frontend_image" ]]
[[ -f backend.env && ! -L backend.env ]]
work=$(mktemp -d /opt/gelion-catalog-open.XXXXXX)
cp -p backend.env "$work/backend.env.previous"
stopped=0
writer_locked=0
temporary=''
replace_env() {
  temporary=$(mktemp /opt/gelion/.backend-open.XXXXXX) || return 1
  install -m 0600 -o root -g root "$1" "$temporary" || return 1
  mv -T -f -- "$temporary" /opt/gelion/backend.env || return 1
  temporary=''
}
cleanup() {
  result=$?
  trap - EXIT
  if [[ $result != 0 && $stopped == 1 ]]; then
    touch maintenance
    recovered=1
    compose stop -t 30 backend >>"$work/private.log" 2>&1 || recovered=0
    if [[ $writer_locked == 0 ]]; then
      if writers_lock; then writer_locked=1; else recovered=0; fi
    fi
    if [[ $recovered == 1 ]]; then replace_env "$work/backend.env.previous" || recovered=0; fi
    if [[ $writer_locked == 1 ]]; then writers_unlock; writer_locked=0; fi
    if [[ $recovered == 1 ]]; then compose up -d --no-deps --force-recreate --pull never --wait --wait-timeout 180 backend >>"$work/private.log" 2>&1 || recovered=0; fi
    printf 'Opening failed; maintenance retained, configuration recovery=%s\n' "$recovered"
  fi
  if [[ $writer_locked == 1 ]]; then writers_unlock; fi
  if [[ -n $temporary ]]; then rm -f -- "$temporary"; fi
  printf 'Catalog opening exit=%s; private evidence: %s\n' "$result" "$work"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
check_runtime() {
  # shellcheck disable=SC2016 # JavaScript operators/credentials stay inside Node.
  compose exec -T backend node -e '
    const m=require("mongoose");
    (async()=>{
      const e=process.env;
      if(e.IMPORT_WORKER_ENABLED!==process.argv[1]||e.CATALOG_READER_MODE!=="persistent"||
        e.IMPORT_UPLOAD_ROOT!=="/var/lib/gelion/uploads"||e.IMPORT_7Z_PATH!=="/usr/bin/7z"||
        e.MEDIA_ROOT!=="/var/lib/gelion/media"||e.COMMERCE_ML_PRICE_TYPE_ID!=="841092a8-e3d3-11e6-ab94-d017c2d57ada")throw Error("RUNTIME_SETTINGS");
      try {
        await m.connect(e.MONGO_URI,{autoIndex:false,autoCreate:false,serverSelectionTimeoutMS:10000});
        const db=m.connection.db;
        const migration=await db.collection("catalog_migrations").findOne({_id:"production-copy-20261231",status:"complete",
          planHash:"2a3478fd2e2c16d540aad3dc28e1323bc5f1a1f4421636fbe564f9dc48ba8fb3",
          sourceHash:"7c7c73dfd042e5b51c92a79fb58406f95e3b267fcc7334267e39d77442f52e02"});
        const state=await db.collection("catalog_state").findOne({_id:"catalog"});
        const jobs=await db.collection("import_jobs").countDocuments({state:{$nin:["applied","failed","cancelled"]}});
        if(!migration||state?.activeImportId!=="initial-production-copy-20261231")throw Error("MIGRATION_NOT_READY");
        if(state.activeJobId||jobs)throw Error("PENDING_IMPORTS");
      } finally {await m.disconnect();}
    })().catch(error=>{
      const codes=new Set(["RUNTIME_SETTINGS","MIGRATION_NOT_READY","PENDING_IMPORTS"]);
      console.error(codes.has(error.message)?error.message:"RUNTIME_CHECK_FAILED");process.exitCode=1;
    });
  ' "$1" >>"$work/private.log" 2>&1
}
check_runtime false
python3 - "$work" <<'PY'
import pathlib, sys
work = pathlib.Path(sys.argv[1])
lines = (work / 'backend.env.previous').read_bytes().splitlines(keepends=True)
assert sum(line.strip() == b'IMPORT_WORKER_ENABLED=false' for line in lines) == 1
with (work / 'backend.env.new').open('xb') as output:
    output.writelines(line.replace(b'IMPORT_WORKER_ENABLED=false', b'IMPORT_WORKER_ENABLED=true')
                      if line.strip() == b'IMPORT_WORKER_ENABLED=false' else line for line in lines)
PY
stopped=1
compose stop -t 30 backend >>"$work/private.log" 2>&1
writers_lock
writer_locked=1
cmp -s backend.env "$work/backend.env.previous"
replace_env "$work/backend.env.new"
writers_unlock
writer_locked=0
compose up -d --no-deps --force-recreate --pull never --wait --wait-timeout 180 backend >>"$work/private.log" 2>&1
backend=$(compose ps -q backend)
[[ $(docker inspect --format '{{.Config.Image}}' "$backend") == "$backend_image" ]]
check_runtime true
curl --fail --silent --show-error --max-time 15 http://127.0.0.1:5000/health/ready >/dev/null
[[ $(curl --silent --show-error --max-time 15 -o /dev/null -w '%{http_code}' https://gelionaqua.ru/api/catalog-tree) == 503 ]]
rm -f maintenance
[[ $(curl --silent --show-error --max-time 15 -o /dev/null -w '%{http_code}' https://gelionaqua.ru/api/catalog-tree) == 200 ]]
curl --fail --silent --show-error --max-time 20 https://gelionaqua.ru/catalog/PVC >/dev/null
stopped=0
echo 'Catalog API opened; persistent reader and import worker enabled; backup timer retained'
