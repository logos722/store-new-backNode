const mongoose = require('mongoose');

function parseArgs(args) {
  if (args.length === 1 && args[0] === '--help') return { command: 'help' };
  const [command, ...rest] = args;
  if (!['status', 'retry'].includes(command)) throw new Error('Expected status or retry');
  const options = { command, limit: 20, staleMinutes: 15, check: false, confirmed: false };
  const seen = new Set();
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (seen.has(flag)) throw new Error('Duplicate option');
    seen.add(flag);
    if (command === 'status' && flag === '--check') options.check = true;
    else if (command === 'retry' && flag === '--confirm') options.confirmed = true;
    else if (command === 'retry' && flag === '--order') options.orderId = rest[++i];
    else if (command === 'status' && ['--limit', '--stale-minutes'].includes(flag)) {
      const raw = rest[++i];
      if (!/^\d+$/.test(raw || '')) throw new Error('Invalid numeric option');
      options[flag === '--limit' ? 'limit' : 'staleMinutes'] = Number(raw);
    } else throw new Error('Unknown option');
  }
  if (options.limit < 1 || options.limit > 100 || options.staleMinutes < 1 || options.staleMinutes > 10080)
    throw new Error('Report bounds exceeded');
  if (command === 'retry' && (!options.confirmed || !/^[a-f\d]{24}$/i.test(options.orderId || '')))
    throw new Error('retry requires --order OBJECT_ID --confirm');
  return options;
}

async function main(args = process.argv.slice(2)) {
  let options;
  try { options = parseArgs(args); }
  catch { console.error('Invalid arguments. Use --help.'); return 1; }
  if (options.command === 'help') {
    console.log('status [--limit 1..100] [--stale-minutes 1..10080] [--check]\nretry --order OBJECT_ID --confirm\nExit: 0=OK, 1=invalid/unavailable/not-failed, 2=failed or stale (--check).');
    return 0;
  }
  require('dotenv').config({ quiet: true });
  if (!process.env.MONGO_URI) { console.error('MONGO_URI is required'); return 1; }
  try {
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false,
      serverSelectionTimeoutMS: 5000, socketTimeoutMS: 10000 });
    const { notificationReport, retryFailedNotification } = require('../services/order-notification-ops');
    if (options.command === 'status') {
      const report = await notificationReport(options);
      console.log(JSON.stringify(report, null, 2));
      return options.check && report.attentionRequired ? 2 : 0;
    }
    const queued = await retryFailedNotification(options.orderId);
    console.log(JSON.stringify({ queued, orderId: options.orderId }));
    return queued ? 0 : 1;
  } catch { console.error('Notification operation unavailable; check database access/configuration.'); return 1; }
  finally { await mongoose.disconnect(); }
}
if (require.main === module) main().then(code => { process.exitCode = code; });
module.exports = { parseArgs, main };
