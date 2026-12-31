# External monitor B-23

Workflow monitor.yml separates `Probe service` from `Notify transition`.
Probe performs the existing HTTPS/health/TLS checks. Notification compares the
probe result with the last completed run whose notification step succeeded.
Failed SMTP/API delivery is not acknowledged and can retry next run. Maintenance
skips the notification step, so it does not overwrite the acknowledged state.
History uses paginated workflow runs (up to 1000), explicit job/step names;
history/API failure stops notification rather than guessing a previous state.

Steady success/failure is quiet. First failure alerts; first success without a
checkpoint initializes quietly. Failure→success sends recovery. Migration from
old unnamed workflow steps starts without a checkpoint; recovery of a legacy
incident is not inferred. Do not rename monitor job/step names without migrating
the history reader. SMTP acknowledgement followed by runner failure can still
produce duplicate mail; exactly-once delivery and SLA are not promised.

Deployment checklist (not executed by these tests):

- Confirm MONITOR_ENABLED=true and actions:read, repository/run environment IDs.
- Configure MONITOR_SMTP_HOST/PORT/USER/PASS and MONITOR_EMAIL_FROM/TO secrets.
- On an approved maintenance window, use MONITOR_MAINTENANCE=true to suppress
  delivery; restore false afterwards. Probe still runs/fails visibly.
- Verify an approved failure/recovery in an isolated operational setup, delivery
  to the designated mailbox, and API/SMTP failure visibility in Actions logs.
- Schedule delays, disabled Actions, runner/API/SMTP outage can delay alerts.
  VPS systemd health/disk/TLS/backup-age checks cover a different layer; neither
  layer proves restore completeness or replaces an independent SLA monitor.

CLI: `node scripts/monitor.cjs --probe` probes only; `--notify` consumes
HEALTH_STATUS success/failure and configured GitHub/SMTP credentials. Default
invocation is probe-only. Never execute these commands as a local smoke against
production. Tests import pure functions and mock HTTP/TLS/SMTP; no real messages.
Local verification does not establish that production workflow is enabled.
