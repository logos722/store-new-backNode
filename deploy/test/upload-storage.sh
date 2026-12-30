#!/usr/bin/env bash
# Root is needed only for testing the real UID1000 directory preparation in /tmp.
set -euo pipefail
[[ $EUID == 0 ]] || exit 77
root=$(cd "$(dirname "$0")/.." && pwd)
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
mkdir -p "$fixture/host/bin" "$fixture/host/state" "$fixture/host/data" "$fixture/mock" "$fixture/stage" "$fixture/nginx"
sed "s|/opt/gelion|$fixture/host|g; s|/run/lock/gelion.lock|$fixture/lock|g; s|export PATH=.*|export PATH=$fixture/mock:/usr/bin:/bin|" "$root/bin/common.sh" >"$fixture/host/bin/common.sh"
sed "s|/opt/gelion|$fixture/host|g" "$root/bin/prepare-storage.sh" >"$fixture/stage/prepare-storage.sh"
sed "s|/opt/gelion|$fixture/host|g; s|/etc/nginx/sites-available/gelion-https|$fixture/nginx/https.conf|g" "$root/bin/configure-upload-storage.sh" >"$fixture/configure.sh"
cat >"$fixture/mock/docker" <<'SH'
#!/usr/bin/env bash
echo "$*" >>docker.calls
if [[ $* == *'up -d'* && -f fail-update ]]; then
  rm fail-update
  exit 1
fi
if [[ $* == *'up -d'* && -f fail-always ]]; then exit 1; fi
SH
for utility in nginx systemctl; do printf '#!/bin/sh\nexit 0\n' >"$fixture/mock/$utility"; done
cat >"$fixture/mock/curl" <<'SH'
#!/usr/bin/env bash
if [[ $* == *https://* && -f fail-public ]]; then
  touch fail-always
  exit 1
fi
SH
chmod +x "$fixture/mock/"*
printf 'original compose\n' >"$fixture/host/compose.yml"
printf 'original nginx\n' >"$fixture/nginx/https.conf"
printf 'candidate compose\n' >"$fixture/stage/compose.yml"
printf 'candidate nginx\n' >"$fixture/stage/https.conf"
printf 'IMPORT_WORKER_ENABLED=false\n' >"$fixture/host/backend.env"
sha256sum "$fixture/host/compose.yml" "$fixture/nginx/https.conf" >"$fixture/stage/server-before.sha256"
bash "$fixture/configure.sh" "$fixture/stage"
cmp "$fixture/host/compose.yml" "$fixture/stage/compose.yml"
cmp "$fixture/nginx/https.conf" "$fixture/stage/https.conf"
[[ $(stat -c '%a:%u:%g' "$fixture/host/data/uploads") == 700:1000:1000 ]]
[[ $(stat -c '%a:%u:%g' "$fixture/host/data/media") == 700:1000:1000 ]]
[[ ! -e $fixture/host/maintenance ]]
echo keep >"$fixture/host/data/media/existing"
sha256sum "$fixture/host/compose.yml" "$fixture/nginx/https.conf" >"$fixture/stage/server-before.sha256"
cp "$fixture/host/compose.yml" "$fixture/expected-compose"
cp "$fixture/nginx/https.conf" "$fixture/expected-nginx"
echo 'second candidate' >>"$fixture/stage/compose.yml"
echo 'second candidate' >>"$fixture/stage/https.conf"
touch "$fixture/host/fail-update"
if bash "$fixture/configure.sh" "$fixture/stage"; then echo 'Expected setup failure'; exit 1; fi
[[ ! -e $fixture/host/maintenance && -f $fixture/host/data/media/existing ]]
cmp "$fixture/host/compose.yml" "$fixture/expected-compose"
cmp "$fixture/nginx/https.conf" "$fixture/expected-nginx"
touch "$fixture/host/fail-always"
if bash "$fixture/configure.sh" "$fixture/stage"; then exit 1; fi
[[ -f $fixture/host/maintenance ]]
rm "$fixture/host/maintenance" "$fixture/host/fail-always"
touch "$fixture/host/fail-public"
if bash "$fixture/configure.sh" "$fixture/stage"; then exit 1; fi
[[ -f $fixture/host/maintenance ]]
rm "$fixture/host/maintenance" "$fixture/host/fail-public" "$fixture/host/fail-always"
# A configured writer and a changed host baseline both stop before recreation.
calls=$(wc -l <"$fixture/host/docker.calls")
printf 'IMPORT_WORKER_ENABLED=true\n' >"$fixture/host/backend.env"
if bash "$fixture/configure.sh" "$fixture/stage"; then exit 1; fi
[[ $(wc -l <"$fixture/host/docker.calls") == "$calls" ]]
printf 'IMPORT_WORKER_ENABLED=false\n' >"$fixture/host/backend.env"
echo changed >>"$fixture/host/compose.yml"
if bash "$fixture/configure.sh" "$fixture/stage"; then exit 1; fi
[[ $(wc -l <"$fixture/host/docker.calls") == "$calls" ]]
# Directory symlinks are rejected rather than followed/chowned.
mv "$fixture/host/data/uploads" "$fixture/host/data/original-uploads"
ln -s "$fixture/host/data/original-uploads" "$fixture/host/data/uploads"
if bash "$fixture/stage/prepare-storage.sh"; then exit 1; fi
if grep -Eq ' down|up -d.* (frontend|mongo)$' "$fixture/host/docker.calls"; then exit 1; fi
echo 'Upload storage preparation, rollback, writer/baseline guards and symlink rejection passed'
