#!/usr/bin/env bash
# Read-only production plan/config preflight. Does not stop services or write DB/config.
set -Eeuo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077
[[ $EUID == 0 && $# == 0 ]] || exit 64
stage=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
[[ $stage == /home/gelion-admin/ac24-cutover-preflight-* ]] || exit 65
cd /opt/gelion
exec 9>/run/lock/gelion.lock
flock -w 60 9
[[ ! -e maintenance ]]
[[ $(systemctl is-active gelion-backup.timer) == active ]]
[[ $(systemctl is-enabled gelion-backup.timer) == enabled ]]
[[ $(systemctl show -p Result --value gelion-backup.service) == success ]]
age=$(( $(date -u +%s) - $(cat state/backup-success) ))
[[ $age -ge 0 && $age -le 86400 ]]
work=$(mktemp -d /opt/gelion-cutover-preflight.XXXXXX)
cleanup() {
  result=$?
  trap - EXIT
  printf 'Preflight exit=%s; private evidence: %s\n' "$result" "$work"
  exit "$result"
}
trap cleanup EXIT
for file in plan.json catalog-cutover-probe.cjs; do
  [[ -f $stage/$file && ! -L $stage/$file ]]
  install -m 0600 "$stage/$file" "$work/$file"
done
# Exact reviewed bytes: file checksum differs from the semantic plan fingerprint.
expected_plan=23289a8e14764b2a692d2a29d541bd7ec02eda189ac266fc741d64744631697d
expected_probe=9fd4729910024e88f11972e9b4947dbce3b52816642e1f6c47169320967cc1f2
actual=$(sha256sum "$work/plan.json")
[[ ${actual%% *} == "$expected_plan" ]]
actual=$(sha256sum "$work/catalog-cutover-probe.cjs")
[[ ${actual%% *} == "$expected_probe" ]]
python3 - "$work" <<'PY'
import base64, pathlib, sys
work = pathlib.Path(sys.argv[1])
encoded = base64.b64encode((work / 'plan.json').read_bytes()).decode('ascii')
program = 'const cutoverPlan = JSON.parse(Buffer.from("' + encoded + '", "base64").toString("utf8"));\n'
program += (work / 'catalog-cutover-probe.cjs').read_text() + '\n'
program += '''
(async () => {
  await mongoose.connect(process.env.MONGO_URI, {autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 10000});
  try {console.log(JSON.stringify(await inspectCutover(mongoose.connection.db, cutoverPlan)));}
  finally {await mongoose.disconnect();}
})().catch(error => {
  const code = error?.code || error?.message;
  console.error('Preflight failed:', typeof code === 'string' && /^[A-Z_]{1,70}$/.test(code) ? code : 'PREFLIGHT_FAILED');
  process.exitCode = 1;
});
'''
(work / 'run.cjs').write_text(program)
PY
backend=$(docker compose --env-file images.env -f compose.yml ps -q backend)
[[ $backend =~ ^[a-f0-9]{12,64}$ ]]
curl --fail --silent --max-time 15 http://127.0.0.1:5000/health/ready >/dev/null
docker exec -i "$backend" node <"$work/run.cjs" >"$work/report.json" 2>"$work/private.log"
# Only output a structured report from the reviewed probe, never the generated program.
python3 - "$work/report.json" <<'PY'
import json, sys
report = json.load(open(sys.argv[1]))
assert report['preflight'] == 'passed' and report['sourceUnchanged'] is True
print(json.dumps(report, ensure_ascii=False))
PY
docker inspect --format 'Backend image: {{.Config.Image}}; image ID: {{.Image}}' "$backend"
echo 'Read-only preparation completed; migration/configuration/import workers were not changed'
