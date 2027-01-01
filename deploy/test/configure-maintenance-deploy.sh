#!/usr/bin/env bash
set -Eeuo pipefail
[[ $EUID == 0 ]] || exit 77
root=$(cd "$(dirname "$0")/../.." && pwd)
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
for scenario in success changed-baseline missing-maintenance changed-payload; do
  target="$fixture/$scenario"
  mkdir -p "$target/host/bin" "$target/stage"
  printf 'olddeploy\n' >"$target/host/bin/deploy.sh"
  printf 'compose\n' >"$target/host/compose.yml"
  printf 'images-sentinel\n' >"$target/host/images.env"
  touch "$target/host/maintenance"
  cp "$root/deploy/bin/deploy.sh" "$target/stage/deploy.sh"
  python3 - "$root" "$target" <<'PY'
import hashlib, pathlib, sys
root, target = map(pathlib.Path, sys.argv[1:])
common = (root / 'deploy/bin/common.sh').read_text().replace('/opt/gelion', str(target / 'host')).replace('/run/lock/gelion.lock', str(target / 'lock'))
(target / 'host/bin/common.sh').write_text(common)
script = (root / 'deploy/bin/configure-maintenance-deploy.sh').read_text().replace('/opt/gelion', str(target / 'host'))
script = script.replace('/home/gelion-admin/ac24-deploy-maintenance-*', str(target / 'stage'))
for path, digest in [('bin/common.sh','e80412c37999a5484452726de6b9543fa836a159047273cf09c77a569e4a3e6c'),
                     ('bin/deploy.sh','3f15a002c39441a2933adc2a3c8e10f566af62b1e53291e6f7a61d8c86d93d5e'),
                     ('compose.yml','5c3544e809e9ec3910231cedecb51191e676506bf025f153344a683a9e889798')]:
    script = script.replace(digest, hashlib.sha256((target / 'host' / path).read_bytes()).hexdigest())
(target / 'stage/configure-maintenance-deploy.sh').write_text(script)
PY
  if [[ $scenario == changed-baseline ]]; then echo changed >"$target/host/bin/deploy.sh"; fi
  if [[ $scenario == missing-maintenance ]]; then rm "$target/host/maintenance"; fi
  if [[ $scenario == changed-payload ]]; then echo '# changed' >>"$target/stage/deploy.sh"; fi
  before=$(sha256sum "$target/host/bin/deploy.sh")
  if bash "$target/stage/configure-maintenance-deploy.sh" >"$target/result.log" 2>&1; then
    [[ $scenario == success ]]
    cmp "$root/deploy/bin/deploy.sh" "$target/host/bin/deploy.sh"
    previous=$(find "$target" -name deploy.sh.previous)
    [[ $(cat "$previous") == olddeploy ]]
  else
    [[ $scenario != success && $(sha256sum "$target/host/bin/deploy.sh") == "$before" ]]
  fi
  [[ $(cat "$target/host/images.env") == images-sentinel ]]
  if [[ $scenario != missing-maintenance ]]; then [[ -f $target/host/maintenance ]]; fi
done
echo 'Maintenance deploy installer: exact baseline/payload, previous version and config preservation passed'
