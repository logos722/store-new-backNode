const fs = require("fs/promises");
const {parseXml, validateCommerceMl} = require("./services/commerceml");
const normalizeRu = require("./utils/normalizeRu");


function generateSlug(text) {
  if (!text) return "";

  const cyrillicToLatin = {
    а: "a",
    б: "b",
    в: "v",
    г: "g",
    д: "d",
    е: "e",
    ё: "yo",
    ж: "zh",
    з: "z",
    и: "i",
    й: "y",
    к: "k",
    л: "l",
    м: "m",
    н: "n",
    о: "o",
    п: "p",
    р: "r",
    с: "s",
    т: "t",
    у: "u",
    ф: "f",
    х: "h",
    ц: "ts",
    ч: "ch",
    ш: "sh",
    щ: "sch",
    ъ: "",
    ы: "y",
    ь: "",
    э: "e",
    ю: "yu",
    я: "ya",
  };

  const slug = text
    .toLowerCase()
    .split("")
    .map((char) => cyrillicToLatin[char] || char)
    .join("")
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .trim();

  // Ограничиваем длину до 100 символов (опционально)
  return slug.length > 100 ? slug.substring(0, 100).replace(/-+$/, "") : slug;
}

// Legacy-only projection. ERP validation belongs to the shared CommerceML service.
function legacyProducts(catalogData, rows) {
  const array = value => value == null || value === '' ? [] : Array.isArray(value) ? value : [value];
  const scalar = (value, field) => {
    if (value == null || value === '') return undefined;
    if (typeof value !== 'string') throw new Error(field + ': expected one text value');
    return value;
  };
  const classifier = catalogData.КоммерческаяИнформация.Классификатор;
  const categoryIds = array(classifier?.Свойства?.Свойство)
    .filter(def => def.Наименование === 'Категория').map(def => def.Ид);
  const products = array(catalogData.КоммерческаяИнформация.Каталог.Товары.Товар);
  const rowById = new Map(rows.map(row => [row.externalId, row]));
  return products.map(product => {
    const row = rowById.get(product.Ид);
    const requisites = array(product.ЗначенияРеквизитов?.ЗначениеРеквизита);
    const requisiteValue = name => scalar(requisites.find(item => item.Наименование === name)?.Значение, name);
    const category = array(product.ЗначенияСвойств?.ЗначенияСвойства)
      .find(value => categoryIds.includes(value.Ид) && value.Значение);
    const weightText = requisiteValue('Вес');
    const weight = weightText === undefined ? 0 : Number(weightText.replace(',', '.'));
    if (!Number.isFinite(weight) || weight < 0) throw new Error('Invalid legacy weight');
    return {
      externalId: row.externalId, name: row.sourceName, fullName: row.sourceName,
      slug: generateSlug(row.sourceName),
      name_search: normalizeRu(row.sourceName), fullName_search: normalizeRu(row.sourceName),
      description: scalar(product.Описание, 'Описание') || requisiteValue('Полное наименование') || '',
      unit: row.unit, unitCode: row.unitCode, groupId: row.groupId,
      price: row.price, currency: row.currency, quantity: row.quantity, weight,
      category: scalar(category?.Значение, 'Категория') || null,
      image: scalar(product.Картинка, 'Картинка') || requisiteValue('ОписаниеФайла') || null,
    };
  });
}

async function run(args = process.argv.slice(2)) {
  if (args.includes('--replace-catalog')) throw new Error('LEGACY_REPLACEMENT_DISABLED');
  const [mode, flag, selectedType, ...extra] = args;
  if (mode !== '--validate-only' || extra.length ||
      (flag !== undefined && (flag !== '--price-type-id' || !selectedType))) {
    throw new Error('Usage: seed-from-xml.js --validate-only [--price-type-id ID]');
  }
  const priceTypeId = selectedType ?? process.env.COMMERCE_ML_PRICE_TYPE_ID;
  const catalogData = await parseXml(await fs.readFile('./data/import.xml', 'utf8'), 'import.xml');
  const offersData = await parseXml(await fs.readFile('./data/offers.xml', 'utf8'), 'offers.xml');
  const report = validateCommerceMl(catalogData, offersData, {priceTypeId});
  console.log(JSON.stringify({valid: report.valid, products: report.rows.length, issues: report.issues}));
  if (!report.valid) throw new Error('IMPORT_INVALID');
  if (mode === '--validate-only') {
    console.log('Validated ' + report.rows.length + ' products');
    return report;
  }

  return report;
}

module.exports = {run, legacyProducts};

if (require.main === module) {
  require('dotenv').config();
  run().catch(error => {
    // Avoid reflecting Mongo URIs, filesystem paths or raw XML from third-party errors.
    const code = error.code === 'ENOENT' ? 'FILE_NOT_FOUND' :
      error.field ? error.code + ' at ' + error.field :
      ['IMPORT_INVALID', 'LEGACY_REPLACEMENT_DISABLED'].includes(error.message) ? error.message : 'IMPORT_FAILED';
    console.error('Catalog import failed:', code);
    process.exitCode = 1;
  });
}
