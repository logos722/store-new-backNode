const {parentPort, workerData} = require('node:worker_threads');
const {parseCommerceMl} = require('./commerceml');

if (parentPort) {
  parseCommerceMl(workerData.importXml, workerData.offersXml, {priceTypeId: workerData.priceTypeId})
    .then(parsed => parentPort.postMessage({
      rows: parsed.rows,
      issues: parsed.issues,
      products: parsed.rows.length,
      errorCount: parsed.issues.filter(issue => issue.severity === 'error').length,
      warningCount: parsed.issues.filter(issue => issue.severity === 'warning').length,
    }));
}
