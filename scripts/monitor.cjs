const tls = require('node:tls');
async function check() {
  for (const route of ['/health','/health/ready','/api/categories']) {
    const response=await fetch('https://gelionaqua.ru'+route,{signal:AbortSignal.timeout(20000)});
    if(!response.ok)throw new Error('HTTP availability check failed');
  }
  await new Promise((resolve,reject)=>{
    const socket=tls.connect({host:'gelionaqua.ru',port:443,servername:'gelionaqua.ru',rejectUnauthorized:true},()=>{
      const remaining=Date.parse(socket.getPeerCertificate().valid_to)-Date.now();
      socket.end();remaining>14*86400000?resolve():reject(new Error('Certificate expires within 14 days'));
    });
    socket.setTimeout(20000,()=>socket.destroy(new Error('TLS timeout')));
    socket.on('error',reject);
  });
}
const { notifyTransition } = require('./monitor-transitions.cjs');
module.exports = { check };
if (require.main === module) {
  const operation = process.argv[2] === '--notify'
    ? notifyTransition(process.env.HEALTH_STATUS)
    : check();
  operation.catch(() => {
    console.error('External monitoring operation failed; inspect probe/notification step');
    process.exitCode = 1;
  });
}
