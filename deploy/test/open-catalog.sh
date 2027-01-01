#!/usr/bin/env bash
# Confined Linux fixture: real flock and env writes, mocked services/HTTP/DB probe.
set -Eeuo pipefail
[[ $EUID == 0 ]] || exit 77
root=$(cd "$(dirname "$0")/../.." && pwd)
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
mkdir "$fixture/mock"
cat >"$fixture/mock/systemctl" <<'SH'
#!/usr/bin/env bash
if [[ $1 == is-active ]]; then echo active; elif [[ $1 == is-enabled ]]; then echo enabled; else exit 99; fi
SH
cat >"$fixture/mock/docker" <<'SH'
#!/usr/bin/env bash
echo "$*" >>"$CASE/docker.calls"
if [[ $* == *'ps -q backend'* ]]; then printf '%064d\n' 0
elif [[ $* == *'ps -q frontend'* ]]; then printf '%064d\n' 1
elif [[ $1 == inspect ]]; then
  if [[ $SCENARIO == wrong-image ]]; then echo wrong-image
  elif [[ ${@: -1} == "$(printf '%064d' 1)" ]]; then echo ghcr.io/logos722/store-new@sha256:65c56c6b474acf7b0e3f637d44c54870d61e49886ff94e33c3ac56a035fd349c
  else echo ghcr.io/logos722/store-new-backnode@sha256:046cb1c8176363c2379e8b0cc75c4ee8b98aee4a3b857c6387f3aff1cbace616; fi
elif [[ $* == *'exec -T backend node -e'* ]]; then
  if [[ ${@: -1} == false && $SCENARIO == pending-job ]]; then exit 1; fi
  if [[ ${@: -1} == true && $SCENARIO == runtime-failure ]]; then exit 1; fi
  grep -q "^IMPORT_WORKER_ENABLED=${@: -1}$" "$CASE/host/backend.env"
elif [[ $* == *'up -d '* && $SCENARIO == startup-failure && ! -e $CASE/failed ]]; then
  touch "$CASE/failed"; exit 1
fi
SH
cat >"$fixture/mock/curl" <<'SH'
#!/usr/bin/env bash
if [[ $* == *'/health/ready'* && $SCENARIO == private-health ]]; then exit 22; fi
if [[ $* == *'%{http_code}'* ]]; then
  if [[ -e $CASE/host/maintenance ]]; then
    if [[ $SCENARIO == public-before ]]; then printf 502; else printf 503; fi
  else
    if [[ $SCENARIO == public-after ]]; then printf 502; else printf 200; fi
  fi
fi
SH
chmod +x "$fixture/mock/"*
for scenario in success wrong-image pending-job duplicate-env startup-failure runtime-failure private-health public-before public-after; do
  export CASE="$fixture/$scenario" SCENARIO="$scenario"
  mkdir -p "$CASE/host/bin" "$CASE/host/coordination" "$CASE/stage" "$CASE/host-cutover.vpY2nU"
  chmod 700 "$CASE/host-cutover.vpY2nU"
  touch "$CASE/host-cutover.vpY2nU/verified" "$CASE/host/coordination/writers.lock" "$CASE/host/maintenance"
  printf 'MONGO_URI=PRIVATE_SENTINEL\nCATALOG_READER_MODE=persistent\nIMPORT_WORKER_ENABLED=false\n' >"$CASE/host/backend.env"
  if [[ $scenario == duplicate-env ]]; then echo IMPORT_WORKER_ENABLED=false >>"$CASE/host/backend.env"; fi
  cp "$CASE/host/backend.env" "$CASE/initial.env"
  python3 - "$root" "$CASE" "$fixture/mock" <<'PY'
import hashlib, pathlib, sys
root, target, mock = map(pathlib.Path, sys.argv[1:])
common = (root / 'deploy/bin/common.sh').read_text().replace('/opt/gelion', str(target / 'host')).replace('/run/lock/gelion.lock', str(target / 'lock'))
common = common.replace('export PATH=/usr/sbin:', 'export PATH=' + str(mock) + ':/usr/sbin:')
(target / 'host/bin/common.sh').write_text(common)
text = (root / 'deploy/bin/open-catalog.sh').read_text().replace('/opt/gelion', str(target / 'host'))
text = text.replace('/home/gelion-admin/ac24-catalog-open-*', str(target / 'stage'))
text = text.replace('export PATH=/usr/sbin:', 'export PATH=' + str(mock) + ':/usr/sbin:')
text = text.replace('e80412c37999a5484452726de6b9543fa836a159047273cf09c77a569e4a3e6c', hashlib.sha256(common.encode()).hexdigest())
(target / 'stage/open-catalog.sh').write_text(text)
PY
  if bash "$CASE/stage/open-catalog.sh" >"$CASE/report" 2>&1; then
    [[ $scenario == success && ! -e $CASE/host/maintenance ]]
    grep -q '^IMPORT_WORKER_ENABLED=true$' "$CASE/host/backend.env"
    grep -q '^CATALOG_READER_MODE=persistent$' "$CASE/host/backend.env"
    grep -q '^MONGO_URI=PRIVATE_SENTINEL$' "$CASE/host/backend.env"
  else
    [[ $scenario != success && -f $CASE/host/maintenance ]]
    cmp "$CASE/initial.env" "$CASE/host/backend.env"
  fi
  if grep -q PRIVATE_SENTINEL "$CASE/report"; then exit 1; fi
done
echo 'Catalog opening: approved baseline, worker transition, public gating and configuration rollback passed'
