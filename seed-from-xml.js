require("dotenv").config();
const fs = require("fs/promises");
const xml2js = require("xml2js");
const mongoose = require("mongoose");
const Product = require("./models/product.model");
const normalizeRu = require("./utils/normalizeRu");
const path = require("node:path");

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

// Функция для парсинга XML в JS-объект
async function parseXmlFile(path) {
  const xml = await fs.readFile(path, "utf8");
  return xml2js.parseStringPromise(xml, {
    explicitArray: false,
    mergeAttrs: true,
    trim: true,
  });
}

function optionalNode(value, location) {
  if (value === undefined || value === null || value === "") return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${location}: expected one XML node`);
  }
  return value;
}

function nodeList(value, location) {
  if (value === undefined || value === null || value === "") return [];
  const values = Array.isArray(value) ? value : [value];
  return values.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`${location}[${index}]: expected XML node`);
    }
    return entry;
  });
}

function xmlText(value, location, required = false) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new Error(`${location}: required text is missing`);
    return undefined;
  }
  if (typeof value !== "string") throw new Error(`${location}: expected text`);
  return value;
}

function mergeCatalog(catalogData, offersData) {
  const catalogRoot = optionalNode(catalogData.КоммерческаяИнформация, "import root");
  const classifier = optionalNode(catalogRoot.Классификатор, "Классификатор");
  const properties = optionalNode(classifier.Свойства, "Свойства");
  const categoryPropIds = nodeList(properties.Свойство, "Свойство")
    .filter(def => def.Наименование === "Категория")
    .map(def => xmlText(def.Ид, "Свойство.Ид", true));
  const catalog = optionalNode(catalogRoot.Каталог, "Каталог");
  const productsNode = optionalNode(catalog.Товары, "Товары");
  const productsArr = nodeList(productsNode.Товар, "Товар");
  const offersRoot = optionalNode(offersData.КоммерческаяИнформация, "offers root");
  const offersPackage = optionalNode(offersRoot.ПакетПредложений, "ПакетПредложений");
  const offersContainer = optionalNode(offersPackage.Предложения, "Предложения");
  const offersArr = nodeList(offersContainer.Предложение, "Предложение");

  // Собираем карту предложений по Ид
  const offerMap = Object.create(null);
  offersArr.forEach((o) => {
    offerMap[xmlText(o.Ид, "Предложение.Ид", true)] = o;
  });

  // Маппим и формируем конечные объекты
  const merged = productsArr.map((p) => {
    const externalId = xmlText(p.Ид, "Товар.Ид", true);
    const name = xmlText(p.Наименование, `Товар ${externalId}.Наименование`, true);
    const location = `Товар ${externalId}`;
    const requisitesNode = optionalNode(p.ЗначенияРеквизитов, `${location}.ЗначенияРеквизитов`);
    const requisites = nodeList(requisitesNode.ЗначениеРеквизита, `${location}.ЗначениеРеквизита`);
    const requisiteValue = key => xmlText(requisites.find(r => r.Наименование === key)?.Значение, `${location}.${key}`);
    const groupNode = optionalNode(p.Группы, `${location}.Группы`);
    const groupIds = groupNode.Ид === undefined ? [] : (Array.isArray(groupNode.Ид) ? groupNode.Ид : [groupNode.Ид]);
    const groups = groupIds.map(id => xmlText(id, `${location}.Группы.Ид`, true));
    const unitNode = typeof p.БазоваяЕдиница === "string" ? { _: p.БазоваяЕдиница } : optionalNode(p.БазоваяЕдиница, `${location}.БазоваяЕдиница`);
    const o = offerMap[externalId] || {};
    const prices = optionalNode(o.Цены, `Предложение ${externalId}.Цены`);
    const offerPrice = optionalNode(prices.Цена, `Предложение ${externalId}.Цена`);
    // Цена
    const price = offerPrice.ЦенаЗаЕдиницу
      ? parseFloat(offerPrice.ЦенаЗаЕдиницу)
      : 0;
    // Количество
    const quantity = o.Количество ? parseFloat(o.Количество) : 0;
    // Описание из тега <Описание>
    const description = xmlText(p.Описание, `${location}.Описание`) || requisiteValue("Полное наименование") || "";
    const slug = generateSlug(name);
    const image = xmlText(p.Картинка, `${location}.Картинка`) || requisiteValue("ОписаниеФайла") || null;

    let category = null;
    const valsNode = optionalNode(p.ЗначенияСвойств, `${location}.ЗначенияСвойств`);
    const vals = valsNode.ЗначенияСвойства;
    if (vals) {
      const valsArr = nodeList(vals, `${location}.ЗначенияСвойства`);
      const catVal = valsArr.find(
        (v) => categoryPropIds.includes(v.Ид) && v.Значение
      );
      if (catVal && catVal.Значение) {
        category = xmlText(catVal.Значение, `${location}.Категория`);
      }
    }

    return {
      externalId,
      name,
      fullName: name,
      slug,
      name_search: normalizeRu(name),
      fullName_search: normalizeRu(name),
      description,
      unit: xmlText(unitNode._, `${location}.БазоваяЕдиница`),
      unitCode: xmlText(unitNode.Код, `${location}.КодЕдиницы`),
      groupId: groups[0],
      weight: parseFloat(requisiteValue("Вес") || 0),
      price,
      currency: offerPrice.Валюта || null,
      quantity,
      image,
      category,
    };
  });

  return merged;
}

async function run() {
  const mode = process.argv[2];
  if (!["--validate-only", "--replace-catalog"].includes(mode)) {
    throw new Error("Explicit --validate-only or --replace-catalog required; use deploy/bin/import.sh for backup first");
  }

  // Парсим XML-файлы
  const catalogData = await parseXmlFile("./data/import.xml");
  const offersData = await parseXmlFile("./data/offers.xml");

  const merged = mergeCatalog(catalogData, offersData);

  if (!merged.length) throw new Error("Refusing empty catalog");
  const ids = new Set();
  const documents = [];
  const imagesRoot = path.resolve("public/images");
  for (const product of merged) {
    if (ids.has(product.externalId)) throw new Error("Duplicate externalId");
    ids.add(product.externalId);
    if (!Number.isFinite(product.price) || product.price < 0 || !Number.isFinite(product.quantity)) throw new Error("Invalid price or quantity");
    if (product.image) {
      const file = path.resolve(imagesRoot, product.image);
      if (!file.startsWith(imagesRoot + path.sep)) throw new Error("Unsafe image path");
      await fs.access(file);
    }
    const document = new Product(product);
    await document.validate();
    documents.push(document.toObject());
  }
  if (mode === "--validate-only") {
    console.log(`Validated ${documents.length} products and image paths`);
    return;
  }
  await mongoose.connect(process.env.MONGO_URI);
  const {assertLegacyReplacementAllowed} = require('./services/catalog-storage');
  await assertLegacyReplacementAllowed(mongoose.connection.db);
  // Stage the complete replacement and indexes before an atomic rename.
  const staging = mongoose.connection.db.collection(`products_import_${Date.now()}`);
  try {
    await staging.insertMany(documents);
    for (const [keys, options] of Product.schema.indexes()) await staging.createIndex(keys, options);
    await staging.rename(Product.collection.collectionName, { dropTarget: true });
  } catch (error) {
    await staging.drop().catch(() => {});
    throw error;
  }

  console.log(`Inserted ${merged.length} products with description and image`);
  await mongoose.disconnect();
}

module.exports = { mergeCatalog };

if (require.main === module) run().catch((err) => {
  console.error("Catalog import failed:", err.message);
  mongoose.disconnect().finally(() => process.exit(1));
});
