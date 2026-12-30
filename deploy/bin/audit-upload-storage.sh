#!/usr/bin/env bash
# Sanitized root diagnostics: never print env values, container Env or order data.
set -euo pipefail
[[ $EUID == 0 ]] || exit 77
cd /opt/gelion
compose() { docker compose --env-file images.env -f compose.yml "$@"; }
compose config --quiet
docker ps --format '{{.Names}} {{.Image}} {{.Status}}'
backend=$(compose ps -q backend)
[[ -n $backend ]]
docker inspect --format 'Memory={{.HostConfig.Memory}} Init={{.HostConfig.Init}} StopTimeout={{.Config.StopTimeout}} User={{.Config.User}} CapDrop={{json .HostConfig.CapDrop}} SecurityOpt={{json .HostConfig.SecurityOpt}}' "$backend"
docker inspect --format '{{range .Mounts}}{{println .Source "->" .Destination "RW=" .RW}}{{end}}' "$backend"
docker stats --no-stream --format '{{.Name}} {{.MemUsage}} {{.MemPerc}}'
for directory in /opt/gelion/data/uploads /opt/gelion/data/media; do
  if [[ -d $directory ]]; then stat -c '%a %u:%g %n' "$directory"; else printf 'Missing %s\n' "$directory"; fi
done
df -h /opt/gelion
free -m
nginx -t
for timer in gelion-backup.timer gelion-check.timer; do
  printf '%s: ' "$timer"
  systemctl is-active "$timer" || true
done
if [[ -f state/backup-success ]]; then stat -c '%y %n' state/backup-success; else echo 'No backup-success marker'; fi
for file in backup.env secrets/restic-password; do
  if [[ -s $file ]]; then printf '%s present\n' "$file"; else printf '%s absent\n' "$file"; fi
done
# Read only presence/feature flags inside the running app, without revealing values.
compose exec -T backend node -e '
  const fs = require("node:fs");
  const {spawnSync} = require("node:child_process");
  const result = {};
  for (const key of ["IMPORT_UPLOAD_ROOT", "IMPORT_7Z_PATH", "MEDIA_ROOT", "COMMERCE_ML_PRICE_TYPE_ID"])
    result[key + "_configured"] = Boolean(process.env[key]);
  result.workerEnabled = process.env.IMPORT_WORKER_ENABLED === "true";
  result.storageCheckDelivered = fs.existsSync("scripts/check-storage.cjs");
  result.archiverAvailable = spawnSync("/usr/bin/7z", ["i"], {timeout: 5000, stdio: "ignore"}).status === 0;
  console.log(JSON.stringify(result));
'
