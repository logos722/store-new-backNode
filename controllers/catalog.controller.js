const { host } = require("../constants/url");
const Product = require("../models/product.model");
const { QueryError, catalogParameters } = require("../utils/queryParameters");

exports.getByCategory = async (req, res) => {
  try {
    const groupId = req.params.category; // на самом деле это UUID группы
    if (typeof groupId !== 'string' || !groupId || groupId.length > 200) throw new QueryError('Invalid group');

    const options = catalogParameters(req.query);
    const {page: pageNum, limit: limitNum, skip} = options;
    const filter = { groupId };
    if (options.category !== undefined) filter.category = options.category;
    if (options.categories) filter.category = { $in: options.categories };
    if (options.minPrice !== undefined || options.maxPrice !== undefined) {
      filter.price = {};
      if (options.minPrice !== undefined) filter.price.$gte = options.minPrice;
      if (options.maxPrice !== undefined) filter.price.$lte = options.maxPrice;
    }
    if (options.inStock) filter.quantity = { $gt: 0 };

    // Общее число товаров
    const total = await Product.countDocuments(filter);

    const prods = await Product.find(filter).sort(options.sort).skip(skip).limit(limitNum);
    if (total === 0) {
      return res.status(404).json({ error: "Category not found" });
    }
    const products = prods.map((p) => ({
      id: p.externalId,
      name: p.name,
      slug: p.slug,
      description: p.description,
      price: p.price,
      image: p.image ? `${host}/images/${p.image.replace(/^\//, "")}` : null,
      stock: p.quantity,
      inStock: p.quantity > 0 ? true : false,
    }));

    const totalPages = Math.ceil(total / limitNum);

    res.json({ category: groupId, products, page: pageNum, totalPages, total });
  } catch (err) {
    if (err instanceof QueryError) return res.status(400).json({ code: "INVALID_QUERY", error: err.message });
    console.error("Catalog lookup failed");
    res.status(500).json({ error: "Internal Server Error" });
  }
};
