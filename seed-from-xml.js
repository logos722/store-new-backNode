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

async function run() {
  const mode = process.argv[2];
  if (!["--validate-only", "--replace-catalog"].includes(mode)) {
    throw new Error("Explicit --validate-only or --replace-catalog required; use deploy/bin/import.sh for backup first");
  }

  // Парсим XML-файлы
  const catalogData = await parseXmlFile("./data/import.xml");
  const offersData = await parseXmlFile("./data/offers.xml");

  // Собираем список ID свойств категории из классификатора
  const propsDefs =
    catalogData.КоммерческаяИнформация.Классификатор.Свойства.Свойство;
  const propsArr = Array.isArray(propsDefs) ? propsDefs : [propsDefs];
  const categoryPropIds = propsArr
    .filter((def) => def.Наименование === "Категория")
    .map((def) => def.Ид);

  // Извлекаем массивы товаров и предложений
  const itemsNode = catalogData.КоммерческаяИнформация.Каталог.Товары.Товар;
  const offersNode =
    offersData.КоммерческаяИнформация.ПакетПредложений.Предложения.Предложение;
  const productsArr = Array.isArray(itemsNode) ? itemsNode : [itemsNode];
  const offersArr = Array.isArray(offersNode) ? offersNode : [offersNode];

  // Собираем карту предложений по Ид
  const offerMap = {};
  offersArr.forEach((o) => {
    offerMap[o.Ид] = o;
  });

  // Маппим и формируем конечные объекты
  const merged = productsArr.map((p) => {
    const o = offerMap[p.Ид] || {};
    // Цена
    const price = o.Цены?.Цена?.ЦенаЗаЕдиницу
      ? parseFloat(o.Цены.Цена.ЦенаЗаЕдиницу)
      : 0;
    // Количество
    const quantity = o.Количество ? parseFloat(o.Количество) : 0;
    // Описание из тега <Описание>
    const description =
      p.Описание ||
      p.ЗначенияРеквизитов.ЗначениеРеквизита.find(
        (r) => r.Наименование === "Полное наименование"
      )?.Значение ||
      "";

    const slug = p.Наименование ? generateSlug(p.Наименование) : "";

    // Путь к картинке
    const image =
      p.Картинка ||
      p.ЗначенияРеквизитов.ЗначениеРеквизита.find(
        (r) => r.Наименование === "ОписаниеФайла"
      )?.Значение ||
      null;

    let category = null;
    const vals = p.ЗначенияСвойств?.ЗначенияСвойства;
    if (vals) {
      const valsArr = Array.isArray(vals) ? vals : [vals];
      const catVal = valsArr.find(
        (v) => categoryPropIds.includes(v.Ид) && v.Значение
      );
      if (catVal && catVal.Значение) {
        category = catVal.Значение;
      }
    }

    return {
      externalId: p.Ид,
      name: p.Наименование,
      fullName: p.Наименование,
      slug,
      name_search: normalizeRu(p.Наименование || ""),
      fullName_search: normalizeRu(p.Наименование || ""),
      description,
      unit: p.БазоваяЕдиница._,
      unitCode: p.БазоваяЕдиница.Код,
      groupId: Array.isArray(p.Группы.Ид) ? p.Группы.Ид[0] : p.Группы.Ид,
      weight: parseFloat(
        p.ЗначенияРеквизитов.ЗначениеРеквизита.find(
          (r) => r.Наименование === "Вес"
        )?.Значение || 0
      ),
      price,
      currency: o.Цены?.Цена?.Валюта || null,
      quantity,
      image,
      category,
    };
  });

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

run().catch((err) => {
  console.error("Catalog import failed:", err.message);
  mongoose.disconnect().finally(() => process.exit(1));
});
