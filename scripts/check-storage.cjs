const {checkStorage} = require('../services/storage-check');

checkStorage().then(result => console.log(JSON.stringify(result))).catch(error => {
  const codes = ['IMPORT_CONFIGURATION', 'STORAGE_CONFIGURATION', 'IMPORT_ARCHIVER_UNAVAILABLE', 'IMPORT_DISK_FULL'];
  console.error(codes.includes(error.code) ? error.code : 'STORAGE_UNAVAILABLE');
  process.exitCode = 1;
});
