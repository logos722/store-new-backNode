#!/usr/bin/env bash
# Install only the reviewed deploy helper; never open maintenance or change images.
set -Eeuo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077
[[ $EUID == 0 && $# == 0 ]] || exit 64
stage=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
[[ $stage == /home/gelion-admin/ac24-deploy-maintenance-* ]] || exit 65
verify_hash() {
  local actual
  [[ -f $1 && ! -L $1 ]]
  actual=$(sha256sum "$1")
  [[ ${actual%% *} == "$2" ]]
}
verify_hash /opt/gelion/bin/common.sh e80412c37999a5484452726de6b9543fa836a159047273cf09c77a569e4a3e6c
source /opt/gelion/bin/common.sh
lock
verify_hash /opt/gelion/bin/deploy.sh 3f15a002c39441a2933adc2a3c8e10f566af62b1e53291e6f7a61d8c86d93d5e
verify_hash /opt/gelion/compose.yml 5c3544e809e9ec3910231cedecb51191e676506bf025f153344a683a9e889798
[[ -f maintenance && ! -L maintenance ]]
work=$(mktemp -d /opt/gelion-deploy-maintenance.XXXXXX)
temporary=''
cleanup() {
  result=$?
  trap - EXIT
  if [[ -n $temporary ]]; then rm -f -- "$temporary"; fi
  printf 'Deploy helper installation exit=%s; previous version: %s\n' "$result" "$work/deploy.sh.previous"
  exit "$result"
}
trap cleanup EXIT
[[ -f $stage/deploy.sh && ! -L $stage/deploy.sh ]]
install -m 0600 "$stage/deploy.sh" "$work/deploy.sh"
verify_hash "$work/deploy.sh" a9aff0fc5953d8799aefcbeabd58cee7fd70eb70b928fe5ef414862e61fc8248
bash -n "$work/deploy.sh"
cp -p /opt/gelion/bin/deploy.sh "$work/deploy.sh.previous"
temporary=$(mktemp /opt/gelion/bin/.deploy-stage.XXXXXX)
install -m 0755 -o root -g root "$work/deploy.sh" "$temporary"
mv -T -f -- "$temporary" /opt/gelion/bin/deploy.sh
temporary=''
echo 'Maintenance-aware deploy helper installed; images, backend and maintenance unchanged'
