const mongoose = require('mongoose');
const {normalizeStaffEmail, authenticateAdmin, changeStaffAccess} = require('../services/staff-access');

function parseArgs(args) {
  if (args.length === 1 && args[0] === '--help') return {command: 'help'};
  const [command, ...rest] = args;
  if (!['bootstrap', 'create', 'reset-password', 'block', 'unblock', 'revoke'].includes(command)) {
    throw new Error('Unknown command');
  }
  const options = {command};
  const allowed = new Set(['--email', '--confirm']);
  if (command !== 'bootstrap') allowed.add('--actor');
  if (['bootstrap', 'create'].includes(command)) allowed.add('--name');
  if (command === 'create') allowed.add('--role');
  const seen = new Set();
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (!allowed.has(flag) || seen.has(flag)) throw new Error('Invalid option');
    seen.add(flag);
    if (flag === '--confirm') options.confirmed = true;
    else {
      const value = rest[++i];
      if (!value || value.startsWith('--')) throw new Error('Missing option value');
      options[flag.slice(2)] = value;
    }
  }
  if (!options.confirmed || !options.email || (command !== 'bootstrap' && !options.actor) ||
      (['bootstrap', 'create'].includes(command) && !options.name?.trim()) ||
      (command === 'create' && !['staff', 'admin'].includes(options.role))) {
    throw new Error('Missing required options');
  }
  return options;
}

// TTY-only, no echo, no command-line/env/file password transport. Raw mode also
// prevents control characters or pasted newlines from reaching a shell/history.
function promptSecret(label, input = process.stdin, output = process.stderr) {
  if (!input.isTTY || !output.isTTY || !input.setRawMode) throw new Error('Interactive terminal required');
  return new Promise((resolve, reject) => {
    let value = '';
    const wasRaw = input.isRaw;
    output.write(label + ': ');
    input.setRawMode(true);
    input.setEncoding('utf8');
    input.resume();
    const finish = error => {
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.setRawMode(Boolean(wasRaw));
      input.pause();
      output.write('\n');
      if (error) reject(error);
      else resolve(value);
    };
    const onEnd = () => finish(new Error('Input closed'));
    const onData = chunk => {
      if (chunk === '\r' || chunk === '\n') return finish();
      if (chunk === '\u0003' || chunk === '\u0004') return finish(new Error('Cancelled'));
      if (chunk === '\u007f' || chunk === '\b') {value = Array.from(value).slice(0, -1).join(''); return;}
      if (/[\u0000-\u001f\u007f]/.test(chunk) || value.length + chunk.length > 1024) {
        return finish(new Error('Invalid terminal input'));
      }
      value += chunk;
    };
    input.on('data', onData);
    input.once('end', onEnd);
  });
}

const help = `Controlled staff access (run from an operator terminal):
bootstrap --email EMAIL --name NAME --confirm
create --actor ADMIN_EMAIL --email EMAIL --name NAME --role staff|admin --confirm
reset-password|block|unblock|revoke --actor ADMIN_EMAIL --email EMAIL --confirm
Passwords are requested without echo; never pass them in arguments or environment.
Bootstrap works only on empty staff storage. No public buyer accounts are changed.`;

async function main(args = process.argv.slice(2), ask = promptSecret) {
  let options;
  try {
    options = parseArgs(args);
    if (options.command === 'help') {console.log(help); return 0;}
    options.email = await normalizeStaffEmail(options.email);
    if (options.actor) options.actor = await normalizeStaffEmail(options.actor);
  } catch {console.error('Invalid arguments. Use --help.'); return 1;}
  require('dotenv').config({quiet: true});
  if (!process.env.MONGO_URI) {console.error('MONGO_URI is required'); return 1;}
  try {
    // Require a real operator terminal even for commands which need no new password.
    if (ask === promptSecret && (!process.stdin.isTTY || !process.stderr.isTTY)) {
      throw new Error('Interactive terminal required');
    }
    await mongoose.connect(process.env.MONGO_URI, {
      autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 5000, socketTimeoutMS: 10000,
    });
    let actor;
    if (options.command !== 'bootstrap') {
      actor = await authenticateAdmin(options.actor, await ask('Current admin password'));
    } else {
      const {Staff, StaffSession} = require('../models/staff.model');
      await Staff.createIndexes();
      await StaffSession.createIndexes();
    }
    let password;
    if (['bootstrap', 'create', 'reset-password'].includes(options.command)) {
      password = await ask('New password (12+ characters, max 72 UTF-8 bytes)');
      if (password !== await ask('Repeat new password')) throw new Error('Passwords do not match');
    }
    await changeStaffAccess(options, {actor, password});
    console.log('Staff access updated.');
    return 0;
  } catch {
    // Driver errors may contain URIs or documents: do not print arbitrary errors.
    console.error('Staff operation failed. Check arguments, admin credentials and database availability.');
    return 1;
  } finally {await mongoose.disconnect();}
}

if (require.main === module) main().then(code => {process.exitCode = code;});
module.exports = {parseArgs, promptSecret, main};
