#!/usr/bin/env bash
# Exercise orchestration/cleanup with confined Docker/restic fixtures, no VPS.
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'Run this fixture as root in an isolated Linux test environment'; exit 77; }
root=$(cd "$(dirname "$0")/../.." && pwd)
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
mkdir -p "$fixture/mock" "$fixture/host"
printf 'RESTIC_PASSWORD_FILE=/fixture-password\n' >"$fixture/host/backup.env"
printf 'fixture-env\n' >"$fixture/host/mongo.env"
printf 'fixture-init\n' >"$fixture/host/mongo-init.js"
printf 'production-sentinel\n' >"$fixture/host/production"
cat >"$fixture/mock/restic" <<'SH'
#!/usr/bin/env bash
if [[ $* == *'check --read-data'* ]]; then
  if [[ ${TEST_FAIL:-} == repository ]]; then echo 'privateFixtureFailure' >&2; exit 7; fi
elif [[ $* == *'snapshots --json'* ]]; then
  printf '[{"id":"%s","time":"2026-12-31T12:00:00Z"}]\n' "$(printf a%.0s {1..64})"
elif [[ $* == *'restore '* ]]; then
  destination=${!#}
  mkdir -p "$destination/var/lib/gelion-backup-current"
  cp "$TEST_RUN_ROOT/payload/"* "$destination/var/lib/gelion-backup-current/"
else exit 91
fi
SH
cat >"$fixture/mock/docker" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$TEST_RUN_ROOT/docker.calls"
if [[ $1 == start && $2 == *-app && ${TEST_FAIL:-} == application ]]; then echo 'privateFixtureFailure' >&2; exit 42; fi
if [[ $1 == exec && $* == *'/restore-tools/probe.cjs'* ]]; then
  directory=$(find "$TEST_RUN_ROOT" -maxdepth 1 -type d -name 'restore.*' -print -quit)
  printf '{"application":"passed","sourceManifest":false,"productsChecked":1}\n' >"$directory/report/summary.json"
elif [[ $1 == exec && $* == *'printf "MONGO_URI='* ]]; then
  printf 'MONGO_URI=mongodb://fixture:fixture@isolated/gelion\n'
elif [[ $1 == exec && $* == *'catalog_migrations.countDocuments'* ]]; then
  echo legacy
fi
SH
chmod +x "$fixture/mock/"*
for scenario in success repository application checksum; do
  case_root="$fixture/$scenario"
  mkdir -p "$case_root/stage" "$case_root/payload"
  cp "$root/deploy/checks/safe-backup-extract.py" "$case_root/stage/"
  cp "$root/deploy/checks/downloaded-restore-probe.cjs" "$case_root/stage/"
  cp "$root/scripts/restore-application.cjs" "$case_root/stage/"
  python3 - "$root" "$fixture" "$case_root" <<'PY'
import io, pathlib, sys, tarfile
root, fixture, case = map(pathlib.Path, sys.argv[1:])
text = (root / 'deploy/bin/restore-downloaded-backup.sh').read_text()
text = text.replace('/opt/gelion-local-restore.', str(case / 'restore.'))
text = text.replace('/opt/gelion', str(fixture / 'host'))
text = text.replace('/run/lock/gelion.lock', str(case / 'lock'))
text = text.replace('/home/gelion-admin/ac24-local-restore-*', str(case / 'stage'))
text = text.replace('export PATH=/usr/sbin:', 'export PATH=' + str(fixture / 'mock') + ':/usr/sbin:')
(case / 'stage/restore-downloaded-backup.sh').write_text(text)
with tarfile.open(case / 'stage/gelion-backup.tar', 'w') as archive:
    info = tarfile.TarInfo('config'); info.size = 7
    archive.addfile(info, io.BytesIO(b'fixture'))
with tarfile.open(case / 'payload/files.tar.gz', 'w:gz') as archive:
    for name in ['images', 'xml']:
        info = tarfile.TarInfo(name); info.type = tarfile.DIRTYPE
        archive.addfile(info)
(case / 'payload/mongo.archive.gz').write_bytes(b'fixture')
(case / 'payload/images.env').write_text('BACKEND_IMAGE=ghcr.io/logos722/store-new-backnode@sha256:' + 'b' * 64 + '\n')
PY
  (cd "$case_root/stage" && sha256sum gelion-backup.tar >gelion-backup.tar.sha256)
  if [[ $scenario == checksum ]]; then printf '%064d  gelion-backup.tar\n' 0 >"$case_root/stage/gelion-backup.tar.sha256"; fi
  export TEST_RUN_ROOT="$case_root" TEST_FAIL="$scenario"
  if bash "$case_root/stage/restore-downloaded-backup.sh" >"$case_root/output.log" 2>&1; then
    [[ $scenario == success ]]
    grep -q 'sourceManifest":false' "$case_root/output.log"
    grep -q 'No source manifest' "$case_root/output.log"
  else [[ $scenario != success ]]; fi
  if grep -q privateFixtureFailure "$case_root/output.log"; then exit 1; fi
  if find "$case_root" -name app.env -print | grep -q .; then exit 1; fi
  if [[ $scenario == success || $scenario == application ]]; then
    grep -q 'network create --internal' "$case_root/docker.calls"
    grep -q 'network rm ' "$case_root/docker.calls"
    grep -q 'rm -f .*app' "$case_root/docker.calls"
    grep -q 'rm -f .*mongo' "$case_root/docker.calls"
    if grep -Eq '(^| )(-p|--publish|compose|stop)( |$)' "$case_root/docker.calls"; then exit 1; fi
  else [[ ! -e $case_root/docker.calls ]]; fi
  [[ $(cat "$fixture/host/production") == production-sentinel ]]
done
echo 'Downloaded repository checksum, explicit local source, isolated containers and failure cleanup passed'
