const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { getDbPool } = require("../config/db");
const {
  deleteFromSharedCache,
  getJsonFromSharedCache,
  setJsonInSharedCache,
} = require("../lib/cache");

const PRODUCTS_TABLE = "products";
const productsDataDir = path.join(__dirname, "..", "data");
const productsDataFile = path.join(productsDataDir, "products.fallback.json");
const TRENDING_LIMIT = 4;
const PRODUCT_LIST_CACHE_TTL_MS = Math.max(0, Number(process.env.PRODUCT_LIST_CACHE_TTL_MS || 15000));
const PRODUCT_FULL_CACHE_KEY = "products:list:full:v1";
const PRODUCT_SUMMARY_CACHE_KEY = "products:list:summary:v1";

let productStoreReadyPromise = null;
let cachedProductList = null;
let cachedProductListExpiresAt = 0;
let cachedProductListPromise = null;
let cachedProductSummaryList = null;
let cachedProductSummaryListExpiresAt = 0;
let cachedProductSummaryListPromise = null;

const hasDatabaseConnection = () => Boolean(getDbPool());

const ensureProductsFile = () => {
  if (!fs.existsSync(productsDataDir)) {
    fs.mkdirSync(productsDataDir, { recursive: true });
  }

  if (!fs.existsSync(productsDataFile)) {
    fs.writeFileSync(productsDataFile, "[]", "utf8");
  }
};

const loadProductsFromFile = () => {
  ensureProductsFile();

  try {
    const raw = fs.readFileSync(productsDataFile, "utf8");
    const parsed = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    console.warn("Failed to read products fallback store:", error.message);
    return [];
  }
};

const saveProductsToFile = (products) => {
  ensureProductsFile();
  fs.writeFileSync(productsDataFile, JSON.stringify(products, null, 2), "utf8");
};

const invalidateProductListCache = () => {
  cachedProductList = null;
  cachedProductListExpiresAt = 0;
  cachedProductListPromise = null;
  cachedProductSummaryList = null;
  cachedProductSummaryListExpiresAt = 0;
  cachedProductSummaryListPromise = null;

  deleteFromSharedCache([PRODUCT_FULL_CACHE_KEY, PRODUCT_SUMMARY_CACHE_KEY]).catch(() => {});
};

const readSharedProductCollection = async (cacheKey) => {
  if (PRODUCT_LIST_CACHE_TTL_MS <= 0) {
    return null;
  }

  const cachedValue = await getJsonFromSharedCache(cacheKey);
  return Array.isArray(cachedValue) ? cachedValue : null;
};

const writeSharedProductCollection = (cacheKey, products) => {
  if (PRODUCT_LIST_CACHE_TTL_MS <= 0 || !Array.isArray(products)) {
    return;
  }

  setJsonInSharedCache(cacheKey, products, PRODUCT_LIST_CACHE_TTL_MS).catch(() => {});
};

const parseCsvField = (value) => {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value
      .flatMap((item) => parseCsvField(item))
      .map((item) => String(item || "").trim())
      .filter(Boolean);
  }

  return String(value)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
};

const normalizeTrendingPosition = (value) => {
  if (value === undefined || value === null || value === "") {
    return null;
  }

  const parsed = Number(value);
  if (!Number.isInteger(parsed)) {
    return null;
  }

  return Math.min(TRENDING_LIMIT, Math.max(1, parsed));
};

const normalizeImageUrlValue = (value) => {
  if (!value) return "";

  const raw = String(value).trim();
  if (!raw) return "";

  if (
    raw.startsWith("http://") ||
    raw.startsWith("https://") ||
    raw.startsWith("data:") ||
    raw.startsWith("blob:")
  ) {
    return raw;
  }

  const normalizedSlashes = raw.replace(/\\/g, "/");
  const uploadsIndex = normalizedSlashes.toLowerCase().indexOf("/uploads/");
  if (uploadsIndex >= 0) {
    return normalizedSlashes.slice(uploadsIndex);
  }

  if (normalizedSlashes.startsWith("uploads/")) {
    return `/${normalizedSlashes}`;
  }

  return raw;
};

const parseGalleryField = (value) => {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) {
    const normalizedItems = value.flatMap((item) => {
      if (typeof item === "string" && (item.includes("[") || item.includes(",") || item.includes("\n"))) {
        return parseGalleryField(item) || [];
      }

      return [normalizeImageUrlValue(item)];
    });

    return [...new Set(normalizedItems.filter(Boolean))];
  }

  const raw = String(value || "").trim();
  if (!raw) return [];

  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.map((item) => normalizeImageUrlValue(item)).filter(Boolean);
    }
  } catch {
    // Fall back to newline/comma separated parsing below.
  }

  return raw
    .split(/[\n,]/)
    .map((item) => normalizeImageUrlValue(item))
    .filter(Boolean);
};

const normalizeUploadedFile = (file) => {
  if (!file) return "";
  if (file.path && (file.path.startsWith("http://") || file.path.startsWith("https://"))) {
    return file.path;
  }
  // Allow local files as fallback
  if (file.filename) return `/uploads/products/${file.filename}`;
  return "";
};

const normalizeSizeKey = (value) => String(value || "").trim().toUpperCase();

const normalizeSizeStockMap = (value, sizes = []) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  const allowedSizes = new Set(
    (Array.isArray(sizes) ? sizes : []).map((size) => normalizeSizeKey(size)).filter(Boolean)
  );
  const normalized = {};

  for (const [rawSize, rawQty] of Object.entries(value)) {
    const size = normalizeSizeKey(rawSize);
    const quantity = Math.trunc(Number(rawQty));

    if (!size || !Number.isInteger(quantity) || quantity < 0) {
      continue;
    }

    if (allowedSizes.size > 0 && !allowedSizes.has(size)) {
      continue;
    }

    normalized[size] = quantity;
  }

  return normalized;
};

const normalizeSizeChartMap = (value, sizes = []) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  const allowedSizes = new Set(
    (Array.isArray(sizes) ? sizes : []).map((size) => normalizeSizeKey(size)).filter(Boolean)
  );
  const normalized = {};

  for (const [rawSize, rawValue] of Object.entries(value)) {
    const size = normalizeSizeKey(rawSize);
    const measurement = Number(rawValue);

    if (!size || !Number.isFinite(measurement) || measurement <= 0) {
      continue;
    }

    if (allowedSizes.size > 0 && !allowedSizes.has(size)) {
      continue;
    }

    normalized[size] = Number(measurement.toFixed(2));
  }

  return normalized;
};

const parseSizeStockField = (value, sizes = []) => {
  if (value === undefined) return undefined;

  if (Array.isArray(value)) {
    const merged = value.reduce((accumulator, item) => {
      const parsedItem = parseSizeStockField(item, sizes);
      if (!parsedItem || typeof parsedItem !== "object" || Array.isArray(parsedItem)) {
        return accumulator;
      }

      return { ...accumulator, ...parsedItem };
    }, {});

    return normalizeSizeStockMap(merged, sizes);
  }

  if (value && typeof value === "object" && !Array.isArray(value)) {
    return normalizeSizeStockMap(value, sizes);
  }

  const raw = String(value || "").trim();
  if (!raw) return {};

  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return normalizeSizeStockMap(parsed, sizes);
    }
  } catch {
    // Fall back to "SIZE:QTY" list parsing.
  }

  const parsedMap = {};
  raw
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean)
    .forEach((entry) => {
      const [rawSize, rawQty] = entry.split(":");
      const size = normalizeSizeKey(rawSize);
      const quantity = Math.trunc(Number(rawQty));

      if (!size || !Number.isInteger(quantity) || quantity < 0) {
        return;
      }

      parsedMap[size] = quantity;
    });

  return normalizeSizeStockMap(parsedMap, sizes);
};

const parseSizeChartField = (value, sizes = []) => {
  if (value === undefined) return undefined;

  if (Array.isArray(value)) {
    const merged = value.reduce((accumulator, item) => {
      const parsedItem = parseSizeChartField(item, sizes);
      if (!parsedItem || typeof parsedItem !== "object" || Array.isArray(parsedItem)) {
        return accumulator;
      }

      return { ...accumulator, ...parsedItem };
    }, {});

    return normalizeSizeChartMap(merged, sizes);
  }

  if (value && typeof value === "object" && !Array.isArray(value)) {
    return normalizeSizeChartMap(value, sizes);
  }

  const raw = String(value || "").trim();
  if (!raw) return {};

  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return normalizeSizeChartMap(parsed, sizes);
    }
  } catch {
    // Fall back to "SIZE:VALUE" list parsing.
  }

  const parsedMap = {};
  raw
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean)
    .forEach((entry) => {
      const [rawSize, rawValue] = entry.split(":");
      const size = normalizeSizeKey(rawSize);
      const measurement = Number(rawValue);

      if (!size || !Number.isFinite(measurement) || measurement <= 0) {
        return;
      }

      parsedMap[size] = Number(measurement.toFixed(2));
    });

  return normalizeSizeChartMap(parsedMap, sizes);
};

const normalizePayload = (body, files, { requireImage = false } = {}) => {
  const pickLastValue = (value) => (Array.isArray(value) ? value[value.length - 1] : value);

  const payload = {};

  if (body.name !== undefined) payload.name = pickLastValue(body.name);
  if (body.price !== undefined) payload.price = Number(pickLastValue(body.price));
  if (body.mrp !== undefined && pickLastValue(body.mrp) !== "") payload.mrp = Number(pickLastValue(body.mrp));
  if (body.category !== undefined) payload.category = pickLastValue(body.category);
  if (body.sizes !== undefined) payload.sizes = parseCsvField(body.sizes);
  if (body.colors !== undefined) payload.colors = parseCsvField(body.colors);
  if (body.description !== undefined) payload.description = pickLastValue(body.description);
  if (body.stock !== undefined) payload.stock = Number(pickLastValue(body.stock));
  if (body.sizeStock !== undefined) payload.sizeStock = parseSizeStockField(body.sizeStock, payload.sizes);
  if (body.sizeChart !== undefined) payload.sizeChart = parseSizeChartField(body.sizeChart, payload.sizes);
  if (body.brand !== undefined) payload.brand = pickLastValue(body.brand);
  if (body.rating !== undefined) payload.rating = pickLastValue(body.rating);
  if (body.material !== undefined) payload.material = pickLastValue(body.material);
  if (body.fit !== undefined) payload.fit = pickLastValue(body.fit);
  if (body.careInstructions !== undefined) payload.careInstructions = pickLastValue(body.careInstructions);
  if (body.sku !== undefined) payload.sku = pickLastValue(body.sku);
  if (body.isTrending !== undefined) {
    const isTrendingValue = pickLastValue(body.isTrending);
    payload.isTrending =
      isTrendingValue === true ||
      isTrendingValue === "true" ||
      isTrendingValue === "1" ||
      isTrendingValue === 1;
  }
  if (body.trendingPosition !== undefined) {
    payload.trendingPosition = normalizeTrendingPosition(pickLastValue(body.trendingPosition));
  }

  const primaryFile = files?.image?.[0];
  const galleryFiles = Array.isArray(files?.galleryImages) ? files.galleryImages : [];

  if (primaryFile?.path || primaryFile?.filename) {
    payload.imageUrl = normalizeUploadedFile(primaryFile);
  } else if (body.imageUrl) {
    payload.imageUrl = normalizeImageUrlValue(pickLastValue(body.imageUrl));
  } else if (body.image) {
    payload.imageUrl = normalizeImageUrlValue(pickLastValue(body.image));
  }

  const galleryFromBody = parseGalleryField(body.galleryImages);
  const galleryFromFiles = galleryFiles.map((file) => normalizeUploadedFile(file)).filter(Boolean);

  if (galleryFromBody !== undefined || galleryFromFiles.length > 0) {
    payload.galleryImages = [...new Set([...(galleryFromBody || []), ...galleryFromFiles])];
  }

  if (requireImage && !payload.imageUrl) {
    const error = new Error("Product image is required");
    error.statusCode = 400;
    throw error;
  }

  if (payload.isTrending === false) {
    payload.trendingPosition = null;
  }

  return payload;
};

const asyncHandler = (handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (error) {
    console.error("PRODUCT CONTROLLER ERROR:");
    console.error(error);

    const statusCode = Number(error.statusCode) || 500;

    return res.status(statusCode).json({
      message: error.message || "Unexpected server error",
    });
  }
};

const sortProductsDesc = (items = []) => {
  return [...items].sort((a, b) => {
    const aTime = new Date(a.createdAt || 0).getTime();
    const bTime = new Date(b.createdAt || 0).getTime();
    return bTime - aTime;
  });
};

const getCategoryKey = (value) => String(value || "").trim().toLowerCase();

const getProductTimestamp = (product) => {
  const value = product?.updatedAt || product?.createdAt || 0;
  const parsed = new Date(value).getTime();
  return Number.isNaN(parsed) ? 0 : parsed;
};

const sortTrendingCandidates = (left, right) => {
  const leftPosition = normalizeTrendingPosition(left.trendingPosition) ?? Number.MAX_SAFE_INTEGER;
  const rightPosition = normalizeTrendingPosition(right.trendingPosition) ?? Number.MAX_SAFE_INTEGER;

  if (leftPosition !== rightPosition) {
    return leftPosition - rightPosition;
  }

  return getProductTimestamp(right) - getProductTimestamp(left);
};

const reconcileCategoryTrendingAssignments = (
  products,
  { updatedProductId = null, previousTrendingPosition = null } = {}
) => {
  const nextProducts = products.map((product) => ({ ...product }));
  const normalizedUpdatedId = updatedProductId ? String(updatedProductId) : null;
  const updatedProduct = normalizedUpdatedId
    ? nextProducts.find((product) => String(product._id) === normalizedUpdatedId)
    : null;
  const updatedTargetPosition = normalizeTrendingPosition(updatedProduct?.trendingPosition);
  const previousPosition = normalizeTrendingPosition(previousTrendingPosition);
  const assignedPositions = new Map();
  const usedPositions = new Set();

  const assignPosition = (product, position) => {
    const normalizedPosition = normalizeTrendingPosition(position);
    if (!product || !normalizedPosition || usedPositions.has(normalizedPosition)) {
      return false;
    }

    usedPositions.add(normalizedPosition);
    assignedPositions.set(String(product._id), normalizedPosition);
    return true;
  };

  if (updatedProduct?.isTrending && updatedTargetPosition) {
    assignPosition(updatedProduct, updatedTargetPosition);
  }

  const remainingTrendingProducts = nextProducts
    .filter((product) => product.isTrending && String(product._id) !== normalizedUpdatedId)
    .sort(sortTrendingCandidates);

  for (const product of remainingTrendingProducts) {
    const currentPosition = normalizeTrendingPosition(product.trendingPosition);
    const preferredPositions = [];

    if (
      previousPosition &&
      updatedTargetPosition &&
      currentPosition === updatedTargetPosition &&
      previousPosition !== updatedTargetPosition
    ) {
      preferredPositions.push(previousPosition);
    }

    if (currentPosition) {
      preferredPositions.push(currentPosition);
    }

    for (let position = 1; position <= TRENDING_LIMIT; position += 1) {
      if (!preferredPositions.includes(position)) {
        preferredPositions.push(position);
      }
    }

    const nextPosition = preferredPositions.find((position) => !usedPositions.has(position));
    if (nextPosition) {
      assignPosition(product, nextPosition);
    }
  }

  return nextProducts.map((product) => {
    const assignedPosition = assignedPositions.get(String(product._id));
    if (assignedPosition) {
      return {
        ...product,
        isTrending: true,
        trendingPosition: assignedPosition,
      };
    }

    if (product.isTrending) {
      return {
        ...product,
        isTrending: false,
        trendingPosition: null,
      };
    }

    return {
      ...product,
      trendingPosition: normalizeTrendingPosition(product.trendingPosition),
    };
  });
};

const reconcileTrendingAssignments = (
  products,
  { updatedProductId = null, previousTrendingPosition = null } = {}
) => {
  const normalizedUpdatedId = updatedProductId ? String(updatedProductId) : null;
  const nextProducts = products.map((product) => ({ ...product }));
  const updatedProduct = normalizedUpdatedId
    ? nextProducts.find((product) => String(product._id) === normalizedUpdatedId)
    : null;

  if (!updatedProduct) {
    return nextProducts;
  }

  const targetCategory = getCategoryKey(updatedProduct.category);
  if (!targetCategory) {
    return nextProducts;
  }

  const categoryProducts = nextProducts.filter(
    (product) => getCategoryKey(product.category) === targetCategory
  );
  const reconciledCategoryProducts = reconcileCategoryTrendingAssignments(categoryProducts, {
    updatedProductId,
    previousTrendingPosition,
  });
  const reconciledById = new Map(
    reconciledCategoryProducts.map((product) => [String(product._id), product])
  );

  return nextProducts.map((product) =>
    reconciledById.get(String(product._id)) || product
  );
};

const syncTrendingAssignmentsInDatabase = async (
  connection,
  product,
  { previousTrendingPosition = null } = {}
) => {
  const categoryKey = getCategoryKey(product?.category);
  if (!categoryKey) {
    return product;
  }

  const [rows] = await connection.query(
    `SELECT * FROM ${PRODUCTS_TABLE} WHERE LOWER(TRIM(category)) = ? ORDER BY created_at DESC`,
    [categoryKey]
  );
  const categoryProducts = (Array.isArray(rows) ? rows : []).map(mapRowToProduct);
  const reconciledProducts = reconcileCategoryTrendingAssignments(categoryProducts, {
    updatedProductId: product._id,
    previousTrendingPosition,
  });
  const currentById = new Map(categoryProducts.map((item) => [String(item._id), item]));
  const syncedAt = new Date().toISOString();

  for (const reconciledProduct of reconciledProducts) {
    const currentProduct = currentById.get(String(reconciledProduct._id));
    if (!currentProduct) {
      continue;
    }

    const currentPosition = normalizeTrendingPosition(currentProduct.trendingPosition);
    const reconciledPosition = normalizeTrendingPosition(reconciledProduct.trendingPosition);

    if (
      Boolean(currentProduct.isTrending) === Boolean(reconciledProduct.isTrending) &&
      currentPosition === reconciledPosition
    ) {
      continue;
    }

    await connection.query(
      `
        UPDATE ${PRODUCTS_TABLE}
        SET is_trending = ?,
            trending_position = ?,
            updated_at = ?
        WHERE id = ?
      `,
      [
        reconciledProduct.isTrending ? 1 : 0,
        reconciledProduct.isTrending ? reconciledPosition : null,
        syncedAt,
        reconciledProduct._id,
      ]
    );
  }

  return reconciledProducts.find((item) => String(item._id) === String(product._id)) || product;
};

const normalizeStoredProduct = (product) => {
  const safeImageUrl = normalizeImageUrlValue(product.imageUrl || product.image);
  const safeGalleryImages = [...new Set(
    (Array.isArray(product.galleryImages) ? product.galleryImages : [])
      .map((image) => normalizeImageUrlValue(image))
      .filter(Boolean)
  )];
  const mergedImages = [...new Set([safeImageUrl, ...safeGalleryImages].filter(Boolean))];
  const trendingPosition = normalizeTrendingPosition(product.trendingPosition);
  const normalizedSizes = Array.isArray(product.sizes) ? product.sizes : [];
  const sizeStock = normalizeSizeStockMap(product.sizeStock || product.size_stock, normalizedSizes);
  const sizeChart = normalizeSizeChartMap(product.sizeChart || product.size_chart, normalizedSizes);
  const hasSizeStockMap = Object.keys(sizeStock).length > 0;
  const sizeStockTotal = Object.values(sizeStock).reduce((sum, qty) => sum + Number(qty || 0), 0);
  const normalizedStock = hasSizeStockMap ? sizeStockTotal : Number(product.stock || 0);

  return {
    id: product.id || product._id,
    _id: product._id || product.id,
    ...product,
    sizes: normalizedSizes,
    sizeStock,
    sizeChart,
    stock: Math.max(0, Math.trunc(Number(normalizedStock) || 0)),
    reviewCount: Math.max(0, Math.trunc(Number(product.reviewCount ?? product.review_count ?? 0) || 0)),
    averageRating: Number.isFinite(Number(product.averageRating ?? product.average_rating))
      ? Number(Number(product.averageRating ?? product.average_rating).toFixed(2))
      : 0,
    isTrending: Boolean(product.isTrending),
    trendingPosition,
    imageUrl: safeImageUrl || mergedImages[0] || "",
    image: safeImageUrl || mergedImages[0] || "",
    images: mergedImages,
    galleryImages: mergedImages.slice(1),
    additionalImages: mergedImages.slice(1),
    gallery: mergedImages.slice(1),
  };
};

const summarizeProductForList = (product) => {
  const normalizedProduct = normalizeStoredProduct(product);

  return {
    id: normalizedProduct.id,
    _id: normalizedProduct._id,
    name: normalizedProduct.name,
    price: normalizedProduct.price,
    mrp: normalizedProduct.mrp,
    category: normalizedProduct.category,
    sizes: Array.isArray(normalizedProduct.sizes) ? normalizedProduct.sizes : [],
    sizeStock: normalizedProduct.sizeStock || {},
    sizeChart: normalizedProduct.sizeChart || {},
    colors: Array.isArray(normalizedProduct.colors) ? normalizedProduct.colors : [],
    description: normalizedProduct.description,
    stock: normalizedProduct.stock,
    brand: normalizedProduct.brand,
    rating: normalizedProduct.rating,
    reviewCount: normalizedProduct.reviewCount,
    averageRating: normalizedProduct.averageRating,
    material: normalizedProduct.material,
    sku: normalizedProduct.sku,
    isTrending: normalizedProduct.isTrending,
    trendingPosition: normalizedProduct.trendingPosition,
    imageUrl: normalizedProduct.imageUrl,
    image: normalizedProduct.image,
    createdAt: normalizedProduct.createdAt,
    updatedAt: normalizedProduct.updatedAt,
  };
};

const seedTrendingDefaults = (products = []) => {
  const nextProducts = products.map((product) => ({ ...product }));
  const groupedProducts = new Map();
  let changed = false;

  nextProducts.forEach((product) => {
    const categoryKey = String(product.category || "").trim().toLowerCase();
    if (!categoryKey) {
      return;
    }

    if (!groupedProducts.has(categoryKey)) {
      groupedProducts.set(categoryKey, []);
    }

    groupedProducts.get(categoryKey).push(product);
  });

  groupedProducts.forEach((categoryProducts) => {
    if (categoryProducts.some((product) => product.isTrending)) {
      return;
    }

    sortProductsDesc(categoryProducts)
      .slice(0, TRENDING_LIMIT)
      .forEach((product, index) => {
        product.isTrending = true;
        product.trendingPosition = index + 1;
        changed = true;
      });
  });

  return { products: nextProducts, changed };
};

const getPoolOrThrow = () => {
  const pool = getDbPool();

  if (!pool) {
    const error = new Error("MySQL pool is not initialized");
    error.statusCode = 503;
    throw error;
  }

  return pool;
};

const parseJsonArray = (value) => {
  if (!value) return [];
  if (Array.isArray(value)) return value.filter(Boolean);

  try {
    const parsed = JSON.parse(String(value));
    return Array.isArray(parsed) ? parsed.filter(Boolean) : [];
  } catch {
    return [];
  }
};

const parseJsonObject = (value) => {
  if (!value) return {};
  if (value && typeof value === "object" && !Array.isArray(value)) return value;

  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

const toIsoString = (value) => {
  if (!value) return null;

  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const mapRowToProduct = (row) => {
  return normalizeStoredProduct({
    _id: row.id,
    name: row.name,
    price: row.price === null ? null : Number(row.price),
    mrp: row.mrp === null ? null : Number(row.mrp),
    category: row.category,
    sizes: parseJsonArray(row.sizes),
    sizeStock: parseJsonObject(row.size_stock),
    sizeChart: parseJsonObject(row.size_chart),
    colors: parseJsonArray(row.colors),
    description: row.description,
    stock: row.stock === null ? 0 : Number(row.stock),
    brand: row.brand,
    rating: row.rating,
    reviewCount: row.review_count,
    averageRating: row.average_rating,
    material: row.material,
    fit: row.fit,
    careInstructions: row.care_instructions,
    sku: row.sku,
    isTrending: row.is_trending === 1 || row.is_trending === true,
    trendingPosition: row.trending_position,
    imageUrl: row.image_url,
    galleryImages: parseJsonArray(row.gallery_images),
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  });
};

const insertProductRecord = async (connection, product) => {
  await connection.query(
    `
      INSERT INTO ${PRODUCTS_TABLE} (
        id,
        name,
        price,
        mrp,
        category,
        sizes,
        size_stock,
        size_chart,
        colors,
        description,
        stock,
        brand,
        rating,
        review_count,
        average_rating,
        material,
        fit,
        care_instructions,
        sku,
        is_trending,
        trending_position,
        image_url,
        gallery_images,
        created_at,
        updated_at
      )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    [
      product._id,
      product.name || "",
      Number(product.price || 0),
      product.mrp === undefined || product.mrp === null || product.mrp === "" ? null : Number(product.mrp),
      product.category || "",
      JSON.stringify(Array.isArray(product.sizes) ? product.sizes : []),
      JSON.stringify(product.sizeStock || {}),
      JSON.stringify(product.sizeChart || {}),
      JSON.stringify(Array.isArray(product.colors) ? product.colors : []),
      product.description || "",
      Number(product.stock || 0),
      product.brand || "",
      product.rating || "",
      Math.max(0, Math.trunc(Number(product.reviewCount || 0) || 0)),
      Number(Number(product.averageRating || 0).toFixed(2)),
      product.material || "",
      product.fit || "",
      product.careInstructions || "",
      product.sku || "",
      product.isTrending ? 1 : 0,
      product.isTrending ? normalizeTrendingPosition(product.trendingPosition) : null,
      product.imageUrl || "",
      JSON.stringify(Array.isArray(product.galleryImages) ? product.galleryImages : []),
      product.createdAt,
      product.updatedAt,
    ]
  );
};

const ensureProductStore = async () => {
  if (productStoreReadyPromise) {
    return productStoreReadyPromise;
  }

  productStoreReadyPromise = (async () => {
    if (!hasDatabaseConnection()) {
      ensureProductsFile();
      const seededProducts = seedTrendingDefaults(loadProductsFromFile().map(normalizeStoredProduct));
      if (seededProducts.changed) {
        saveProductsToFile(seededProducts.products);
      }
      return;
    }

    const pool = getPoolOrThrow();

    await pool.query(`
      CREATE TABLE IF NOT EXISTS ${PRODUCTS_TABLE} (
        id CHAR(36) NOT NULL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        price DECIMAL(10, 2) NOT NULL DEFAULT 0,
        mrp DECIMAL(10, 2) NULL,
        category VARCHAR(120) NOT NULL,
        sizes JSON NOT NULL,
        size_stock JSON NULL,
        size_chart JSON NULL,
        colors JSON NOT NULL,
        description TEXT NULL,
        stock INT NOT NULL DEFAULT 0,
        brand VARCHAR(120) NULL,
        rating VARCHAR(64) NULL,
        review_count INT NOT NULL DEFAULT 0,
        average_rating DECIMAL(3, 2) NOT NULL DEFAULT 0,
        material VARCHAR(255) NULL,
        fit VARCHAR(120) NULL,
        care_instructions TEXT NULL,
        sku VARCHAR(120) NULL,
        image_url TEXT NOT NULL,
        gallery_images JSON NOT NULL,
        created_at DATETIME(3) NOT NULL,
        updated_at DATETIME(3) NOT NULL,
        INDEX idx_products_created_at (created_at),
        INDEX idx_products_category (category)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    const [stockColumns] = await pool.query(`SHOW COLUMNS FROM ${PRODUCTS_TABLE} LIKE 'stock'`);
    if (!Array.isArray(stockColumns) || stockColumns.length === 0) {
      await pool.query(`
        ALTER TABLE ${PRODUCTS_TABLE}
        ADD COLUMN stock INT NOT NULL DEFAULT 0 AFTER description
      `);
    }

    const [sizeStockColumns] = await pool.query(`SHOW COLUMNS FROM ${PRODUCTS_TABLE} LIKE 'size_stock'`);
    if (!Array.isArray(sizeStockColumns) || sizeStockColumns.length === 0) {
      await pool.query(`
        ALTER TABLE ${PRODUCTS_TABLE}
        ADD COLUMN size_stock JSON NULL AFTER sizes
      `);
    }

    const [sizeChartColumns] = await pool.query(`SHOW COLUMNS FROM ${PRODUCTS_TABLE} LIKE 'size_chart'`);
    if (!Array.isArray(sizeChartColumns) || sizeChartColumns.length === 0) {
      await pool.query(`
        ALTER TABLE ${PRODUCTS_TABLE}
        ADD COLUMN size_chart JSON NULL AFTER size_stock
      `);
    }

    const [trendingColumns] = await pool.query(`SHOW COLUMNS FROM ${PRODUCTS_TABLE} LIKE 'is_trending'`);
    if (!Array.isArray(trendingColumns) || trendingColumns.length === 0) {
      await pool.query(`
        ALTER TABLE ${PRODUCTS_TABLE}
        ADD COLUMN is_trending TINYINT(1) NOT NULL DEFAULT 0 AFTER sku
      `);
    }

    const [trendingPositionColumns] = await pool.query(`SHOW COLUMNS FROM ${PRODUCTS_TABLE} LIKE 'trending_position'`);
    if (!Array.isArray(trendingPositionColumns) || trendingPositionColumns.length === 0) {
      await pool.query(`
        ALTER TABLE ${PRODUCTS_TABLE}
        ADD COLUMN trending_position TINYINT NULL AFTER is_trending
      `);
    }

    const [reviewCountColumns] = await pool.query(`SHOW COLUMNS FROM ${PRODUCTS_TABLE} LIKE 'review_count'`);
    if (!Array.isArray(reviewCountColumns) || reviewCountColumns.length === 0) {
      await pool.query(`
        ALTER TABLE ${PRODUCTS_TABLE}
        ADD COLUMN review_count INT NOT NULL DEFAULT 0 AFTER rating
      `);
    }

    const [averageRatingColumns] = await pool.query(`SHOW COLUMNS FROM ${PRODUCTS_TABLE} LIKE 'average_rating'`);
    if (!Array.isArray(averageRatingColumns) || averageRatingColumns.length === 0) {
      await pool.query(`
        ALTER TABLE ${PRODUCTS_TABLE}
        ADD COLUMN average_rating DECIMAL(3, 2) NOT NULL DEFAULT 0 AFTER review_count
      `);
    }

    const [seedRows] = await pool.query(`
      SELECT id, category, is_trending, trending_position
      FROM ${PRODUCTS_TABLE}
      ORDER BY created_at DESC
    `);
    const groupedSeedRows = new Map();

    for (const row of Array.isArray(seedRows) ? seedRows : []) {
      const categoryKey = String(row.category || "").trim().toLowerCase();
      if (!categoryKey) {
        continue;
      }

      if (!groupedSeedRows.has(categoryKey)) {
        groupedSeedRows.set(categoryKey, []);
      }

      groupedSeedRows.get(categoryKey).push(row);
    }

    const seededAt = new Date().toISOString().slice(0, 23).replace("T", " ");
    for (const rows of groupedSeedRows.values()) {
      const featuredRows = rows.filter((row) => row.is_trending === 1 || row.is_trending === true);
      const assignedPositions = new Set();
      const updates = [];

      for (const row of featuredRows) {
        const normalizedPosition = normalizeTrendingPosition(row.trending_position);
        if (normalizedPosition && !assignedPositions.has(normalizedPosition)) {
          assignedPositions.add(normalizedPosition);
          continue;
        }

        updates.push(row);
      }

      const nextOpenPositions = [];
      for (let position = 1; position <= TRENDING_LIMIT; position += 1) {
        if (!assignedPositions.has(position)) {
          nextOpenPositions.push(position);
        }
      }

      if (featuredRows.length === 0) {
        rows.slice(0, TRENDING_LIMIT).forEach((row, index) => {
          updates.push({ ...row, is_trending: 1, trending_position: index + 1, forceTrending: true });
        });
      }

      for (let index = 0; index < updates.length; index += 1) {
        const row = updates[index];
        const nextPosition = row.forceTrending ? row.trending_position : nextOpenPositions[index] || null;
        if (!nextPosition) {
          continue;
        }

        await pool.query(
          `
            UPDATE ${PRODUCTS_TABLE}
            SET is_trending = ?,
                trending_position = ?,
                updated_at = ?
            WHERE id = ?
          `,
          [row.forceTrending ? 1 : 1, nextPosition, seededAt, row.id]
        );
      }
    }
  })();

  try {
    await productStoreReadyPromise;
  } catch (error) {
    productStoreReadyPromise = null;
    throw error;
  }
};

const readProductsFromStoreUncached = async () => {
  await ensureProductStore();

  if (!hasDatabaseConnection()) {
    return sortProductsDesc(loadProductsFromFile()).map(normalizeStoredProduct);
  }

  const pool = getPoolOrThrow();
  const [rows] = await pool.query(`SELECT * FROM ${PRODUCTS_TABLE} ORDER BY created_at DESC`);
  return rows.map(mapRowToProduct);
};

const readProductSummariesFromStoreUncached = async () => {
  await ensureProductStore();

  if (!hasDatabaseConnection()) {
    return sortProductsDesc(loadProductsFromFile()).map(normalizeStoredProduct).map(summarizeProductForList);
  }

  const pool = getPoolOrThrow();
  const [rows] = await pool.query(
    `
      SELECT
        id,
        name,
        price,
        mrp,
        category,
        sizes,
        size_stock,
        size_chart,
        colors,
        description,
        stock,
        brand,
        rating,
        review_count,
        average_rating,
        material,
        sku,
        is_trending,
        trending_position,
        image_url,
        created_at,
        updated_at
      FROM ${PRODUCTS_TABLE}
      ORDER BY created_at DESC
    `
  );

  return rows.map(mapRowToProduct).map(summarizeProductForList);
};

const readProductsFromStore = async () => {
  if (PRODUCT_LIST_CACHE_TTL_MS <= 0) {
    return readProductsFromStoreUncached();
  }

  const now = Date.now();
  if (Array.isArray(cachedProductList) && cachedProductListExpiresAt > now) {
    return cachedProductList;
  }

  if (cachedProductListPromise) {
    return cachedProductListPromise;
  }

  const sharedProducts = await readSharedProductCollection(PRODUCT_FULL_CACHE_KEY);
  if (sharedProducts) {
    cachedProductList = sharedProducts;
    cachedProductListExpiresAt = Date.now() + PRODUCT_LIST_CACHE_TTL_MS;
    return sharedProducts;
  }

  cachedProductListPromise = (async () => {
    const products = await readProductsFromStoreUncached();
    cachedProductList = products;
    cachedProductListExpiresAt = Date.now() + PRODUCT_LIST_CACHE_TTL_MS;
    writeSharedProductCollection(PRODUCT_FULL_CACHE_KEY, products);
    return products;
  })();

  try {
    return await cachedProductListPromise;
  } catch (error) {
    invalidateProductListCache();
    throw error;
  } finally {
    cachedProductListPromise = null;
  }
};

const readProductSummariesFromStore = async () => {
  if (PRODUCT_LIST_CACHE_TTL_MS <= 0) {
    return readProductSummariesFromStoreUncached();
  }

  const now = Date.now();
  if (Array.isArray(cachedProductSummaryList) && cachedProductSummaryListExpiresAt > now) {
    return cachedProductSummaryList;
  }

  if (cachedProductSummaryListPromise) {
    return cachedProductSummaryListPromise;
  }

  const sharedProducts = await readSharedProductCollection(PRODUCT_SUMMARY_CACHE_KEY);
  if (sharedProducts) {
    cachedProductSummaryList = sharedProducts;
    cachedProductSummaryListExpiresAt = Date.now() + PRODUCT_LIST_CACHE_TTL_MS;
    return sharedProducts;
  }

  cachedProductSummaryListPromise = (async () => {
    const products = await readProductSummariesFromStoreUncached();
    cachedProductSummaryList = products;
    cachedProductSummaryListExpiresAt = Date.now() + PRODUCT_LIST_CACHE_TTL_MS;
    writeSharedProductCollection(PRODUCT_SUMMARY_CACHE_KEY, products);
    return products;
  })();

  try {
    return await cachedProductSummaryListPromise;
  } catch (error) {
    invalidateProductListCache();
    throw error;
  } finally {
    cachedProductSummaryListPromise = null;
  }
};

const findProductById = async (productId) => {
  const normalizedId = String(productId || "").trim();
  if (!normalizedId) return null;

  await ensureProductStore();

  if (!hasDatabaseConnection()) {
    const products = loadProductsFromFile().map(normalizeStoredProduct);
    return products.find((product) => String(product._id) === normalizedId) || null;
  }

  const pool = getPoolOrThrow();
  const [rows] = await pool.query(`SELECT * FROM ${PRODUCTS_TABLE} WHERE id = ? LIMIT 1`, [normalizedId]);
  return rows[0] ? mapRowToProduct(rows[0]) : null;
};

// Public product URLs are /products/<name-slug>-<first 8 chars of the id>.
// Accepts a full id, or that 8-character prefix (read-only lookups only).
const findProductByKey = async (key) => {
  const normalizedKey = String(key || "").trim();
  if (!normalizedKey) return null;

  const exact = await findProductById(normalizedKey);
  if (exact || !/^[0-9a-f]{8}$/i.test(normalizedKey)) return exact;

  const prefix = normalizedKey.toLowerCase();
  if (!hasDatabaseConnection()) {
    const products = loadProductsFromFile().map(normalizeStoredProduct);
    return products.find((product) => String(product._id).toLowerCase().startsWith(prefix)) || null;
  }

  const pool = getPoolOrThrow();
  const [rows] = await pool.query(`SELECT * FROM ${PRODUCTS_TABLE} WHERE id LIKE ? ORDER BY created_at DESC LIMIT 1`, [`${prefix}%`]);
  return rows[0] ? mapRowToProduct(rows[0]) : null;
};

const updateProductReviewStats = async (productId, reviewStats = {}) => {
  const normalizedId = String(productId || "").trim();
  if (!normalizedId) {
    return null;
  }

  const reviewCount = Math.max(0, Math.trunc(Number(reviewStats.reviewCount || 0) || 0));
  const averageRatingRaw = Number(reviewStats.averageRating || 0);
  const averageRating = Number.isFinite(averageRatingRaw)
    ? Number(Math.max(0, Math.min(5, averageRatingRaw)).toFixed(2))
    : 0;

  await ensureProductStore();

  if (!hasDatabaseConnection()) {
    const products = loadProductsFromFile().map(normalizeStoredProduct);
    const nextProducts = products.map((product) => {
      if (String(product._id) !== normalizedId) {
        return product;
      }

      return {
        ...product,
        reviewCount,
        averageRating,
        updatedAt: new Date().toISOString(),
      };
    });

    saveProductsToFile(nextProducts);
    invalidateProductListCache();
    return nextProducts.find((product) => String(product._id) === normalizedId) || null;
  }

  const pool = getPoolOrThrow();
  await pool.query(
    `UPDATE ${PRODUCTS_TABLE} SET review_count = ?, average_rating = ?, updated_at = ? WHERE id = ?`,
    [reviewCount, averageRating, new Date().toISOString(), normalizedId]
  );
  invalidateProductListCache();
  return findProductById(normalizedId);
};

const reserveProductStockInFile = async (items) => {
  const products = loadProductsFromFile().map(normalizeStoredProduct);
  const productMap = new Map(products.map((product) => [String(product._id), product]));

  for (const item of Array.isArray(items) ? items : []) {
    const productId = String(item?.id || item?._id || "").trim();
    const quantity = Math.trunc(Number(item?.quantity || 0));

    if (!productId) {
      const error = new Error("Each order item must include a product id");
      error.statusCode = 400;
      throw error;
    }

    if (!Number.isInteger(quantity) || quantity <= 0) {
      const error = new Error(`Invalid quantity for product ${productId}`);
      error.statusCode = 400;
      throw error;
    }

    const product = productMap.get(productId);
    if (!product) {
      const error = new Error(`${String(item?.name || 'Product').trim() || 'Product'} is no longer available`);
      error.statusCode = 404;
      throw error;
    }

    const selectedSize = normalizeSizeKey(item?.size || "M");
    const hasSizeStock = product.sizeStock && Object.keys(product.sizeStock).length > 0;
    const availableStock = hasSizeStock
      ? Number(product.sizeStock[selectedSize] || 0)
      : Number(product.stock || 0);
    if (availableStock <= 0) {
      const error = new Error(`${product.name || item.name} is out of stock`);
      error.statusCode = 409;
      throw error;
    }

    if (availableStock < quantity) {
      const error = new Error(`Only ${availableStock} left for ${product.name || item.name}`);
      error.statusCode = 409;
      throw error;
    }

    if (hasSizeStock) {
      product.sizeStock[selectedSize] = availableStock - quantity;
      product.stock = Object.values(product.sizeStock).reduce((sum, qty) => sum + Number(qty || 0), 0);
    } else {
      product.stock = availableStock - quantity;
    }
    product.updatedAt = new Date().toISOString();
  }

  saveProductsToFile(products);
  invalidateProductListCache();
};

exports.addProduct = asyncHandler(async (req, res) => {
  // Step 1: API hit
  console.log('API HIT: /api/products (addProduct)');
  // Step 2: Log files and body
  console.log('req.body:', req.body);
  console.log('req.files:', req.files);
  // Step 3: Check Cloudinary ENV
  console.log('Cloudinary ENV:', {
    CLOUDINARY_CLOUD_NAME: process.env.CLOUDINARY_CLOUD_NAME,
    CLOUDINARY_API_KEY: process.env.CLOUDINARY_API_KEY,
    CLOUDINARY_API_SECRET: process.env.CLOUDINARY_API_SECRET,
  });
  // Step 4: Check file received
  if (req.files && req.files.image && req.files.image[0]) {
    console.log('FILE:', req.files.image[0]);
  } else {
    console.log('FILE: undefined (no image file received)');
  }
  await ensureProductStore();
  // Debug log: print uploaded file object for image
  if (req.files && req.files.image && req.files.image[0]) {
    console.log('Uploaded image file object:', req.files.image[0]);
  } else {
    console.log('No image file found in req.files');
  }
  const payload = normalizePayload(req.body, req.files, { requireImage: true });
  const timestamp = new Date().toISOString();

  const generatedId = crypto.randomUUID();

const product = normalizeStoredProduct({
  id: generatedId,
  _id: generatedId,
  ...payload,
  trendingPosition: payload.isTrending ? normalizeTrendingPosition(payload.trendingPosition) : null,
  image: payload.imageUrl,
  reviewCount: 0,
  averageRating: 0,
  createdAt: timestamp,
  updatedAt: timestamp,
});

  if (!hasDatabaseConnection()) {
    const products = sortProductsDesc(loadProductsFromFile().map(normalizeStoredProduct));
    products.unshift(product);
    const reconciledProducts = reconcileTrendingAssignments(products, {
      updatedProductId: product._id,
    });
    const createdProduct =
      reconciledProducts.find((item) => String(item._id) === String(product._id)) || product;
    saveProductsToFile(reconciledProducts);
    invalidateProductListCache();
    return res.status(201).json(createdProduct);
  }

  const pool = getPoolOrThrow();
  await insertProductRecord(pool, product);
  const createdProduct = await syncTrendingAssignmentsInDatabase(pool, product);
  invalidateProductListCache();
  return res.status(201).json(createdProduct);
});

exports.getProducts = asyncHandler(async (req, res) => {
  if (PRODUCT_LIST_CACHE_TTL_MS > 0) {
    const maxAgeSeconds = Math.max(1, Math.floor(PRODUCT_LIST_CACHE_TTL_MS / 1000));
    res.setHeader('Cache-Control', `public, max-age=${maxAgeSeconds}, stale-while-revalidate=${maxAgeSeconds}`);
  }

  const shouldReturnFullView = String(req.query.view || '').trim().toLowerCase() === 'full';
  return res.json(shouldReturnFullView ? await readProductsFromStore() : await readProductSummariesFromStore());
});

exports.getProductById = asyncHandler(async (req, res) => {
  const product = await findProductByKey(req.params.id);

  if (!product) {
    return res.status(404).json({ message: 'Product not found' });
  }

  res.setHeader('Cache-Control', 'no-store');
  return res.json(product);
});

exports.updateProduct = asyncHandler(async (req, res) => {
  await ensureProductStore();
  const payload = normalizePayload(req.body, req.files);

  if (!payload.imageUrl) {
    delete payload.imageUrl;
  }

  const existing = await findProductById(req.params.id);

  if (!existing) {
    return res.status(404).json({ message: "Product not found" });
  }

  const updatedProduct = normalizeStoredProduct({
    ...existing,
    ...payload,
    trendingPosition:
      payload.isTrending === false
        ? null
        : payload.trendingPosition !== undefined
          ? normalizeTrendingPosition(payload.trendingPosition)
          : existing.trendingPosition ?? null,
    image: payload.imageUrl || existing.image || existing.imageUrl,
    galleryImages:
      payload.galleryImages !== undefined
        ? payload.galleryImages
        : existing.galleryImages || existing.images?.slice(1) || [],
    updatedAt: new Date().toISOString(),
  });
  const previousTrendingPosition = existing.trendingPosition ?? null;

  if (!hasDatabaseConnection()) {
    const products = loadProductsFromFile().map(normalizeStoredProduct);
    const nextProducts = products.map((product) =>
      String(product._id) === String(req.params.id) ? updatedProduct : product
    );
    const reconciledProducts = reconcileTrendingAssignments(nextProducts, {
      updatedProductId: updatedProduct._id,
      previousTrendingPosition,
    });
    const savedProduct =
      reconciledProducts.find((product) => String(product._id) === String(updatedProduct._id)) || updatedProduct;
    saveProductsToFile(reconciledProducts);
    invalidateProductListCache();
    return res.json(savedProduct);
  }

  const pool = getPoolOrThrow();
  await pool.query(
    `
      UPDATE ${PRODUCTS_TABLE}
      SET
        name = ?,
        price = ?,
        mrp = ?,
        category = ?,
        sizes = ?,
        size_stock = ?,
        size_chart = ?,
        colors = ?,
        description = ?,
        stock = ?,
        brand = ?,
        rating = ?,
        review_count = ?,
        average_rating = ?,
        material = ?,
        fit = ?,
        care_instructions = ?,
        sku = ?,
        is_trending = ?,
        trending_position = ?,
        image_url = ?,
        gallery_images = ?,
        updated_at = ?
      WHERE id = ?
    `,
    [
      updatedProduct.name || "",
      Number(updatedProduct.price || 0),
      updatedProduct.mrp === undefined || updatedProduct.mrp === null || updatedProduct.mrp === "" ? null : Number(updatedProduct.mrp),
      updatedProduct.category || "",
      JSON.stringify(Array.isArray(updatedProduct.sizes) ? updatedProduct.sizes : []),
      JSON.stringify(updatedProduct.sizeStock || {}),
      JSON.stringify(updatedProduct.sizeChart || {}),
      JSON.stringify(Array.isArray(updatedProduct.colors) ? updatedProduct.colors : []),
      updatedProduct.description || "",
      Number(updatedProduct.stock || 0),
      updatedProduct.brand || "",
      updatedProduct.rating || "",
      Math.max(0, Math.trunc(Number(updatedProduct.reviewCount || 0) || 0)),
      Number(Number(updatedProduct.averageRating || 0).toFixed(2)),
      updatedProduct.material || "",
      updatedProduct.fit || "",
      updatedProduct.careInstructions || "",
      updatedProduct.sku || "",
      updatedProduct.isTrending ? 1 : 0,
      updatedProduct.isTrending ? normalizeTrendingPosition(updatedProduct.trendingPosition) : null,
      updatedProduct.imageUrl || "",
      JSON.stringify(Array.isArray(updatedProduct.galleryImages) ? updatedProduct.galleryImages : []),
      updatedProduct.updatedAt,
      req.params.id,
    ]
  );

  const savedProduct = await syncTrendingAssignmentsInDatabase(pool, updatedProduct, {
    previousTrendingPosition,
  });

  invalidateProductListCache();

  return res.json(savedProduct);
});

exports.deleteProduct = asyncHandler(async (req, res) => {
  await ensureProductStore();

  if (!hasDatabaseConnection()) {
    const products = loadProductsFromFile().map(normalizeStoredProduct);
    const nextProducts = products.filter((product) => String(product._id) !== String(req.params.id));

    if (nextProducts.length === products.length) {
      return res.status(404).json({ message: "Product not found" });
    }

    saveProductsToFile(nextProducts);
    invalidateProductListCache();
    return res.json({ message: "Product deleted successfully" });
  }

  const pool = getPoolOrThrow();
  const [result] = await pool.query(`DELETE FROM ${PRODUCTS_TABLE} WHERE id = ?`, [req.params.id]);

  if (result.affectedRows === 0) {
    return res.status(404).json({ message: "Product not found" });
  }

  invalidateProductListCache();
  return res.json({ message: "Product deleted successfully" });
});

exports.ensureProductStore = ensureProductStore;
exports.findProductById = findProductById;
exports.findProductByKey = findProductByKey;
exports.readProductSummariesFromStore = readProductSummariesFromStore;
exports.reserveProductStockInFile = reserveProductStockInFile;
exports.invalidateProductListCache = invalidateProductListCache;
exports.updateProductReviewStats = updateProductReviewStats;
