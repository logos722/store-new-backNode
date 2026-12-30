#!/usr/bin/env bash
# Prepare AC-21 on an existing VPS using its CURRENT immutable image and env.
# Does not enable uploads/media/worker or publish/deploy a new application image.
source /opt/gelion/bin/common.sh
[[ $EUID == 0 && $# == 1 ]] || exit 77
candidate=$(realpath -e -- "$1")
[[ -d $candidate && $candidate != /opt/gelion ]] || exit 65
for file in compose.yml https.conf prepare-storage.sh; do
  [[ -f $candidate/$file && ! -L $candidate/$file ]] || exit 65
done
# New writers need AC-22 backup. This operation only prepares their infrastructure.
if grep -Eq '^(IMPORT_UPLOAD_ROOT|MEDIA_ROOT)=.+|^IMPORT_WORKER_ENABLED=true$' backend.env; then
  echo 'Configured writers require a separate coordinated rollout' >&2
  exit 65
fi
install -m 0755 -o root -g root "$candidate/prepare-storage.sh" /opt/gelion/bin/prepare-storage.sh
# It acquires/releases the same lock in its own process before our config lock.
/opt/gelion/bin/prepare-storage.sh
lock
# Refuse a changed server baseline rather than overwrite unreviewed host edits.
(cd / && sha256sum --check --status "$candidate/server-before.sha256")
[[ ! -e maintenance ]] || { echo 'Maintenance already active' >&2; exit 65; }
nginx -t
before=$(mktemp -d /opt/gelion/state/ac21-before.XXXXXX)
cp -p compose.yml "$before/compose.yml"
cp -p /etc/nginx/sites-available/gelion-https "$before/https.conf"
install -m 0644 "$candidate/compose.yml" compose.ac21-candidate.yml
docker compose --env-file images.env -f compose.ac21-candidate.yml config --quiet
recreated=0
rollback() {
  trap - ERR INT TERM
  touch /opt/gelion/maintenance
  restored=1
  cp -p "$before/compose.yml" compose.yml
  cp -p "$before/https.conf" /etc/nginx/sites-available/gelion-https
  if [[ $recreated == 1 ]]; then
    compose up -d --no-deps --force-recreate --wait --wait-timeout 180 backend || restored=0
  fi
  if ! nginx -t || ! systemctl reload nginx; then restored=0; fi
  rm -f /opt/gelion/compose.ac21-candidate.yml
  if [[ $restored == 1 ]]; then
    rm -f /opt/gelion/maintenance
    echo "AC-21 setup failed; previous configuration restored from $before" >&2
  else
    echo "AC-21 rollback incomplete; maintenance retained, inspect $before" >&2
  fi
  exit 1
}
trap rollback ERR INT TERM
install -m 0644 compose.ac21-candidate.yml compose.yml
install -m 0644 "$candidate/https.conf" /etc/nginx/sites-available/gelion-https
nginx -t
touch maintenance
recreated=1
compose up -d --no-deps --force-recreate --wait --wait-timeout 180 backend
curl -fsS --max-time 20 http://127.0.0.1:5000/health/ready >/dev/null
systemctl reload nginx
rm -f maintenance compose.ac21-candidate.yml
curl -fsS --max-time 20 https://gelionaqua.ru/health/ready >/dev/null
curl -fsS --max-time 20 https://gelionaqua.ru/api/categories >/dev/null
trap - ERR INT TERM
echo "AC-21 infrastructure prepared; previous configuration: $before"
echo 'Application image/env unchanged; production writers remain disabled pending release and AC-22'
