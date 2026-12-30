const { test } = require('node:test');
const assert = require('node:assert/strict');
const xml2js = require('xml2js');
const { mergeCatalog } = require('../seed-from-xml');

const parse = xml => xml2js.parseStringPromise(xml, {
  explicitArray: false, mergeAttrs: true, trim: true,
});

async function fixture({ requisites = '', groups = '', properties = '', definitions = '', unit = '', id = '<Ид>sku</Ид>', name = '<Наименование>Труба</Наименование>' } = {}) {
  const catalog = await parse(`<КоммерческаяИнформация>${definitions}<Каталог><Товары><Товар>${id}${name}${unit}${groups}${requisites}${properties}</Товар></Товары></Каталог></КоммерческаяИнформация>`);
  const offers = await parse('<КоммерческаяИнформация><ПакетПредложений><Предложения><Предложение><Ид>sku</Ид><Количество>2</Количество><Цены><Цена><ЦенаЗаЕдиницу>12.5</ЦенаЗаЕдиницу><Валюта>RUB</Валюта></Цена></Цены></Предложение></Предложения></ПакетПредложений></КоммерческаяИнформация>');
  return mergeCatalog(catalog, offers)[0];
}

test('CommerceML optional nodes accept zero/one/many requisites and groups', async () => {
  const empty = await fixture();
  assert.equal(empty.description, '');
  assert.equal(empty.image, null);
  assert.equal(empty.groupId, undefined);
  assert.equal(empty.unit, undefined);
  const single = await fixture({
    requisites: '<ЗначенияРеквизитов><ЗначениеРеквизита><Наименование>Полное наименование</Наименование><Значение>Описание трубы</Значение></ЗначениеРеквизита></ЗначенияРеквизитов>',
    groups: '<Группы><Ид>group-1</Ид></Группы>',
    unit: '<БазоваяЕдиница Код="796">шт</БазоваяЕдиница>',
  });
  assert.equal(single.description, 'Описание трубы');
  assert.equal(single.unit, 'шт');
  assert.equal(single.unitCode, '796');
  const multiple = await fixture({
    requisites: '<ЗначенияРеквизитов><ЗначениеРеквизита><Наименование>Вес</Наименование><Значение>1.5</Значение></ЗначениеРеквизита><ЗначениеРеквизита><Наименование>ОписаниеФайла</Наименование><Значение>fixture.jpg</Значение></ЗначениеРеквизита></ЗначенияРеквизитов>',
    groups: '<Группы><Ид>group-1</Ид><Ид>group-2</Ид></Группы>',
    definitions: '<Классификатор><Свойства><Свойство><Ид>other</Ид><Наименование>Другое</Наименование></Свойство><Свойство><Ид>cat</Ид><Наименование>Категория</Наименование></Свойство></Свойства></Классификатор>',
    properties: '<ЗначенияСвойств><ЗначенияСвойства><Ид>other</Ид><Значение>x</Значение></ЗначенияСвойства><ЗначенияСвойства><Ид>cat</Ид><Значение>Фитинги</Значение></ЗначенияСвойства></ЗначенияСвойств>',
  });
  assert.equal(multiple.weight, 1.5);
  assert.equal(multiple.image, 'fixture.jpg');
  assert.equal(multiple.groupId, 'group-1');
  assert.equal(multiple.category, 'Фитинги');
  assert.equal(multiple.price, 12.5);
  assert.equal(multiple.quantity, 2);
  assert.equal(multiple.currency, 'RUB');
  assert.equal(multiple.name_search, 'труба');
});

test('singleton property definitions/values and plain units preserve fields', async () => {
  const product = await fixture({
    definitions: '<Классификатор><Свойства><Свойство><Ид>cat</Ид><Наименование>Категория</Наименование></Свойство></Свойства></Классификатор>',
    properties: '<ЗначенияСвойств><ЗначенияСвойства><Ид>cat</Ид><Значение>Трубы</Значение></ЗначенияСвойства></ЗначенияСвойств>',
    unit: '<БазоваяЕдиница>м</БазоваяЕдиница>',
    groups: '<Группы/>', requisites: '<ЗначенияРеквизитов/>',
  });
  assert.equal(product.category, 'Трубы');
  assert.equal(product.unit, 'м');
});

test('required/unsupported XML shapes fail with addressed diagnostics before Mongo', async () => {
  await assert.rejects(() => fixture({ id: '' }), /Товар.Ид: required/);
  await assert.rejects(() => fixture({ name: '' }), /sku.Наименование: required/);
  await assert.rejects(() => fixture({ requisites: '<ЗначенияРеквизитов><ЗначениеРеквизита>text</ЗначениеРеквизита></ЗначенияРеквизитов>' }), /sku.ЗначениеРеквизита\[0\]: expected/);
  await assert.rejects(() => fixture({ groups: '<Группы><Ид><nested>x</nested></Ид></Группы>' }), /sku.Группы.Ид: expected text/);
});
