const xml2js = require('xml2js');

class CommerceMlError extends Error {
  constructor(code, field, message) {
    super(message);
    this.code = code;
    this.field = field;
  }
}

function fail(code, field, message) {
  throw new CommerceMlError(code, field, message);
}

// xml2js emits a singleton directly and repeated elements as arrays.
function node(value, field, required = false) {
  if (value === undefined) {
    if (required) fail('MISSING_FIELD', field, 'Обязательный узел отсутствует');
    return {};
  }
  if (typeof value === 'string' && !value.trim()) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('INVALID_NODE', field, 'Ожидается один XML-узел');
  }
  return value;
}

function list(value, field) {
  if (value === undefined || value === '') return [];
  return (Array.isArray(value) ? value : [value]).map(entry => node(entry, field, true));
}

function text(value, field, required = true, max = 200) {
  if (value === undefined || value === '') {
    if (required) fail('MISSING_FIELD', field, 'Обязательное значение отсутствует');
    return null;
  }
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    fail('INVALID_TEXT', field, 'Ожидается непустое одиночное текстовое значение допустимой длины');
  }
  return value.trim();
}

function decimal(value, field, max = Number.MAX_VALUE) {
  const raw = text(value, field, true, 100);
  if (!/^\d+(?:[.,]\d+)?$/.test(raw)) {
    fail('INVALID_NUMBER', field, 'Ожидается конечное неотрицательное десятичное число');
  }
  const number = Number(raw.replace(',', '.'));
  if (!Number.isFinite(number) || number > max) {
    fail('INVALID_NUMBER', field, 'Число превышает допустимый предел');
  }
  return number;
}

function importQuantity(value, warn) {
  if (value === undefined || (typeof value === 'string' && !value.trim())) {
    warn('QUANTITY_MISSING', 'Количество', 'Количество отсутствует; принято 0, товар под заказ');
    return 0;
  }
  const raw = text(value, 'Количество', true, 100);
  if (raw.startsWith('-')) {
    if (!/^-\d+(?:[.,]\d+)?$/.test(raw)) fail('INVALID_NUMBER', 'Количество', 'Некорректное отрицательное количество');
    // Validate the magnitude before normalizing: malformed/overflow values remain errors.
    const magnitude = decimal(raw.slice(1), 'Количество');
    if (magnitude > 0) warn('QUANTITY_NEGATIVE', 'Количество', 'Отрицательное количество заменено на 0, товар под заказ');
    return 0;
  }
  return decimal(raw, 'Количество');
}

function importPrice(offer, priceTypeId, unit, warn) {
  const prices = list(node(offer.Цены, 'Цены').Цена, 'Цены.Цена');
  const priceTypes = new Set();
  let selected;
  for (const price of prices) {
    const type = text(price.ИдТипаЦены, 'Цены.Цена.ИдТипаЦены');
    if (priceTypes.has(type)) fail('AMBIGUOUS_PRICE', 'Цены.Цена', 'Повторяющийся тип цены');
    priceTypes.add(type);
    if (type === priceTypeId) selected = price;
  }
  if (!selected && prices.length) fail('PRICE_NOT_FOUND', 'Цены.Цена', 'Цена выбранного типа отсутствует');
  const amount = selected?.ЦенаЗаЕдиницу;
  const missing = amount === undefined || (typeof amount === 'string' && !amount.trim());
  const price = missing ? null : decimal(amount, 'Цены.Цена.ЦенаЗаЕдиницу', 1_000_000_000);
  if (selected) {
    const currency = text(selected.Валюта, 'Цены.Цена.Валюта', price !== null);
    if (currency !== null && !['RUB', 'RUR', 'руб', 'руб.', '643'].includes(currency)) {
      fail('UNSUPPORTED_CURRENCY', 'Цены.Цена.Валюта', 'Поддерживается только рублёвая цена');
    }
    if (selected.Коэффициент !== undefined && decimal(selected.Коэффициент, 'Цены.Цена.Коэффициент') !== 1) {
      fail('UNSUPPORTED_PRICE_UNIT', 'Цены.Цена.Коэффициент', 'Цена должна относиться к одной базовой единице');
    }
    if (selected.Единица !== undefined && text(selected.Единица, 'Цены.Цена.Единица') !== unit) {
      fail('UNSUPPORTED_PRICE_UNIT', 'Цены.Цена.Единица', 'Единица цены отличается от базовой');
    }
  }
  if (missing) warn('PRICE_MISSING', 'Цены.Цена', 'Цена отсутствует; оформление запрещено до появления корректной цены');
  return price;
}

function checkXmlDocument(xml) {
  // xml2js resolves at the first closing root and SAX otherwise ignores duplicate
  // attributes. Check the entire document with its bundled SAX parser first.
  const sax = new xml2js.Parser({xmlns: true}).saxParser;
  let depth = 0;
  let roots = 0;
  let attributes;
  sax.onopentagstart = () => { attributes = new Set(); };
  sax.onattribute = attribute => {
    if (attributes.has(attribute.name)) throw new Error('Duplicate XML attribute');
    attributes.add(attribute.name);
  };
  sax.onopentag = () => {
    if (depth === 0 && ++roots !== 1) throw new Error('Multiple XML roots');
    depth++;
  };
  sax.onclosetag = () => { depth--; };
  sax.ontext = value => {
    if (depth === 0 && value.trim()) throw new Error('Text outside XML root');
  };
  sax.oncdata = sax.ontext;
  sax.onerror = error => { throw error; };
  sax.onend = () => {};
  sax.write(xml).close();
  if (roots !== 1) throw new Error('XML root required');
}

async function parseXml(xml, file) {
  if (typeof xml !== 'string' || !xml.trim()) {
    fail('XML_REQUIRED', file, 'Требуется непустой XML-файл');
  }
  // CommerceML needs neither DTD nor custom entities. Never resolve external data.
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) {
    fail('UNSUPPORTED_XML', file, 'DTD и объявления сущностей не поддерживаются');
  }
  try {
    checkXmlDocument(xml);
    return await xml2js.parseStringPromise(xml, {
      explicitArray: false, mergeAttrs: false, trim: true,
    });
  } catch {
    fail('INVALID_XML', file, 'Некорректный XML');
  }
}

function issue(error, location) {
  if (!(error instanceof CommerceMlError)) throw error;
  return {severity: 'error', ...location, code: error.code, field: error.field, message: error.message};
}

function fullExport(data, field) {
  const root = node(node(data, 'document', true).КоммерческаяИнформация, 'КоммерческаяИнформация', true);
  const container = node(root[field], field, true);
  if (container.$?.СодержитТолькоИзменения !== 'false') {
    fail('FULL_EXPORT_REQUIRED', `${field}.СодержитТолькоИзменения`, 'Требуется явный признак полной выгрузки false');
  }
  return container;
}

function erpRow(product, offer, priceTypeId, warn) {
  const sourceName = text(product.Наименование, 'Наименование', true, 300);
  const article = text(product.Артикул, 'Артикул', false);
  const baseUnit = node(product.БазоваяЕдиница, 'БазоваяЕдиница', true);
  const unit = text(baseUnit._, 'БазоваяЕдиница');
  const unitCode = text(baseUnit.$?.Код, 'БазоваяЕдиница.Код');
  const groups = node(product.Группы, 'Группы');
  const groupIds = groups.Ид === undefined ? [] : (Array.isArray(groups.Ид) ? groups.Ид : [groups.Ид]);
  const groupId = groupIds.map(id => text(id, 'Группы.Ид'))[0] || null;
  const quantity = importQuantity(offer.Количество, warn);
  const price = importPrice(offer, priceTypeId, unit, warn);
  return {
    externalId: text(product.Ид, 'Ид'), sourceName, article,
    price, priceTypeId, currency: 'RUB', quantity, unit, unitCode, groupId,
  };
}

function validateCommerceMl(catalogData, offersData, {priceTypeId} = {}) {
  const issues = [];
  const rows = [];
  let products;
  let offers;
  try {
    priceTypeId = text(priceTypeId, 'priceTypeId');
  } catch (error) {
    issues.push(issue(error, {file: 'configuration'}));
  }
  try {
    const catalog = fullExport(catalogData, 'Каталог');
    products = list(node(catalog.Товары, 'Товары', true).Товар, 'Товары.Товар');
    if (!products.length) fail('EMPTY_CATALOG', 'Товары', 'Пустой каталог запрещён');
  } catch (error) {
    issues.push(issue(error, {file: 'import.xml'}));
  }
  try {
    const packet = fullExport(offersData, 'ПакетПредложений');
    offers = list(node(packet.Предложения, 'Предложения', true).Предложение, 'Предложения.Предложение');
  } catch (error) {
    issues.push(issue(error, {file: 'offers.xml'}));
  }
  if (!products || !offers) return {valid: false, rows: [], issues};

  const indexById = (entries, file) => {
    const indexed = new Map();
    entries.forEach((entry, index) => {
      try {
        const externalId = text(entry.Ид, 'Ид');
        if (indexed.has(externalId)) fail('DUPLICATE_ID', 'Ид', 'Повторяющийся идентификатор');
        indexed.set(externalId, {entry, index: index + 1});
      } catch (error) {
        issues.push(issue(error, {file, index: index + 1}));
      }
    });
    return indexed;
  };
  const productMap = indexById(products, 'import.xml');
  const offerMap = indexById(offers, 'offers.xml');
  for (const [externalId, {index}] of offerMap) {
    if (!productMap.has(externalId)) {
      issues.push({severity: 'error', code: 'UNMATCHED_OFFER', file: 'offers.xml', index,
        externalId, field: 'Ид', message: 'Предложение не связано с товаром'});
    }
  }
  for (const [externalId, {entry: product, index}] of productMap) {
    const offer = offerMap.get(externalId);
    if (!offer) {
      issues.push({severity: 'error', code: 'MISSING_OFFER', file: 'import.xml', index,
        externalId, field: 'Ид', message: 'Для товара отсутствует предложение'});
      continue;
    }
    try {
      const warn = (code, field, message) => issues.push({severity: 'warning', code, field, message,
        file: 'offers.xml', index: offer.index, externalId});
      const row = erpRow(product, offer.entry, priceTypeId, warn);
      rows.push(row);
      if (row.article === null) {
        issues.push({severity: 'warning', code: 'ARTICLE_MISSING', file: 'import.xml', index,
          externalId, field: 'Артикул', message: 'Артикул отсутствует в выгрузке'});
      }
    } catch (error) {
      const fromOffers = error.field === 'Количество' || error.field.startsWith('Цены');
      issues.push(issue(error, {file: fromOffers ? 'offers.xml' : 'import.xml',
        index: fromOffers ? offer.index : index, externalId}));
    }
  }
  const valid = !issues.some(entry => entry.severity === 'error');
  for (const entry of issues) {
    const name = productMap.get(entry.externalId)?.entry.Наименование;
    if (typeof name === 'string' && name.trim() && name.length <= 300) entry.sourceName = name.trim();
  }
  // A partial set must never look like an applicable snapshot to a caller.
  return {valid, rows: valid ? rows : [], issues};
}

async function parseCommerceMl(importXml, offersXml, options) {
  const issues = [];
  const documents = [];
  for (const [index, [xml, file]] of [[importXml, 'import.xml'], [offersXml, 'offers.xml']].entries()) {
    try {
      documents[index] = await parseXml(xml, file);
    } catch (error) {
      issues.push(issue(error, {file}));
    }
  }
  if (issues.length) return {valid: false, rows: [], issues};
  return validateCommerceMl(documents[0], documents[1], options);
}

module.exports = {parseXml, parseCommerceMl, validateCommerceMl};
