const nodemailer = require('nodemailer');

async function githubJson(resource) {
  const response = await fetch(`https://api.github.com/${resource}`, {
    headers: {
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('Monitoring history unavailable');
  return response.json();
}

async function previousAcknowledgedState(read = githubJson) {
  const repository = process.env.GITHUB_REPOSITORY;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository || '')) throw new Error('Invalid repository');
  for (let page = 1; page <= 10; page++) {
    const history = await read(`repos/${repository}/actions/workflows/monitor.yml/runs?per_page=100&page=${page}`);
    if (!Array.isArray(history.workflow_runs)) throw new Error('Invalid monitoring history');
    for (const run of history.workflow_runs) {
      if (run.status !== 'completed' || String(run.id) === process.env.GITHUB_RUN_ID) continue;
      if (!/^\d+$/.test(String(run.id))) throw new Error('Invalid run identifier');
      const report = await read(`repos/${repository}/actions/runs/${run.id}/jobs?per_page=100`);
      if (!Array.isArray(report.jobs) || report.total_count > 100) throw new Error('Invalid monitoring jobs');
      const monitor = report.jobs.find(job => job.name === 'monitor');
      const probe = monitor?.steps?.find(step => step.name === 'Probe service');
      const notification = monitor?.steps?.find(step => step.name === 'Notify transition');
      if (notification?.conclusion === 'success' && ['success', 'failure'].includes(probe?.conclusion)) {
        return probe.conclusion;
      }
    }
    if (history.workflow_runs.length < 100) return undefined;
  }
  throw new Error('Monitoring history limit reached');
}

async function sendTransition(state) {
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT),
    secure: process.env.SMTP_PORT === '465',
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000,
  });
  try {
    const result = await transporter.sendMail({
      from: process.env.EMAIL_FROM, to: process.env.EMAIL_TO,
      subject: state === 'failure' ? 'Gelion: external check failed' : 'Gelion: external check recovered',
      text: state === 'failure'
        ? 'Check HTTPS, application health and certificate expiry. See GitHub Actions logs.'
        : 'HTTPS, application health and certificate checks passed again. See GitHub Actions logs.',
    });
    if (!result.accepted?.length || result.rejected?.length) throw new Error('Notification not accepted');
  } finally {
    transporter.close?.();
  }
}

async function notifyTransition(state, { previous = previousAcknowledgedState, send = sendTransition } = {}) {
  if (!['success', 'failure'].includes(state)) throw new Error('Invalid probe state');
  const acknowledged = await previous();
  if (state !== acknowledged && (acknowledged !== undefined || state === 'failure')) {
    await send(state);
  }
}

module.exports = { previousAcknowledgedState, notifyTransition, sendTransition };
