// Only the isolated restore drill uses this entrypoint: real HTTP app, with no
// workers, SMTP, schema creation or index repair that could mask a bad restore.
const mongoose = require('mongoose');
mongoose.set('autoIndex', false);
mongoose.set('autoCreate', false);
async function start() {
  await mongoose.connect(process.env.MONGO_URI);
  const app = require('../app');
  const server = app.listen(5000, '0.0.0.0');
  process.once('SIGTERM', () => server.close(() => mongoose.disconnect().then(() => process.exit(0))));
}
start().catch(() => {console.error('Isolated restore application unavailable'); process.exitCode = 1;});
