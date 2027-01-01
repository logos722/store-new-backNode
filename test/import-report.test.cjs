const {test} = require('node:test');
const assert = require('node:assert/strict');
const {compareErp, shrinkThreshold, assertReviewedReport, reviewImport, recalculateImport,
  getImportReport} = require('../services/import-report');
const {ImportJob, ImportReportItem, CatalogState} = require('../models/catalog-storage.model');

const row = (externalId, fields = {}) => ({externalId, sourceName: 'ERP name', article: null,
  price: 10, priceTypeId: 'retail', currency: 'RUB', quantity: 5, unit: 'шт', unitCode: '796', groupId: null, ...fields});

test('ERP diff covers new/missing/unchanged and every source field; zero remains distinct from missing', () => {
  const previous = [row('gone', {price: 0, quantity: 0}), row('changed'), row('same')];
  const incoming = [row('new', {price: 0, quantity: 0}), row('changed', {price: 0, quantity: 0,
    sourceName: 'Renamed', article: 'A', unit: 'м', unitCode: '006', groupId: 'g', priceTypeId: 'other'}), row('same')];
  const report = compareErp(incoming, previous, [{externalId: 'new', severity: 'warning', code: 'ARTICLE_MISSING'}]);
  assert.deepEqual(report.summary, {new: 1, missing: 1, changed: 1, unchanged: 1, errors: 0, warnings: 1});
  assert.deepEqual(report.items.find(item => item.externalId === 'gone').fields.find(field => field.name === 'price'),
    {name: 'price', before: 0, after: null});
  assert.deepEqual(report.items.find(item => item.externalId === 'new').fields.find(field => field.name === 'quantity'),
    {name: 'quantity', before: null, after: 0});
  assert.equal(report.items.find(item => item.externalId === 'changed').fields.length, 8);
  assert.equal(report.items.find(item => item.externalId === 'same').fields.length, 0);
  assert.equal(report.items.find(item => item.externalId === 'changed').name, 'Renamed');
  assert.equal(report.items.find(item => item.externalId === 'gone').name, 'ERP name');
  assert.equal(report.items.find(item => item.externalId === 'same').name, 'ERP name');
  assert.deepEqual(previous[0], row('gone', {price: 0, quantity: 0}));
});

test('invalid exports expose safe issues rather than a misleading empty applicable snapshot', () => {
  const report = compareErp([], [row('a')], [{severity: 'error', code: 'MISSING_PRICE',
    externalId: 'a', field: 'price', message: '/private/raw XML'}], 10);
  assert.equal(report.summary.errors, 1);
  assert.equal(report.summary.missing, 0);
  assert.equal(report.items[0].name, 'ERP name');
  assert.equal(report.reductionPercent, null);
  assert.doesNotMatch(JSON.stringify(report), /private|raw XML/);
});

test('invalid new products retain their bounded source name in validation reports', () => {
  const report = compareErp([], [], [{externalId: 'new', sourceName: 'Новый товар',
    severity: 'error', code: 'INVALID_NUMBER', field: 'price'}]);
  assert.equal(report.items[0].name, 'Новый товар');
  assert.equal(report.summary.errors, 1);
});

test('old report pages obtain names from stored ERP rows or source-name diff without exposing raw rows', async t => {
  const entries = [
    {item: {externalId: 'same', fields: []}, row: {sourceName: 'Товар из строки', private: 'hidden'}},
    {item: {externalId: 'missing', fields: [{name: 'sourceName', before: 'Старый товар', after: null}]}},
    {item: {externalId: 'new', name: 'Сохранённое имя', fields: []}, row: {sourceName: 'Other'}},
  ];
  t.mock.method(ImportJob, 'findOne', () => ({lean: async () => ({_id: 'job', state: 'applied',
    reportVersion: 'version', baseImportId: null, report: {total: 3, summary: {errors: 0}}})}));
  t.mock.method(CatalogState, 'findOne', () => ({lean: async () => null}));
  t.mock.method(ImportReportItem, 'find', () => {
    const query = {sort: () => query, skip: () => query, limit: () => query, lean: async () => entries};
    return query;
  });
  const report = await getImportReport('job', {}, 'staff');
  assert.deepEqual(report.items.map(item => item.name), ['Товар из строки', 'Старый товар', 'Сохранённое имя']);
  assert.doesNotMatch(JSON.stringify(report), /hidden|private|"row"/);
});

test('catalog reduction is visible with optional configured warning and no arbitrary blocking threshold', () => {
  const active = [row('a'), row('b')];
  const report = compareErp([row('a')], active, [], 50);
  assert.equal(report.reductionPercent, 50);
  assert.equal(report.summary.warnings, 1);
  assert.equal(report.summary.errors, 0);
  assert.equal(compareErp([], active).summary.warnings, 0);
  assert.equal(shrinkThreshold({}), null);
  assert.equal(shrinkThreshold({IMPORT_SHRINK_WARNING_PERCENT: '50.5'}), 50.5);
  for (const value of ['0', '-1', '101', 'NaN', ' 20', '1e1']) {
    assert.throws(() => shrinkThreshold({IMPORT_SHRINK_WARNING_PERCENT: value}), {code: 'IMPORT_CONFIGURATION'});
  }
});

test('apply precondition rejects stale versions/bases, wrong actor/review, errors and non-ready states', () => {
  const job = {state: 'ready', reportVersion: 'version', baseImportId: 'base',
    reviewId: 'review', reviewedBy: 'staff', report: {summary: {errors: 0}}};
  const body = {reportVersion: 'version', reviewId: 'review'};
  assert.doesNotThrow(() => assertReviewedReport(job, body, 'staff', 'base'));
  assert.throws(() => assertReviewedReport(job, body, 'staff', 'new-base'), {code: 'REPORT_STALE'});
  assert.throws(() => assertReviewedReport(job, {...body, reportVersion: 'old'}, 'staff', 'base'), {code: 'REPORT_STALE'});
  for (const changed of [{state: 'applied'}, {reviewedBy: 'other'}, {reviewId: null},
    {report: {summary: {errors: 1}}}, {report: null}]) {
    assert.throws(() => assertReviewedReport({...job, ...changed}, body, 'staff', 'base'), {code: 'INVALID_STATE'});
  }
  assert.throws(() => assertReviewedReport(job, {...body, reviewId: 'wrong'}, 'staff', 'base'), {code: 'INVALID_STATE'});
});

test('report/review/recalculate reject malformed inputs before any job IO', async t => {
  t.mock.method(ImportJob, 'findOne', () => {throw new Error('unexpected IO');});
  t.mock.method(ImportJob, 'findOneAndUpdate', () => {throw new Error('unexpected IO');});
  for (const body of [null, [], {}, {reportVersion: []}, {reportVersion: 'a'.repeat(36), actor: 'spoofed'}]) {
    await assert.rejects(reviewImport('job', body, 'staff'), {code: 'INVALID_BODY'});
  }
  for (const body of [null, [], {}, {revision: '1'}, {revision: 0}, {revision: 1, actor: 'spoofed'}]) {
    await assert.rejects(recalculateImport('job', body, 'staff'), {code: 'INVALID_BODY'});
  }
  await assert.rejects(getImportReport('job', {limit: '101'}, 'staff'), {code: 'INVALID_QUERY'});
});

