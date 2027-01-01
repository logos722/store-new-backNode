const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {parseCommerceMl, parseXml, validateCommerceMl} = require('../services/commerceml');
const {legacyProducts} = require('../seed-from-xml');

const fixture = file => fs.readFileSync(path.join(__dirname, 'fixtures/commerceml', file), 'utf8');
const catalog = fixture('import.xml');
const offers = fixture('offers.xml');
const options = {priceTypeId: 'retail'};
const productNode = catalog.match(/<Товар>[\s\S]*?<\/Товар>/)[0];
const offerNode = offers.match(/<Предложение>[\s\S]*?<\/Предложение>/)[0];
const priceNode = offers.match(/<Цена>[\s\S]*?<\/Цена>/)[0];
const remove = (xml, tag) => xml.replace(new RegExp('<' + tag + '(?:\\s[^>]*)?>[\\s\\S]*?</' + tag + '>'), '');

test('invalid ERP keeps a valid product name for reports but never exposes an oversized name', async () => {
  const invalidPrice = offers.replace('<ЦенаЗаЕдиницу>12.50</ЦенаЗаЕдиницу>',
    '<ЦенаЗаЕдиницу>invalid</ЦенаЗаЕдиницу>');
  const report = await parseCommerceMl(catalog, invalidPrice, options);
  assert.equal(report.valid, false);
  assert.deepEqual(report.rows, []);
  assert.equal(report.issues.find(entry => entry.code === 'INVALID_NUMBER').sourceName, 'Тестовый товар');
  const oversized = await parseCommerceMl(catalog.replace('Тестовый товар', 'x'.repeat(301)), offers, options);
  assert.ok(oversized.issues.every(entry => entry.sourceName === undefined));
});

test('minimal singleton XML without classifier, article, groups or photos produces ERP rows only', async () => {
  const report = await parseCommerceMl(catalog, offers, options);
  assert.equal(report.valid, true);
  assert.deepEqual(report.rows, [{externalId: 'sku-1', sourceName: 'Тестовый товар', article: null,
    price: 12.5, priceTypeId: 'retail', currency: 'RUB', quantity: 2.125,
    unit: 'шт', unitCode: '796', groupId: null}]);
  assert.deepEqual(report.issues.map(issue => issue.code), ['ARTICLE_MISSING']);
  assert.equal(report.issues[0].index, 1);
  assert.equal(report.issues[0].sourceName, report.rows[0].sourceName);
});

test('array products/offers join by exact ID and preserve zero, decimal comma and articles', async () => {
  const secondProduct = productNode.replace('sku-1', '__proto__').replace('</Ид>', '</Ид><Артикул>A-2</Артикул>');
  const secondOffer = offerNode.replace('sku-1', '__proto__').replace('12.50', '0').replace('2.125', '0');
  const report = await parseCommerceMl(catalog.replace('</Товары>', secondProduct + '</Товары>'),
    offers.replace('12.50', '12,50').replace('<Предложения>', '<Предложения>' + secondOffer), options);
  assert.equal(report.valid, true);
  assert.equal(report.rows.length, 2);
  assert.deepEqual([report.rows[1].externalId, report.rows[1].article, report.rows[1].price, report.rows[1].quantity],
    ['__proto__', 'A-2', 0, 0]);
});

test('explicit price selection is deterministic across types; supported currencies normalize to RUB', async () => {
  for (const currency of ['RUB', 'RUR', 'руб', 'руб.', '643']) {
    const additionalPrice = priceNode.replace('retail', 'wholesale').replace('12.50', '999');
    const report = await parseCommerceMl(catalog,
      offers.replace('<Цены>', '<Цены>' + additionalPrice).replace('<Валюта>RUB</Валюта>', '<Валюта>' + currency + '</Валюта>'), options);
    assert.equal(report.valid, true);
    assert.equal(report.rows[0].price, 12.5);
    assert.equal(report.rows[0].currency, 'RUB');
  }
});

const invalidCases = [
  ['empty catalog', catalog.replace(productNode, ''), offers, 'EMPTY_CATALOG', 'import.xml'],
  ['duplicate product', catalog.replace('</Товары>', productNode + '</Товары>'), offers, 'DUPLICATE_ID', 'import.xml', 2],
  ['duplicate offer', catalog, offers.replace('</Предложения>', offerNode + '</Предложения>'), 'DUPLICATE_ID', 'offers.xml', 2],
  ['unmatched offer', catalog, offers.replace('sku-1', 'orphan'), 'UNMATCHED_OFFER', 'offers.xml', 1],
  ['missing offer', catalog, offers.replace(offerNode, ''), 'MISSING_OFFER', 'import.xml', 1],
  ['wrong price type', catalog, offers.replace('retail', 'other'), 'PRICE_NOT_FOUND', 'offers.xml', 1],
  ['missing price type', catalog, remove(offers, 'ИдТипаЦены'), 'MISSING_FIELD', 'offers.xml', 1],
  ['missing currency', catalog, remove(offers, 'Валюта'), 'MISSING_FIELD', 'offers.xml', 1],
  ['foreign currency', catalog, offers.replace('RUB', 'USD'), 'UNSUPPORTED_CURRENCY', 'offers.xml', 1],
  ['partial catalog', catalog.replace('="false"', '="true"'), offers, 'FULL_EXPORT_REQUIRED', 'import.xml'],
  ['partial offers', catalog, offers.replace('="false"', '="true"'), 'FULL_EXPORT_REQUIRED', 'offers.xml'],
  ['absent full marker', catalog.replace(' СодержитТолькоИзменения="false"', ''), offers, 'FULL_EXPORT_REQUIRED', 'import.xml'],
  ['marker child instead of attribute', catalog.replace(' СодержитТолькоИзменения="false"', '')
    .replace('<Каталог>', '<Каталог><СодержитТолькоИзменения>false</СодержитТолькоИзменения>'),
    offers, 'FULL_EXPORT_REQUIRED', 'import.xml'],
  ['missing name', remove(catalog, 'Наименование'), offers, 'MISSING_FIELD', 'import.xml', 1],
  ['missing id', remove(catalog, 'Ид'), offers, 'MISSING_FIELD', 'import.xml', 1],
  ['ambiguous name', catalog.replace('</Наименование>', '</Наименование><Наименование>Другое</Наименование>'), offers, 'INVALID_TEXT', 'import.xml', 1],
  ['missing unit', remove(catalog, 'БазоваяЕдиница'), offers, 'MISSING_FIELD', 'import.xml', 1],
  ['missing unit code', catalog.replace(' Код="796"', ' НаименованиеПолное="Штука"'), offers, 'MISSING_FIELD', 'import.xml', 1],
  ['plain unit without code', catalog.replace('<БазоваяЕдиница Код="796">', '<БазоваяЕдиница>'), offers, 'INVALID_NODE', 'import.xml', 1],
  ['ambiguous price', catalog, offers.replace('</Цены>', priceNode + '</Цены>'), 'AMBIGUOUS_PRICE', 'offers.xml', 1],
  ['different price unit', catalog, offers.replace('<Единица>шт</Единица>', '<Единица>кг</Единица>'), 'UNSUPPORTED_PRICE_UNIT', 'offers.xml', 1],
  ['price per pack', catalog, offers.replace('<Коэффициент>1', '<Коэффициент>10'), 'UNSUPPORTED_PRICE_UNIT', 'offers.xml', 1],
];
for (const [label, importXml, offersXml, code, file, index] of invalidCases) {
  test('rejects ' + label + ' with a located issue and no partial rows', async () => {
    const report = await parseCommerceMl(importXml, offersXml, options);
    assert.equal(report.valid, false);
    assert.deepEqual(report.rows, []);
    const issue = report.issues.find(issue => issue.code === code);
    assert.ok(issue, JSON.stringify(report));
    assert.equal(issue.file, file);
    if (index) assert.equal(issue.index, index);
    assert.ok(issue.field && issue.message);
  });
}

test('numbers reject prefixes, negative values, NaN, infinity, exponent and price over limit', async () => {
  for (const value of ['-1', 'NaN', 'Infinity', '1e2', '1abc', '1 234', '0x10', '1,2.3', '1000000001']) {
    const report = await parseCommerceMl(catalog, offers.replace('12.50', value), options);
    assert.equal(report.valid, false, value);
    assert.ok(report.issues.some(issue => issue.code === 'INVALID_NUMBER'), value);
  }
});

test('absent/empty and negative quantity normalize to zero with located warnings', async () => {
  for (const [xml, code] of [
    [remove(offers, 'Количество'), 'QUANTITY_MISSING'],
    [offers.replace('2.125', ''), 'QUANTITY_MISSING'],
    [offers.replace('2.125', '   '), 'QUANTITY_MISSING'],
    [offers.replace('2.125', '-0.1'), 'QUANTITY_NEGATIVE'],
    [offers.replace('2.125', '-5,25'), 'QUANTITY_NEGATIVE'],
  ]) {
    const report = await parseCommerceMl(catalog, xml, options);
    assert.equal(report.valid, true, JSON.stringify(report.issues));
    assert.equal(report.rows[0].quantity, 0);
    const warning = report.issues.find(issue => issue.code === code);
    assert.equal(warning.severity, 'warning');
    assert.equal(warning.externalId, 'sku-1');
    assert.equal(warning.file, 'offers.xml');
    assert.equal(warning.index, 1);
    assert.equal(warning.field, 'Количество');
  }
  for (const value of ['0', '-0', '2.5']) {
    const report = await parseCommerceMl(catalog, offers.replace('2.125', value), options);
    assert.equal(report.valid, true);
    assert.equal(report.rows[0].quantity, value === '2.5' ? 2.5 : 0);
    assert.ok(!report.issues.some(issue => issue.code.startsWith('QUANTITY_')));
  }
  for (const value of ['NaN', 'Infinity', '-Infinity', '- 1', '--1', '-1e2', '1e2', '1abc']) {
    const report = await parseCommerceMl(catalog, offers.replace('2.125', value), options);
    assert.equal(report.valid, false, value);
    assert.ok(report.issues.some(issue => issue.code === 'INVALID_NUMBER'));
    assert.deepEqual(report.rows, []);
  }
});

test('missing price is explicit null and a warning; zero is still a valid actual price', async () => {
  for (const xml of [remove(offers, 'Цены'), offers.replace(priceNode, ''),
    remove(offers, 'ЦенаЗаЕдиницу'), offers.replace('12.50', ''),
    remove(remove(offers, 'ЦенаЗаЕдиницу'), 'Валюта')]) {
    const report = await parseCommerceMl(catalog, xml, options);
    assert.equal(report.valid, true, JSON.stringify(report.issues));
    assert.equal(report.rows[0].price, null);
    assert.equal(report.rows[0].quantity, 2.125);
    const warning = report.issues.find(issue => issue.code === 'PRICE_MISSING');
    assert.equal(warning.severity, 'warning');
    assert.equal(warning.externalId, 'sku-1');
    assert.equal(warning.file, 'offers.xml');
    assert.equal(warning.index, 1);
  }
  const zero = await parseCommerceMl(catalog, offers.replace('12.50', '0'), options);
  assert.equal(zero.rows[0].price, 0);
  assert.ok(!zero.issues.some(issue => issue.code === 'PRICE_MISSING'));
  for (const xml of [offers.replace('</Количество>', '</Количество><Количество>-1</Количество>'),
    remove(offers, 'ЦенаЗаЕдиницу').replace('RUB', 'USD')]) {
    assert.equal((await parseCommerceMl(catalog, xml, options)).valid, false);
  }
});

test('price type must be explicitly configured even for one price', async () => {
  for (const priceTypeId of [undefined, '', ['retail']]) {
    const report = await parseCommerceMl(catalog, offers, {priceTypeId});
    assert.equal(report.valid, false);
    assert.ok(report.issues.some(issue => issue.file === 'configuration'));
  }
});

test('XML failures are safe structured reports for both files', async () => {
  const report = await parseCommerceMl('<broken>secret', '<!DOCTYPE x><x/>', options);
  assert.equal(report.valid, false);
  assert.deepEqual(report.issues.map(issue => issue.code), ['INVALID_XML', 'UNSUPPORTED_XML']);
  assert.doesNotMatch(JSON.stringify(report), /secret/);
  assert.equal((await parseCommerceMl('', offers, options)).issues[0].code, 'XML_REQUIRED');
  for (const invalidXml of [catalog + '<extra/>', catalog + 'trailing',
    catalog.replace('СодержитТолькоИзменения="false"', 'СодержитТолькоИзменения="false" СодержитТолькоИзменения="true"')]) {
    assert.equal((await parseCommerceMl(invalidXml, offers, options)).issues[0].code, 'INVALID_XML');
  }
});

test('images and editorial source metadata cannot affect ERP validation or enter rows', async () => {
  const importXml = catalog.replace('</Товар>', '<Картинка>../../unavailable.jpg</Картинка><Картинка>another.jpg</Картинка>' +
    '<Описание>Source description</Описание><Группы><Ид>g1</Ид><Ид>g2</Ид></Группы></Товар>');
  const report = await parseCommerceMl(importXml, offers, options);
  assert.equal(report.valid, true);
  assert.equal(report.rows[0].groupId, 'g1');
  assert.equal('image' in report.rows[0], false);
  assert.equal('description' in report.rows[0], false);
});

test('CLI legacy projection retains singleton and optional metadata from PR40 without duplicating ERP rules', async () => {
  const extra = '<Артикул>A-1</Артикул><Описание>Описание</Описание><Картинка>import_files/a.jpg</Картинка>' +
    '<Группы><Ид>g1</Ид><Ид>g2</Ид></Группы><ЗначенияРеквизитов><ЗначениеРеквизита>' +
    '<Наименование>Вес</Наименование><Значение>1.5</Значение></ЗначениеРеквизита></ЗначенияРеквизитов>';
  const data = await parseXml(catalog.replace('</Товар>', extra + '</Товар>'), 'import.xml');
  const report = validateCommerceMl(data, await parseXml(offers, 'offers.xml'), options);
  const [legacy] = legacyProducts(data, report.rows);
  assert.deepEqual([legacy.name, legacy.description, legacy.image, legacy.groupId, legacy.weight, legacy.price],
    ['Тестовый товар', 'Описание', 'import_files/a.jpg', 'g1', 1.5, 12.5]);
  const plain = await parseXml(catalog, 'import.xml');
  const [minimal] = legacyProducts(plain, report.rows);
  assert.equal(minimal.description, '');
  assert.equal(minimal.image, null);
  assert.equal(minimal.weight, 0);
});
