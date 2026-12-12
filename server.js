
// ...existing code...
console.log("RUNNING BACKEND FROM:", __filename);

require('dotenv').config();

// const nodemailer = require('nodemailer'); // Removed: no longer used
const express = require('express');
const compression = require('compression');
const cors = require('cors');
const sgMail = require('@sendgrid/mail');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { getRazorpayClient, isRazorpayConfigured } = require('./lib/razorpay');
const { getOptimizedLocalImage, sanitizeRelativeUploadPath } = require('./lib/localImageOptimizer');
const { connectDB, getDbPool, getMissingDbEnvVars } = require('./config/db');
const { ensureProductStore, reserveProductStockInFile, invalidateProductListCache, readProductSummariesFromStore, findProductByKey } = require('./controllers/productController');
const { createSeo } = require('./lib/seo');
const productRoutes = require('./routes/productRoutes');
const paymentRoutes = require('./routes/paymentRoutes');
const reviewRoutes = require('./routes/reviewRoutes');
const nodemailer = require('nodemailer');
// const emailOtpRoutesModule = require('./routes/emailOtpRoutes'); // Removed: no longer used
// const emailOtpRoutes = emailOtpRoutesModule.router;
// const requireEmailOtpSession = emailOtpRoutesModule.requireEmailOtpSession;
const app = express();
const JSON_BODY_LIMIT = String(process.env.JSON_BODY_LIMIT || '1mb').trim() || '1mb';
const ENABLE_VERBOSE_ORDER_LOGS = String(process.env.ENABLE_VERBOSE_ORDER_LOGS || '').trim().toLowerCase() === 'true';

app.disable('x-powered-by');
app.set('trust proxy', 1);

// --- CORS config and middleware (must be before any routes) ---
let ordersRevenueColumnPromise = null;
const isLocalDevOrigin = (origin) => {
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(String(origin || '').trim());
};

const normalizeOrigin = (value) => {
  const input = String(value || '').trim();
  if (!input) return '';
  try {
    return new URL(input).origin;
  } catch {
    return input.replace(/\/$/, '');
  }
};

const configuredOrigins = [
  ...String(process.env.CORS_ORIGIN || "")
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
  normalizeOrigin(process.env.PUBLIC_BACKEND_URL),
  normalizeOrigin(process.env.RENDER_EXTERNAL_URL),
  'https://leostrend.com',
  'https://www.leostrend.com',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:3001',
].filter(Boolean);

const allowedOrigins = [...new Set(configuredOrigins)];

const corsOptions = {
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
      return;
    }
    callback(new Error(`CORS blocked for this origin: ${origin}`));
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
  optionsSuccessStatus: 204,
};

app.use(cors(corsOptions));
app.options(/.*/, cors(corsOptions));
app.use(compression({ threshold: 1024 }));

// JSON body parser must come BEFORE all routes
app.use(express.json({ limit: JSON_BODY_LIMIT }));

// app.use('/api/email-otp', emailOtpRoutes); // Removed: no longer used
const { ensureWishlistStore } = require('./controllers/wishlistController');
const wishlistRoutes = require('./routes/wishlistRoutes');
const adminAuth = require('./middleware/adminAuth');
// app.use('/api', otpRoutes); // Removed: phone OTP logic is no longer used


const distDir = path.join(__dirname, 'dist');
const distIndexFile = path.join(distDir, 'index.html');
const hasFrontendBuild = fs.existsSync(distIndexFile);
const frontendStaticOptions = {
  // "/" must reach the SEO handler below, not the raw index.html template.
  index: false,
  etag: true,
  lastModified: true,
  setHeaders: (res, filePath) => {
    const normalizedPath = String(filePath || '').replace(/\\/g, '/');

    if (normalizedPath.endsWith('/index.html')) {
      res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
      return;
    }

    if (/\/[A-Za-z0-9_-]+-[A-Za-z0-9_-]{8,}\.(?:js|css|png|jpe?g|gif|svg|webp|woff2?)$/i.test(normalizedPath)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      return;
    }

    res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
  },
};

// Per-page <head> tags, JSON-LD, HTML snapshot, 301/404 and a live sitemap (lib/seo.js).
const seo = hasFrontendBuild
  ? createSeo({ distDir, readProductSummaries: readProductSummariesFromStore, findProductByKey })
  : null;

if (seo && seo.enabled) {
  app.get('/sitemap.xml', seo.sitemapHandler);
}

// Serve static frontend files
if (hasFrontendBuild) {
  app.use(express.static(distDir, frontendStaticOptions));
}



const PRODUCTS_TABLE = 'products';
const ORDERS_TABLE = 'orders';

const ORDER_STATUS = {
  PENDING: 'pending',
  CONFIRMED: 'confirmed',
  SHIPPED: 'shipped',
  DELIVERED: 'delivered',
  CANCELLED: 'cancelled',
};

const ORDER_STATUS_LABELS = {
  [ORDER_STATUS.PENDING]: 'Pending',
  [ORDER_STATUS.CONFIRMED]: 'Confirmed',
  [ORDER_STATUS.SHIPPED]: 'Shipped',
  [ORDER_STATUS.DELIVERED]: 'Delivered',
  [ORDER_STATUS.CANCELLED]: 'Cancelled',
};

const ORDER_STATUS_FLOW = [
  ORDER_STATUS.PENDING,
  ORDER_STATUS.CONFIRMED,
  ORDER_STATUS.SHIPPED,
  ORDER_STATUS.DELIVERED,
];

const isValidStatusTransition = (current, next) => {
  if (current === next) return true;
  if (next === ORDER_STATUS.CANCELLED) return current !== ORDER_STATUS.DELIVERED;
  if (current === ORDER_STATUS.CANCELLED || current === ORDER_STATUS.DELIVERED) return false;

  const currentIndex = ORDER_STATUS_FLOW.indexOf(current);
  const nextIndex = ORDER_STATUS_FLOW.indexOf(next);

  if (currentIndex === -1 || nextIndex === -1) return false;
  return nextIndex >= currentIndex;
};

const normalizePhone = (value) => {
  const digitsOnly = String(value || '').replace(/\D/g, '');
  if (!digitsOnly) return '';
  return digitsOnly.length > 10 ? digitsOnly.slice(-10) : digitsOnly;
};

const getAdminConfigStatus = () => {
  // The admin password must come from the environment (Render). There is no
  // built-in default password: without ADMIN_PASSWORD_HASH or ADMIN_PASSWORD the
  // admin login is switched off.
  const hasCredentials = Boolean(process.env.ADMIN_USERNAME || 'siddartha')
    && Boolean(process.env.ADMIN_PASSWORD || process.env.ADMIN_PASSWORD_HASH);
  const hasTokenConfig = Boolean(process.env.ADMIN_JWT_SECRET || process.env.ADMIN_TOKEN);

  return {
    hasCredentials,
    hasTokenConfig,
    configured: hasCredentials && hasTokenConfig,
  };
};

const MAIL_FROM_EMAIL = process.env.MAIL_FROM_EMAIL || process.env.SENDGRID_FROM_EMAIL || 'lt@leostrend.com';
const MAIL_FROM_NAME = process.env.MAIL_FROM_NAME || 'LeosTrend';
const MAIL_REPLY_TO = process.env.MAIL_REPLY_TO || process.env.ADMIN_NOTIFICATION_EMAIL || process.env.SENDGRID_FROM_EMAIL || MAIL_FROM_EMAIL;
const ADMIN_NOTIFICATION_EMAIL = process.env.ADMIN_NOTIFICATION_EMAIL || 'n.sukumar056@gmail.com';
const PUBLIC_BACKEND_URL = String(process.env.PUBLIC_BACKEND_URL || '').trim().replace(/\/$/, '');
const parseEmailRecipients = (...values) => {
  const seen = new Set();

  return values
    .flatMap((value) => String(value || '').split(/[;,\s]+/))
    .map((item) => item.trim())
    .filter((item) => /.+@.+\..+/.test(item))
    .filter((item) => {
      const key = item.toLowerCase();
      if (seen.has(key)) {
        return false;
      }

      seen.add(key);
      return true;
    });
};
const ADMIN_RECIPIENTS = parseEmailRecipients(
  ADMIN_NOTIFICATION_EMAIL,
  MAIL_REPLY_TO,
  MAIL_FROM_EMAIL,
  process.env.SENDGRID_FROM_EMAIL
);
// Email sending logic removed (nodemailer, smtpTransporter, etc.)



const uploadsDir = path.join(__dirname, 'uploads');
const ordersDataDir = path.join(__dirname, 'data');
const ordersDataFile = path.join(ordersDataDir, 'orders.fallback.json');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

const ensureOrdersFile = () => {
  if (!fs.existsSync(ordersDataDir)) {
    fs.mkdirSync(ordersDataDir, { recursive: true });
  }

  if (!fs.existsSync(ordersDataFile)) {
    fs.writeFileSync(ordersDataFile, '[]', 'utf8');
  }
};

const loadOrdersFromFile = () => {
  ensureOrdersFile();

  try {
    const raw = fs.readFileSync(ordersDataFile, 'utf8');
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    console.warn('Failed to read orders fallback store:', error.message);
    return [];
  }
};

const saveOrdersToFile = (orders) => {
  ensureOrdersFile();
  fs.writeFileSync(ordersDataFile, JSON.stringify(orders, null, 2), 'utf8');
};

const sortOrdersDesc = (orders) => {
  return [...(Array.isArray(orders) ? orders : [])].sort((left, right) => {
    const leftTime = new Date(left?.updatedAt || left?.createdAt || left?.date || 0).getTime();
    const rightTime = new Date(right?.updatedAt || right?.createdAt || right?.date || 0).getTime();
    return rightTime - leftTime;
  });
};

// ── BOGO OFFER STORE ─────────────────────────────────────────────────
const BOGO_TABLE = 'bogo_offer';
const bogoDataFile = path.join(ordersDataDir, 'bogo_offer.fallback.json');

const defaultBogoOffer = () => ({
  is_active: 0,
  title: 'Buy 1 Get 1 Free',
  subtitle: 'Limited time offer — grab your favourites now!',
  end_time: null,
  updated_at: new Date().toISOString(),
});

const loadBogoFromFile = () => {
  if (!fs.existsSync(bogoDataFile)) return defaultBogoOffer();
  try {
    const raw = fs.readFileSync(bogoDataFile, 'utf8');
    return { ...defaultBogoOffer(), ...JSON.parse(raw || '{}') };
  } catch {
    return defaultBogoOffer();
  }
};

const saveBogoToFile = (data) => {
  if (!fs.existsSync(ordersDataDir)) fs.mkdirSync(ordersDataDir, { recursive: true });
  fs.writeFileSync(bogoDataFile, JSON.stringify(data, null, 2), 'utf8');
};

const ensureBogoStore = async () => {
  if (!hasDatabaseConnection()) return;
  const pool = getDbPool();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ${BOGO_TABLE} (
      id TINYINT NOT NULL DEFAULT 1,
      is_active TINYINT(1) NOT NULL DEFAULT 0,
      title VARCHAR(255) NOT NULL DEFAULT 'Buy 1 Get 1 Free',
      subtitle VARCHAR(500) NULL,
      end_time DATETIME NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await pool.query(`INSERT IGNORE INTO ${BOGO_TABLE} (id) VALUES (1)`);
};

const getBogoOffer = async () => {
  if (!hasDatabaseConnection()) return loadBogoFromFile();
  const pool = getDbPool();
  const [rows] = await pool.query(`SELECT * FROM ${BOGO_TABLE} WHERE id = 1`);
  if (!rows[0]) return defaultBogoOffer();
  const row = rows[0];
  return {
    is_active: Number(row.is_active),
    title: row.title,
    subtitle: row.subtitle || null,
    end_time: row.end_time ? new Date(row.end_time).toISOString() : null,
    updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
};

const updateBogoOffer = async ({ is_active, title, subtitle, end_time }) => {
  const safeTitle = String(title || 'Buy 1 Get 1 Free').trim();
  const safeSubtitle = String(subtitle || '').trim() || null;
  const safeEndTime = end_time ? new Date(end_time) : null;
  const safeActive = is_active ? 1 : 0;

  if (!hasDatabaseConnection()) {
    const updated = {
      is_active: safeActive,
      title: safeTitle,
      subtitle: safeSubtitle,
      end_time: safeEndTime ? safeEndTime.toISOString() : null,
      updated_at: new Date().toISOString(),
    };
    saveBogoToFile(updated);
    return updated;
  }
  const pool = getDbPool();
  await pool.query(
    `UPDATE ${BOGO_TABLE} SET is_active = ?, title = ?, subtitle = ?, end_time = ? WHERE id = 1`,
    [safeActive, safeTitle, safeSubtitle, safeEndTime]
  );
  return getBogoOffer();
};

const uploadStaticOptions = {
  etag: true,
  lastModified: true,
  maxAge: '7d',
  setHeaders: (res, filePath) => {
    const normalizedPath = String(filePath || '').replace(/\\/g, '/');
    if (normalizedPath.includes('/_optimized/')) {
      res.setHeader('Cache-Control', 'public, max-age=2592000, stale-while-revalidate=86400');
      return;
    }

    res.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
  },
};

app.get('/api/image', async (req, res) => {
  try {
    const requestedSrc = String(req.query.src || '').trim();
    const relativeUploadPath = sanitizeRelativeUploadPath(requestedSrc);

    if (!relativeUploadPath) {
      return res.status(400).json({ message: 'A valid local upload image source is required' });
    }

    const optimizedImage = await getOptimizedLocalImage(uploadsDir, relativeUploadPath, {
      width: req.query.w,
      height: req.query.h,
      quality: req.query.q,
    });

    if (!optimizedImage?.filePath) {
      return res.status(404).json({ message: 'Image not found' });
    }

    res.setHeader('Cache-Control', 'public, max-age=2592000, stale-while-revalidate=86400');
    res.type(optimizedImage.mimeType || 'image/webp');
    return res.sendFile(optimizedImage.filePath);
  } catch (error) {
    console.error('IMAGE OPTIMIZER ERROR:', error);
    return res.status(500).json({ message: 'Failed to optimize image' });
  }
});

app.use('/uploads', express.static(uploadsDir, uploadStaticOptions));
app.use('/api/products', productRoutes);
app.use('/api/wishlist', wishlistRoutes);
app.use('/api/payment', paymentRoutes);
app.use('/api', reviewRoutes);
// app.use('/api/email-otp', emailOtpRoutes); // Removed: no longer used


const INLINE_IMAGE_MIME_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};


app.get('/api/test', (req, res) => {
  res.json({ success: true, message: 'Backend is running and reachable!' });
});

// Brute-force protection: at most 8 failed admin logins per IP per 15 minutes.
const ADMIN_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const ADMIN_LOGIN_MAX_FAILS = 8;
const adminLoginFails = new Map(); // ip -> { count, resetAt }

const adminLoginBlocked = (ip) => {
  const entry = adminLoginFails.get(ip);
  if (!entry) return false;
  if (Date.now() > entry.resetAt) {
    adminLoginFails.delete(ip);
    return false;
  }
  return entry.count >= ADMIN_LOGIN_MAX_FAILS;
};

const recordAdminLoginFail = (ip) => {
  const now = Date.now();
  const entry = adminLoginFails.get(ip);
  if (!entry || now > entry.resetAt) {
    adminLoginFails.set(ip, { count: 1, resetAt: now + ADMIN_LOGIN_WINDOW_MS });
  } else {
    entry.count += 1;
  }
  if (adminLoginFails.size > 5000) adminLoginFails.clear();
};

// POST: Admin login (real logic)
app.post('/api/admin/login', (req, res) => {
  const { username, password, rememberMe = false } = req.body || {};
  const clientIp = req.ip || 'unknown';

  if (adminLoginBlocked(clientIp)) {
    return res.status(429).json({ message: 'Too many failed attempts. Try again in 15 minutes.' });
  }

  const expectedUser = process.env.ADMIN_USERNAME || 'siddartha';
  const expectedPass = process.env.ADMIN_PASSWORD || '';
  const expectedPassHash = process.env.ADMIN_PASSWORD_HASH;
  const jwtSecret = process.env.ADMIN_JWT_SECRET;
  const fallbackToken = process.env.ADMIN_TOKEN;
  const adminConfigStatus = getAdminConfigStatus();

  if (!adminConfigStatus.hasCredentials || !expectedUser || (!expectedPass && !expectedPassHash)) {
    return res.status(500).json({ message: 'Admin credentials are not configured' });
  }

  if (!adminConfigStatus.hasTokenConfig || (!jwtSecret && !fallbackToken)) {
    return res.status(500).json({ message: 'Admin token configuration is missing' });
  }

  if (!username || !password) {
    return res.status(400).json({ message: 'Username and password are required' });
  }

  if (username !== expectedUser) {
    recordAdminLoginFail(clientIp);
    return res.status(401).json({ message: 'Invalid admin credentials' });
  }

  let passwordOk = false;

  if (expectedPassHash) {
    passwordOk = bcrypt.compareSync(password, expectedPassHash);
  } else {
    passwordOk = password === expectedPass;
  }

  if (!passwordOk) {
    recordAdminLoginFail(clientIp);
    return res.status(401).json({ message: 'Invalid admin credentials' });
  }

  adminLoginFails.delete(clientIp);

  const expiresIn = rememberMe ? '30d' : '12h';
  const expiresAt = Date.now() + (rememberMe ? 30 * 24 * 60 * 60 * 1000 : 12 * 60 * 60 * 1000);

  let token;

  if (jwtSecret) {
    token = jwt.sign(
      {
        role: 'admin',
        sub: expectedUser,
        jti: crypto.randomUUID(),
      },
      jwtSecret,
      { expiresIn }
    );
  } else {
    token = fallbackToken;
  }


    return res.json({ token, expiresAt });
  });

const getOrdersPoolOrThrow = () => {
  const pool = getDbPool();

  if (!pool) {
    throw new Error('MySQL pool is not initialized');
  }

  return pool;
};

const parseOrderJson = (value, fallback) => {
  if (!value) return fallback;
  if (typeof value === 'object') return value;

  try {
    return JSON.parse(String(value));
  } catch {
    return fallback;
  }
};

const toIsoValue = (value) => {
  if (!value) return '';

  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
};

const toSqlDateValue = (value, { allowNull = false } = {}) => {
  if (!value) return allowNull ? null : new Date();

  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return allowNull ? null : new Date();
  }

  return date;
};

const createHttpError = (message, statusCode = 500) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

const normalizeSizeKey = (value) => String(value || '').trim().toUpperCase();

const parseSizeStockMap = (value) => {
  const parsed = parseOrderJson(value, {});
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {};
  }

  const map = {};
  for (const [rawSize, rawQty] of Object.entries(parsed)) {
    const size = normalizeSizeKey(rawSize);
    const quantity = Math.trunc(Number(rawQty));
    if (!size || !Number.isInteger(quantity) || quantity < 0) {
      continue;
    }
    map[size] = quantity;
  }

  return map;
};

const normalizeOrderItemsForStock = (items) => {
  if (!Array.isArray(items) || items.length === 0) {
    throw createHttpError('Order must include at least one item', 400);
  }

  const aggregatedItems = new Map();

  for (const item of items) {
    const productId = String(item?.id || item?._id || '').trim();
    const size = normalizeSizeKey(item?.size || 'M');
    const quantity = Math.trunc(Number(item?.quantity || 0));

    if (!productId) {
      throw createHttpError('Each order item must include a product id', 400);
    }

    if (!Number.isInteger(quantity) || quantity <= 0) {
      throw createHttpError(`Invalid quantity for product ${productId}`, 400);
    }

    const aggregateKey = `${productId}::${size}`;
    const existingItem = aggregatedItems.get(aggregateKey);
    aggregatedItems.set(aggregateKey, {
      productId,
      size,
      name: String(item?.name || existingItem?.name || 'Product').trim() || 'Product',
      quantity: (existingItem?.quantity || 0) + quantity,
    });
  }

  return Array.from(aggregatedItems.values());
};

const reserveProductStock = async (connection, items) => {
  const normalizedItems = normalizeOrderItemsForStock(items);
  const productIds = [...new Set(normalizedItems.map((item) => item.productId))];
  const placeholders = productIds.map(() => '?').join(', ');

  const [rows] = await connection.query(
    `SELECT id, name, stock, size_stock FROM ${PRODUCTS_TABLE} WHERE id IN (${placeholders}) FOR UPDATE`,
    productIds
  );

  const productMap = new Map(rows.map((row) => [String(row.id), row]));

  for (const item of normalizedItems) {
    const productRow = productMap.get(item.productId);

    if (!productRow) {
      throw createHttpError(`${item.name} is no longer available`, 404);
    }

    const sizeStock = parseSizeStockMap(productRow.size_stock);
    const hasSizeStock = Object.keys(sizeStock).length > 0;
    const availableStock = hasSizeStock
      ? Number(sizeStock[item.size] || 0)
      : Number(productRow.stock || 0);

    if (availableStock <= 0) {
      throw createHttpError(`${productRow.name || item.name} is out of stock`, 409);
    }

    if (availableStock < item.quantity) {
      throw createHttpError(`Only ${availableStock} left for ${productRow.name || item.name} (${item.size})`, 409);
    }

    if (hasSizeStock) {
      sizeStock[item.size] = availableStock - item.quantity;
      const remainingStock = Object.values(sizeStock).reduce((sum, qty) => sum + Number(qty || 0), 0);

      const [updateResult] = await connection.query(
        `UPDATE ${PRODUCTS_TABLE} SET stock = ?, size_stock = ? WHERE id = ?`,
        [remainingStock, JSON.stringify(sizeStock), item.productId]
      );

      if (!updateResult?.affectedRows) {
        throw createHttpError(`${productRow.name || item.name} does not have enough stock`, 409);
      }

      productRow.stock = remainingStock;
      productRow.size_stock = sizeStock;
      continue;
    }

    const [updateResult] = await connection.query(
      `UPDATE ${PRODUCTS_TABLE} SET stock = stock - ? WHERE id = ? AND stock >= ?`,
      [item.quantity, item.productId, item.quantity]
    );

    if (!updateResult?.affectedRows) {
      throw createHttpError(`${productRow.name || item.name} does not have enough stock`, 409);
    }
  }
};

const mapRowToOrder = (row) => ({
  id: Number(row.id),
  orderNumber: row.order_number,
  date: toIsoValue(row.order_date),
  customer: row.customer,
  phone: row.phone,
  phoneNormalized: row.phone_normalized,
  email: String(row.email || '').trim().toLowerCase(),
  items: Array.isArray(parseOrderJson(row.items, [])) ? parseOrderJson(row.items, []) : [],
  total: Number(row.total || 0),
  shippingAddress: row.shipping_address || '',
  payment: parseOrderJson(row.payment, {}),
  status: row.status,
  statusTimeline: Array.isArray(parseOrderJson(row.status_timeline, [])) ? parseOrderJson(row.status_timeline, []) : [],
  lastUpdatedAt: toIsoValue(row.last_updated_at),
  createdAt: toIsoValue(row.created_at),
  updatedAt: toIsoValue(row.updated_at),
});

const getOrderPaymentReference = (order = {}) => {
  const payment = order.payment || {};

  return {
    razorpayOrderId: String(order.razorpayOrderId || payment.razorpayOrderId || '').trim(),
    razorpayPaymentId: String(order.razorpayPaymentId || payment.razorpayPaymentId || '').trim(),
  };
};

const insertOrderRecord = async (connection, order) => {
  const paymentReference = getOrderPaymentReference(order);

  await connection.query(
    `
      INSERT INTO ${ORDERS_TABLE} (
        id,
        order_number,
        order_date,
        customer,
        phone,
        phone_normalized,
        email,
        items,
        total,
        shipping_address,
        razorpay_order_id,
        razorpay_payment_id,
        payment,
        status,
        status_timeline,
        last_updated_at,
        created_at,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    [
      order.id,
      order.orderNumber,
      order.date,
      order.customer || '',
      order.phone || '',
      normalizePhone(order.phoneNormalized || order.phone),
      String(order.email || '').trim().toLowerCase(),
      JSON.stringify(Array.isArray(order.items) ? order.items : []),
      Number(order.total || 0),
      order.shippingAddress || '',
      paymentReference.razorpayOrderId || null,
      paymentReference.razorpayPaymentId || null,
      JSON.stringify(order.payment || {}),
      order.status || ORDER_STATUS.PENDING,
      JSON.stringify(Array.isArray(order.statusTimeline) ? order.statusTimeline : []),
      toSqlDateValue(order.lastUpdatedAt, { allowNull: true }),
      toSqlDateValue(order.createdAt || order.date),
      toSqlDateValue(order.updatedAt || order.lastUpdatedAt || order.date),
    ]
  );
};

const ensureOrdersReferenceIndexes = async (pool) => {
  const [columns] = await pool.query(`SHOW COLUMNS FROM ${ORDERS_TABLE}`);
  const columnNames = new Set((Array.isArray(columns) ? columns : []).map((column) => String(column.Field || '').toLowerCase()));

  if (!columnNames.has('razorpay_order_id')) {
    await pool.query(`ALTER TABLE ${ORDERS_TABLE} ADD COLUMN razorpay_order_id VARCHAR(64) NULL AFTER shipping_address`);
  }

  if (!columnNames.has('razorpay_payment_id')) {
    await pool.query(`ALTER TABLE ${ORDERS_TABLE} ADD COLUMN razorpay_payment_id VARCHAR(64) NULL AFTER razorpay_order_id`);
  }

  await pool.query(
    `
      UPDATE ${ORDERS_TABLE}
      SET
        razorpay_order_id = NULLIF(COALESCE(NULLIF(razorpay_order_id, ''), JSON_UNQUOTE(JSON_EXTRACT(payment, '$.razorpayOrderId'))), ''),
        razorpay_payment_id = NULLIF(COALESCE(NULLIF(razorpay_payment_id, ''), JSON_UNQUOTE(JSON_EXTRACT(payment, '$.razorpayPaymentId'))), '')
      WHERE
        razorpay_order_id IS NULL OR razorpay_order_id = '' OR
        razorpay_payment_id IS NULL OR razorpay_payment_id = ''
    `
  );

  const [indexes] = await pool.query(`SHOW INDEX FROM ${ORDERS_TABLE}`);
  const indexNames = new Set((Array.isArray(indexes) ? indexes : []).map((index) => String(index.Key_name || '').toLowerCase()));

  if (!indexNames.has('uniq_orders_razorpay_payment_id')) {
    await pool.query(`CREATE UNIQUE INDEX uniq_orders_razorpay_payment_id ON ${ORDERS_TABLE} (razorpay_payment_id)`);
  }

  if (!indexNames.has('idx_orders_razorpay_order_id')) {
    await pool.query(`CREATE INDEX idx_orders_razorpay_order_id ON ${ORDERS_TABLE} (razorpay_order_id)`);
  }
};

const ensureOrdersStore = async () => {
  if (ordersStoreReadyPromise) {
    return ordersStoreReadyPromise;
  }

  ordersStoreReadyPromise = (async () => {
    if (!hasDatabaseConnection()) {
      ensureOrdersFile();
      return;
    }

    const pool = getOrdersPoolOrThrow();

    await pool.query(`
      CREATE TABLE IF NOT EXISTS ${ORDERS_TABLE} (
        id BIGINT NOT NULL PRIMARY KEY,
        order_number VARCHAR(32) NOT NULL,
        order_date DATETIME(3) NOT NULL,
        customer VARCHAR(255) NOT NULL,
        phone VARCHAR(32) NOT NULL,
        phone_normalized VARCHAR(16) NOT NULL,
        email VARCHAR(255) NULL,
        items JSON NOT NULL,
        total DECIMAL(10, 2) NOT NULL DEFAULT 0,
        shipping_address TEXT NULL,
        razorpay_order_id VARCHAR(64) NULL,
        razorpay_payment_id VARCHAR(64) NULL,
        payment JSON NOT NULL,
        status VARCHAR(32) NOT NULL,
        status_timeline JSON NOT NULL,
        last_updated_at DATETIME(3) NULL,
        created_at DATETIME(3) NOT NULL,
        updated_at DATETIME(3) NOT NULL,
        INDEX idx_orders_phone_normalized (phone_normalized),
        INDEX idx_orders_email (email),
        INDEX idx_orders_status (status),
        INDEX idx_orders_created_at (created_at),
        INDEX idx_orders_razorpay_order_id (razorpay_order_id),
        UNIQUE KEY uniq_orders_razorpay_payment_id (razorpay_payment_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await ensureOrdersReferenceIndexes(pool);

    const [countRows] = await pool.query(`SELECT COUNT(*) AS total FROM ${ORDERS_TABLE}`);
    const totalOrders = Number(countRows[0]?.total || 0);

    if (totalOrders > 0) {
      return;
    }
  })();

  try {
    await ordersStoreReadyPromise;
  } catch (error) {
    ordersStoreReadyPromise = null;
    throw error;
  }
};

const fetchOrderById = async (orderId) => {
  await ensureOrdersStore();

  if (!hasDatabaseConnection()) {
    const orders = loadOrdersFromFile();
    return orders.find((order) => Number(order.id) === Number(orderId)) || null;
  }

  const pool = getOrdersPoolOrThrow();
  const [rows] = await pool.query(`SELECT * FROM ${ORDERS_TABLE} WHERE id = ? LIMIT 1`, [Number(orderId)]);
  return rows[0] ? mapRowToOrder(rows[0]) : null;
};

const fetchOrdersForAdmin = async () => {
  await ensureOrdersStore();

  if (!hasDatabaseConnection()) {
    return sortOrdersDesc(loadOrdersFromFile());
  }

  const pool = getOrdersPoolOrThrow();
  const [rows] = await pool.query(`SELECT * FROM ${ORDERS_TABLE} ORDER BY id DESC`);
  return rows.map(mapRowToOrder);
};

const fetchOrdersForCustomer = async ({ phone, email }) => {
  await ensureOrdersStore();
  const normalizedPhone = normalizePhone(phone);
  const normalizedEmail = String(email || '').trim().toLowerCase();

  if (!normalizedPhone && !normalizedEmail) {
    return [];
  }

  if (!hasDatabaseConnection()) {
    return sortOrdersDesc(loadOrdersFromFile()).filter((order) => {
      const orderPhone = normalizePhone(order.phoneNormalized || order.phone);
      const orderEmail = String(order.email || '').trim().toLowerCase();
      return (normalizedPhone && orderPhone === normalizedPhone) || (normalizedEmail && orderEmail === normalizedEmail);
    });
  }

  const pool = getOrdersPoolOrThrow();

  const whereClauses = [];
  const params = [];

  if (normalizedPhone) {
    whereClauses.push('phone_normalized = ?');
    params.push(normalizedPhone);
  }

  if (normalizedEmail) {
    whereClauses.push('LOWER(email) = ?');
    params.push(normalizedEmail);
  }

  const [rows] = await pool.query(
    `SELECT * FROM ${ORDERS_TABLE} WHERE ${whereClauses.join(' OR ')} ORDER BY id DESC`,
    params
  );

  return rows.map(mapRowToOrder);
};

const findExistingOrderByRazorpayPaymentId = async (razorpayPaymentId) => {
  await ensureOrdersStore();

  const normalizedPaymentId = String(razorpayPaymentId || '').trim();
  if (!normalizedPaymentId) {
    return null;
  }

  if (!hasDatabaseConnection()) {
    const orders = loadOrdersFromFile();
    return (
      orders.find((order) => {
        const paymentReference = getOrderPaymentReference(order);
        return paymentReference.razorpayPaymentId === normalizedPaymentId;
      }) || null
    );
  }

  const pool = getOrdersPoolOrThrow();
  const [rows] = await pool.query(
    `SELECT * FROM ${ORDERS_TABLE} WHERE razorpay_payment_id = ? LIMIT 1`,
    [normalizedPaymentId]
  );

  return rows[0] ? mapRowToOrder(rows[0]) : null;
};

const updateStoredOrder = async (order) => {
  await ensureOrdersStore();

  if (!hasDatabaseConnection()) {
    const orders = loadOrdersFromFile();
    const nextOrders = orders.map((existingOrder) =>
      Number(existingOrder.id) === Number(order.id) ? order : existingOrder
    );
    saveOrdersToFile(nextOrders);
    return fetchOrderById(order.id);
  }

  const pool = getOrdersPoolOrThrow();
  const paymentReference = getOrderPaymentReference(order);
  await pool.query(
    `
      UPDATE ${ORDERS_TABLE}
      SET
        order_number = ?,
        order_date = ?,
        customer = ?,
        phone = ?,
        phone_normalized = ?,
        email = ?,
        items = ?,
        total = ?,
        shipping_address = ?,
        razorpay_order_id = ?,
        razorpay_payment_id = ?,
        payment = ?,
        status = ?,
        status_timeline = ?,
        last_updated_at = ?,
        updated_at = ?
      WHERE id = ?
    `,
    [
      order.orderNumber,
      toSqlDateValue(order.date),
      order.customer || '',
      order.phone || '',
      normalizePhone(order.phoneNormalized || order.phone),
      String(order.email || '').trim().toLowerCase(),
      JSON.stringify(Array.isArray(order.items) ? order.items : []),
      Number(order.total || 0),
      order.shippingAddress || '',
      paymentReference.razorpayOrderId || null,
      paymentReference.razorpayPaymentId || null,
      JSON.stringify(order.payment || {}),
      order.status || ORDER_STATUS.PENDING,
      JSON.stringify(Array.isArray(order.statusTimeline) ? order.statusTimeline : []),
      toSqlDateValue(order.lastUpdatedAt, { allowNull: true }),
      toSqlDateValue(order.updatedAt || order.lastUpdatedAt || order.date),
      Number(order.id),
    ]
  );

  return fetchOrderById(order.id);
};

const getOrdersRevenueColumn = async () => {
  if (ordersRevenueColumnPromise) {
    return ordersRevenueColumnPromise;
  }

  ordersRevenueColumnPromise = (async () => {
    const pool = getOrdersPoolOrThrow();

    const [totalPriceColumns] = await pool.query(`SHOW COLUMNS FROM ${ORDERS_TABLE} LIKE 'total_price'`);
    if (Array.isArray(totalPriceColumns) && totalPriceColumns.length > 0) {
      return 'total_price';
    }

    const [totalColumns] = await pool.query(`SHOW COLUMNS FROM ${ORDERS_TABLE} LIKE 'total'`);
    const revenueColumn = Array.isArray(totalColumns) && totalColumns.length > 0 ? 'total' : '';

    if (!revenueColumn) {
      throw new Error('Orders revenue column not found');
    }

    return revenueColumn;
  })();

  try {
    return await ordersRevenueColumnPromise;
  } catch (error) {
    ordersRevenueColumnPromise = null;
    throw error;
  }
};

const getAdminStatsRangeConfig = (rawRange) => {
  const normalizedRange = String(rawRange || 'all').trim().toLowerCase();

  switch (normalizedRange) {
    case 'today':
      return {
        range: 'today',
        whereClause: 'WHERE created_at >= CURDATE()',
      };
    case '7d':
      return {
        range: '7d',
        whereClause: 'WHERE created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 7 DAY)',
      };
    case '30d':
      return {
        range: '30d',
        whereClause: 'WHERE created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 DAY)',
      };
    case 'all':
    default:
      return {
        range: 'all',
        whereClause: '',
      };
  }
};

const getBogoOfferStatus = async () => {
  try {
    const offer = await getBogoOffer();
    const endTime = offer?.end_time ? new Date(offer.end_time).getTime() : 0;
    const isExpired = Boolean(endTime && endTime < Date.now());
    return Boolean(offer?.is_active) && !isExpired;
  } catch {
    return false;
  }
};

const calculateShippingFee = (items = []) => {
  const itemCount = (Array.isArray(items) ? items : []).reduce((total, item) => {
    return total + Math.max(1, Math.trunc(Number(item?.quantity) || 1));
  }, 0);

  if (itemCount <= 1) return 0;
  return 50;
};

const calculateOrderPricing = (items = [], isBogoActive = false) => {
  const normalizedItems = (Array.isArray(items) ? items : []).map((item, index) => ({
    index,
    name: String(item?.name || 'Product').trim() || 'Product',
    price: Number(item?.price || 0),
    quantity: Math.max(1, Math.trunc(Number(item?.quantity) || 1)),
    size: item?.size || 'M',
    color: item?.color || '',
    image: item?.image || '',
    id: item?.id,
    _id: item?._id,
  }));

  const summary = normalizedItems.reduce((accumulator, item) => {
    accumulator.originalSubtotal += item.price * item.quantity;
    return accumulator;
  }, { subtotal: 0, originalSubtotal: 0, savings: 0, items: [] });

  if (!isBogoActive) {
    summary.items = normalizedItems.map((item) => ({
      ...item,
      chargedQuantity: item.quantity,
      lineTotal: item.price * item.quantity,
      bogoFreeQuantity: 0,
    }));
    summary.subtotal = summary.originalSubtotal;
    return summary;
  }

  const units = [];
  normalizedItems.forEach((item) => {
    for (let unitIndex = 0; unitIndex < item.quantity; unitIndex += 1) {
      units.push({ index: item.index, price: item.price });
    }
  });

  units.sort((left, right) => right.price - left.price || left.index - right.index);

  const chargedCounts = new Array(normalizedItems.length).fill(0);
  const freeCounts = new Array(normalizedItems.length).fill(0);

  units.forEach((unit, unitIndex) => {
    if (unitIndex % 2 === 0) {
      chargedCounts[unit.index] += 1;
    } else {
      freeCounts[unit.index] += 1;
    }
  });

  summary.items = normalizedItems.map((item, index) => {
    const chargedQuantity = chargedCounts[index];
    const freeQuantity = freeCounts[index];
    const lineTotal = item.price * chargedQuantity;

    summary.subtotal += lineTotal;
    summary.savings += Math.max(0, item.price * item.quantity - lineTotal);

    return {
      ...item,
      chargedQuantity,
      lineTotal,
      bogoFreeQuantity: freeQuantity,
    };
  });

  return summary;
};

const formatOrderItemsText = (items = []) => {
  if (!Array.isArray(items) || items.length === 0) return 'No items';
  return items
    .map((item) => {
      const price = Number(item.price || 0);
      const quantity = Number(item.quantity || 0);
      const chargedQuantity = Number(item.chargedQuantity || quantity || 0);
      const imageUrl = getEmailSafeImageUrl(item.image);
      const imageText = imageUrl ? ` | Image: ${imageUrl}` : '';
      const freeQuantity = Math.max(0, quantity - chargedQuantity);
      const freeText = freeQuantity > 0 ? ` | Free Qty: ${freeQuantity}` : '';
      return `${item.name} | Size: ${item.size || 'M'} | Qty: ${quantity} | Charged Qty: ${chargedQuantity}${freeText} | Unit Price: Rs ${price.toFixed(2)} | Line Total: Rs ${(price * chargedQuantity).toFixed(2)}${imageText}`;
    })
    .join('\n');
};

const formatOrderItemsHtml = (items = []) => {
  if (!Array.isArray(items) || items.length === 0) return '<tr><td colspan="6">No items</td></tr>';
  return items
    .map((item) => {
      const price = Number(item.price || 0);
      const quantity = Number(item.quantity || 0);
      const chargedQuantity = Number(item.chargedQuantity || quantity || 0);
      return `
        <tr>
          <td style="padding: 8px; border: 1px solid #ddd;">${escapeHtml(item.name || 'Unnamed item')}</td>
          <td style="padding: 8px; border: 1px solid #ddd;">${escapeHtml(item.size || 'M')}</td>
          <td style="padding: 8px; border: 1px solid #ddd; text-align: center;">${quantity}</td>
          <td style="padding: 8px; border: 1px solid #ddd; text-align: center;">${chargedQuantity}</td>
          <td style="padding: 8px; border: 1px solid #ddd; text-align: right;">Rs ${price.toFixed(2)}</td>
          <td style="padding: 8px; border: 1px solid #ddd; text-align: right;">Rs ${(price * chargedQuantity).toFixed(2)}</td>
        </tr>
      `;
    })
    .join('');
};

const getUploadFilePathFromImage = (image) => {
  const imageValue = String(image || '').trim().replace(/\\/g, '/');
  if (!imageValue) return '';

  let uploadPath = '';
  if (imageValue.startsWith('/uploads/')) {
    uploadPath = imageValue.replace(/^\/uploads\//, '');
  } else if (imageValue.startsWith('uploads/')) {
    uploadPath = imageValue.replace(/^uploads\//, '');
  } else {
    return '';
  }

  const safePath = path.normalize(uploadPath).replace(/^\.\.(\/|\\|$)+/, '');
  const absolutePath = path.resolve(uploadsDir, safePath);

  if (!absolutePath.startsWith(path.resolve(uploadsDir))) {
    return '';
  }

  if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) {
    return '';
  }

  return absolutePath;
};

const getMimeTypeForImagePath = (filePath) => {
  const ext = path.extname(filePath || '').toLowerCase();
  return INLINE_IMAGE_MIME_TYPES[ext] || 'application/octet-stream';
};





const escapeHtml = (value) => String(value || '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const formatCurrency = (value, currency = 'INR') => {
  const amount = Number(value || 0);
  if (!Number.isFinite(amount)) return `0.00 ${currency}`;

  try {
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
};

const formatPaymentDetailsText = (payment = {}) => {
  if (!payment || !payment.razorpayPaymentId) {
    return 'Payment details unavailable';
  }

  return [
    `Gateway: ${payment.gateway || 'razorpay'}`,
    `Verified: ${payment.verified ? 'Yes' : 'No'}`,
    `Payment ID: ${payment.razorpayPaymentId || 'N/A'}`,
    `Razorpay Order ID: ${payment.razorpayOrderId || 'N/A'}`,
    `Status: ${payment.status || 'N/A'}`,
    `Method: ${payment.method || 'N/A'}`,
    `Amount: ${formatCurrency(payment.amount || 0, payment.currency || 'INR')}`,
    `Paid At: ${payment.paidAt || 'N/A'}`,
    `Payment Email: ${payment.email || 'N/A'}`,
    `Payment Contact: ${payment.contact || 'N/A'}`,
  ].join('\n');
};




const getPaidAtIsoString = (unixTimestamp) => {
  if (!unixTimestamp) return new Date().toISOString();
  return new Date(Number(unixTimestamp) * 1000).toISOString();
};

const buildPaymentDetails = async ({ paymentInput, fallbackAmount, fallbackCurrency, customerEmail, customerPhone }) => {
  const razorpay = getRazorpayClient();
  const razorpayOrderId = String(paymentInput?.razorpayOrderId || '').trim();
  const razorpayPaymentId = String(paymentInput?.razorpayPaymentId || '').trim();
  const razorpaySignature = String(paymentInput?.razorpaySignature || '').trim();

  if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
    throw new Error('Missing Razorpay payment details');
  }

  const verified = verifyRazorpaySignature({
    razorpayOrderId,
    razorpayPaymentId,
    razorpaySignature,
  });

  if (!verified) {
    throw new Error('Invalid Razorpay payment signature');
  }

  let razorpayPayment = null;

  try {
    razorpayPayment = await razorpay.payments.fetch(razorpayPaymentId);
  } catch (error) {
    console.warn('Failed to fetch Razorpay payment details:', error.message);
  }

  return {
    gateway: 'razorpay',
    verified,
    razorpayOrderId,
    razorpayPaymentId,
    razorpaySignature,
    amount: Number((razorpayPayment?.amount || 0) / 100) || Number(fallbackAmount || 0),
    currency: String(razorpayPayment?.currency || fallbackCurrency || 'INR').toUpperCase(),
    status: String(razorpayPayment?.status || 'captured').toLowerCase(),
    method: String(razorpayPayment?.method || '').trim(),
    captured: Boolean(razorpayPayment?.captured ?? true),
    email: String(razorpayPayment?.email || customerEmail || '').trim().toLowerCase(),
    contact: String(razorpayPayment?.contact || customerPhone || '').trim(),
    paidAt: getPaidAtIsoString(razorpayPayment?.created_at),
  };
};






// Order Placement (WhatsApp notification removed)
app.post('/api/orders', async (req, res) => {
  try {

    const { customer, items, shippingAddress, phone, email, payment } = req.body;
    const normalizedPhone = normalizePhone(phone);
    const isBogoActive = await getBogoOfferStatus();
    const pricing = calculateOrderPricing(items, isBogoActive);
    const shippingFee = calculateShippingFee(pricing.items);
    const subtotal = pricing.subtotal;
    const total = subtotal + shippingFee;

    if (ENABLE_VERBOSE_ORDER_LOGS) {
      console.log('[ORDER] Incoming order:', { customer, items, subtotal, shipping: shippingFee, total, shippingAddress, phone, email, payment, isBogoActive });
    }

    if (!customer || !items || !phone) {
      console.error('[ORDER] Missing required fields');
      return res.status(400).json({ error: 'Missing required fields' });
    }

    // Prevent duplicate orders for same payment in both DB and fallback mode.
    const existingOrder = await findExistingOrderByRazorpayPaymentId(payment?.razorpayPaymentId);
    if (existingOrder) {
      console.warn('[ORDER] Duplicate payment detected, returning existing order:', existingOrder.id);
      return res.status(200).json({
        success: true,
        orderId: existingOrder.id,
        orderNumber: existingOrder.orderNumber,
        order: existingOrder,
        message: 'Order already exists for this payment.'
      });
    }

    const paymentDetails = await buildPaymentDetails({
      paymentInput: payment,
      fallbackAmount: total,
      fallbackCurrency: 'INR',
      customerEmail: email,
      customerPhone: phone,
    });

    // Create order
    const orderNumber = `LT-${Date.now().toString().slice(-8)}`;
    const order = {
      id: Date.now(),
      orderNumber,
      date: new Date().toISOString(),
      customer,
      phone: String(phone || '').trim(),
      phoneNormalized: normalizedPhone,
      email: String(email || paymentDetails.email || '').trim().toLowerCase(),
      items: pricing.items,
      subtotal,
      shipping: shippingFee,
      total,
      shippingAddress,
      payment: paymentDetails,
      status: ORDER_STATUS.PENDING,
      statusTimeline: [
        {
          status: ORDER_STATUS.PENDING,
          updatedAt: new Date().toISOString(),
          note: `Order placed after successful ${paymentDetails.gateway} payment`,
        },
      ],
      lastUpdatedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    await ensureProductStore();
    await ensureOrdersStore();
    if (hasDatabaseConnection()) {
      const pool = getOrdersPoolOrThrow();
      const connection = await pool.getConnection();

      try {
        await connection.beginTransaction();
        await reserveProductStock(connection, items);
        await insertOrderRecord(connection, order);
        await connection.commit();
        invalidateProductListCache();

        if (ENABLE_VERBOSE_ORDER_LOGS) {
          console.log('[ORDER] Order saved successfully:', order.id);
        }
      } catch (error) {
        await connection.rollback();
        console.error('[ORDER] DB transaction failed:', error);
        throw error;
      } finally {
        connection.release();
      }
    } else {
      await reserveProductStockInFile(items);
      const orders = loadOrdersFromFile();
      orders.push(order);
      saveOrdersToFile(orders);

      if (ENABLE_VERBOSE_ORDER_LOGS) {
        console.log('[ORDER] Order saved in fallback file store:', order.id);
      }
    }


    const persistedOrder = await fetchOrderById(order.id);

    // Send advanced order confirmation email
    sendOrderConfirmationEmail(persistedOrder);

    res.status(201).json({ 
      success: true, 
      orderId: persistedOrder.id,
      orderNumber: persistedOrder.orderNumber,
      order: persistedOrder,
      message: 'Order placed successfully'
    });

  } catch (error) {
    console.error('[ORDER] Order processing error:', error);
    const statusCode = Number(error.statusCode)
      || (error.message === 'Invalid Razorpay payment signature' || error.message === 'Missing Razorpay payment details' ? 400 : 500);
    res.status(statusCode).json({ error: error.message || 'Failed to process order' });
  }
});


// GET: Admin fetch all orders
app.get('/api/orders', adminAuth, async (req, res) => {
  try {
    const orders = await fetchOrdersForAdmin();
    res.json({ success: true, orders });
  } catch (error) {
    res.status(500).json({ message: 'Failed to load orders' });
  }
});

app.get('/api/orders/:id', async (req, res) => {
  const order = await fetchOrderById(req.params.id);

  if (!order) {
    return res.status(404).json({ message: 'Order not found' });
  }

  return res.json(order);
});

app.patch('/api/orders/:id/status', adminAuth, async (req, res) => {
  try {
    const orderId = req.params.id;
    const status = String(req.body?.status || '').trim().toLowerCase();

    if (!ORDER_STATUS_LABELS[status]) {
      return res.status(400).json({ message: 'Invalid status value' });
    }

    const existing = await fetchOrderById(orderId);

    if (!existing) {
      return res.status(404).json({ message: 'Order not found' });
    }

    let updatedOrder;

    if (!isValidStatusTransition(existing.status, status)) {
      return res.status(400).json({
        message: `Invalid transition from ${ORDER_STATUS_LABELS[existing.status] || existing.status} to ${ORDER_STATUS_LABELS[status] || status}`,
      });
    }

    const timeline = Array.isArray(existing.statusTimeline) ? existing.statusTimeline : [];
    const alreadyTracked = timeline.some((entry) => entry.status === status);

    updatedOrder = {
      ...existing,
      status,
      statusTimeline: alreadyTracked
        ? timeline
        : [
            ...timeline,
            {
              status,
              updatedAt: new Date().toISOString(),
              note: `Order marked as ${ORDER_STATUS_LABELS[status] || status}`,
              updatedBy: req.admin?.sub || 'admin',
            },
          ],
      lastUpdatedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    updatedOrder = await updateStoredOrder(updatedOrder);



    return res.json({ success: true, order: updatedOrder });
  } catch (error) {
    return res.status(500).json({ message: 'Failed to update order status' });
  }
});

app.get('/api/admin/stats', adminAuth, async (req, res) => {
  try {
    await ensureOrdersStore();

    const pool = getOrdersPoolOrThrow();
    const revenueColumn = await getOrdersRevenueColumn();
    const { range, whereClause } = getAdminStatsRangeConfig(req.query.range);

    const [summaryRowsPromise, recentOrdersPromise, statusCountsPromise] = await Promise.all([
      pool.query(
        `
          SELECT
            COUNT(*) AS totalOrders,
            COALESCE(SUM(${revenueColumn}), 0) AS totalRevenue,
            COALESCE(AVG(${revenueColumn}), 0) AS averageOrderValue
          FROM ${ORDERS_TABLE}
          ${whereClause}
        `
      ),
      pool.query(
        `
          SELECT
            id,
            order_number AS orderNumber,
            customer,
            status,
            ${revenueColumn} AS totalPrice,
            created_at AS createdAt
          FROM ${ORDERS_TABLE}
          ${whereClause}
          ORDER BY created_at DESC
          LIMIT 5
        `
      ),
      pool.query(
        `
          SELECT
            status,
            COUNT(*) AS count
          FROM ${ORDERS_TABLE}
          ${whereClause}
          GROUP BY status
        `
      ),
    ]);

    const summaryRows = summaryRowsPromise[0];
    const recentOrdersRows = recentOrdersPromise[0];
    const statusRows = statusCountsPromise[0];

    const summary = summaryRows[0] || { totalOrders: 0, totalRevenue: 0, averageOrderValue: 0 };
    const statusCounts = statusRows.reduce((accumulator, row) => {
      accumulator[String(row.status || 'unknown')] = Number(row.count || 0);
      return accumulator;
    }, {});
    const totalOrders = Number(summary.totalOrders || 0);
    const statusPercentages = Object.entries(statusCounts).reduce((accumulator, [status, count]) => {
      accumulator[status] = totalOrders > 0 ? Number(((Number(count) / totalOrders) * 100).toFixed(1)) : 0;
      return accumulator;
    }, {});

    return res.json({
      ok: true,
      stats: {
        range,
        totalOrders,
        totalRevenue: Number(summary.totalRevenue || 0),
        averageOrderValue: Number(summary.averageOrderValue || 0),
        recentOrders: recentOrdersRows.map((row) => ({
          id: Number(row.id),
          orderNumber: String(row.orderNumber || ''),
          customer: String(row.customer || ''),
          status: String(row.status || '').toLowerCase(),
          totalPrice: Number(row.totalPrice || 0),
          createdAt: toIsoValue(row.createdAt),
        })),
        statusCounts,
        statusPercentages,
      },
    });
  } catch (error) {
    console.error('Failed to load admin stats:', error.message);
    return res.status(500).json({
      ok: false,
      message: 'Failed to load admin dashboard stats',
    });
  }
});

// ── BOGO OFFER ROUTES ────────────────────────────────────────────────

// Public: get current active offer
app.get('/api/bogo-offer', async (_req, res) => {
  try {
    const offer = await getBogoOffer();
    const isActive = Boolean(offer.is_active);
    const isExpired = offer.end_time ? new Date(offer.end_time) < new Date() : false;
    return res.json({
      is_active: isActive && !isExpired,
      title: offer.title,
      subtitle: offer.subtitle,
      end_time: offer.end_time,
    });
  } catch (err) {
    console.error('GET /api/bogo-offer error:', err.message);
    return res.status(500).json({ message: 'Failed to load offer' });
  }
});

// Admin: get full offer settings
app.get('/api/admin/bogo-offer', adminAuth, async (_req, res) => {
  try {
    const offer = await getBogoOffer();
    return res.json(offer);
  } catch (err) {
    console.error('GET /api/admin/bogo-offer error:', err.message);
    return res.status(500).json({ message: 'Failed to load offer' });
  }
});

// Admin: update offer settings
app.put('/api/admin/bogo-offer', adminAuth, async (req, res) => {
  try {
    const { is_active, title, subtitle, end_time } = req.body;
    if (!String(title || '').trim()) {
      return res.status(400).json({ message: 'Title is required' });
    }
    const updated = await updateBogoOffer({ is_active, title, subtitle, end_time });
    return res.json(updated);
  } catch (err) {
    console.error('PUT /api/admin/bogo-offer error:', err.message);
    return res.status(500).json({ message: 'Failed to update offer' });
  }
});




app.get('/api/health', async (_req, res) => {
  try {
    const pool = getDbPool();
    const razorpayConfigured = isRazorpayConfigured();
    const adminConfigured = getAdminConfigStatus().configured;

    if (!pool) {
      return res.json({
        ok: true,
        dbConnected: false,
        dbProvider: 'mysql',
        productPersistence: 'fallback-file',
        orderPersistence: 'fallback-file',
        adminConfigured,
        razorpayConfigured,
        emailConfigured,
        message: 'MySQL unavailable; running in fallback file-store mode',
      });
    }

    await pool.query('SELECT 1');

    return res.json({
      ok: true,
      dbConnected: true,
      dbProvider: 'mysql',
      dbName: process.env.DB_NAME,
      sslEnabled: true,
      productPersistence: 'mysql',
      orderPersistence: 'mysql',
      adminConfigured,
      razorpayConfigured,
      emailConfigured,
    });
  } catch (error) {
    return res.json({
      ok: true,
      dbConnected: false,
      dbProvider: 'mysql',
      productPersistence: 'fallback-file',
      orderPersistence: 'fallback-file',
      adminConfigured: getAdminConfigStatus().configured,
      razorpayConfigured: isRazorpayConfigured(),
      emailConfigured,
      message: `MySQL unavailable; running in fallback file-store mode (${error.message})`,
    });
  }
});

if (hasFrontendBuild) {
  if (seo && seo.enabled) {
    app.get(/^\/(?!api(?:\/|$)|uploads(?:\/|$)).*/, seo.handler);
  }
  app.get(/^\/(?!api(?:\/|$)|uploads(?:\/|$)).*/, (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
    res.sendFile(distIndexFile);
  });
}



// Utility: Check if MySQL DB is connected
function hasDatabaseConnection() {
  try {
    const pool = getDbPool && getDbPool();
    return !!pool;
  } catch {
    return false;
  }
}
// Utility: Check if MySQL DB is connected
function hasDatabaseConnection() {
  try {
    const pool = getDbPool && getDbPool();
    return !!pool;
  } catch {
    return false;
  }
}
// --- Razorpay signature verification ---
let ordersStoreReadyPromise = null;
function verifyRazorpaySignature({ razorpayOrderId, razorpayPaymentId, razorpaySignature }) {
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keySecret) return false;
  const body = `${razorpayOrderId}|${razorpayPaymentId}`;
  const expectedSignature = crypto.createHmac('sha256', keySecret).update(body).digest('hex');
  return expectedSignature === razorpaySignature;
}
// --- SendGrid setup ---




// // ---------------------------------------------------------------------------
// Order emails (Brevo SMTP)
//   BREVO_SMTP_KEY   SMTP key from Brevo > SMTP & API > SMTP (required)
//   BREVO_SMTP_USER  SMTP login shown on that page (default below)
//   ORDER_NOTIFICATION_EMAILS  where "new order" emails go (comma-separated;
//                              default: the two shop Gmail addresses below)
//   ADMIN_NOTIFICATION_EMAIL   only used as the reply-to on customer emails
// Every paid order sends two emails: a confirmation to the customer and a
// "new order" email to the shop with the delivery address for shipping.
// ---------------------------------------------------------------------------
const BREVO_SMTP_USER = process.env.BREVO_SMTP_USER || 'a9ea58001@smtp-brevo.com';
const BREVO_SMTP_KEY = String(process.env.BREVO_SMTP_KEY || '').trim();
const emailConfigured = Boolean(BREVO_SMTP_KEY);

const transporter = nodemailer.createTransport({
  host: 'smtp-relay.brevo.com',
  port: 587,
  secure: false, // true for 465, false for 587
  auth: {
    user: BREVO_SMTP_USER,
    pass: BREVO_SMTP_KEY,
  },
});

// Check the SMTP login once at startup so a bad key shows up in the logs
// straight away, not only when an order is placed.
if (emailConfigured) {
  transporter.verify()
    .then(() => console.log('[EMAIL] Brevo SMTP login OK. Order emails will be sent.'))
    .catch((err) => console.error(`[EMAIL] Brevo SMTP login FAILED (${err.responseCode || err.code}): order emails will NOT be sent. Create a new SMTP key in Brevo and set BREVO_SMTP_KEY.`));
} else {
  console.warn('[EMAIL] BREVO_SMTP_KEY is not set: order emails are disabled.');
}

const escapeEmailHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

const formatRupees = (value) => `₹${Number(value || 0).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

const orderItemsTableHtml = (order) => {
  const rows = (order.items || []).map((item) => {
    const quantity = Number(item.quantity) || 1;
    const charged = item.chargedQuantity ?? quantity;
    const lineTotal = item.lineTotal ?? (Number(item.price) || 0) * charged;
    return `
      <tr>
        <td style="padding:6px;border-bottom:1px solid #eee">${escapeEmailHtml(item.name)}${item.color ? ` <span style="color:#666">(${escapeEmailHtml(item.color)})</span>` : ''}</td>
        <td style="padding:6px;border-bottom:1px solid #eee">${escapeEmailHtml(item.size || '')}</td>
        <td style="padding:6px;border-bottom:1px solid #eee;text-align:center">${quantity}</td>
        <td style="padding:6px;border-bottom:1px solid #eee;text-align:center">${charged}</td>
        <td style="padding:6px;border-bottom:1px solid #eee;text-align:right">${formatRupees(item.price)}</td>
        <td style="padding:6px;border-bottom:1px solid #eee;text-align:right">${formatRupees(lineTotal)}</td>
      </tr>`;
  }).join('');
  return `
    <table style="width:100%;border-collapse:collapse;font-size:14px">
      <thead>
        <tr style="background:#f5f5f5">
          <th align="left" style="padding:6px">Product</th><th align="left" style="padding:6px">Size</th>
          <th style="padding:6px">Qty</th><th style="padding:6px">Charged</th>
          <th align="right" style="padding:6px">Unit price</th><th align="right" style="padding:6px">Total</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
};

const addressHtml = (order) => escapeEmailHtml(order.shippingAddress || '').replace(/\n/g, '<br>');

const sendCustomerOrderEmail = async (order) => {
  if (!order?.email) return 'skipped (no customer email)';
  const html = `
    <div style="font-family:sans-serif;max-width:600px;margin:auto;">
      <h2 style="color:#222;">Thank you for your order at LeosTrend!</h2>
      <p>Hi <b>${escapeEmailHtml(order.customer)}</b>,<br>Your order <b>${escapeEmailHtml(order.orderNumber)}</b> has been received and is being processed.</p>
      <h3>Order Summary</h3>
      ${orderItemsTableHtml(order)}
      <p style="margin-top:16px;"><b>Total:</b> ${formatRupees(order.total)}</p>
      <h3>Delivery Address</h3>
      <p>${addressHtml(order)}</p>
      <p style="margin-top:24px;">We’ll notify you when your order ships.<br>Thank you for shopping with us!</p>
      <hr><small>LeosTrend | lt@leostrend.com | WhatsApp +91 63668 44738</small>
    </div>`;
  await transporter.sendMail({
    from: `"${MAIL_FROM_NAME}" <${MAIL_FROM_EMAIL}>`,
    replyTo: MAIL_REPLY_TO,
    to: order.email,
    subject: `Order Confirmation - ${order.orderNumber}`,
    html,
  });
  return `sent to ${order.email}`;
};

// New-order email to the shop: everything needed to pack and ship the order.
// Who receives the "New order" email (comma-separated). Setting
// ORDER_NOTIFICATION_EMAILS on Render overrides this list.
const ORDER_NOTIFICATION_RECIPIENTS = parseEmailRecipients(
  process.env.ORDER_NOTIFICATION_EMAILS || 'n.sukumar056@gmail.com, leostrendlt@gmail.com'
);

const sendAdminOrderEmail = async (order) => {
  if (ORDER_NOTIFICATION_RECIPIENTS.length === 0) return 'skipped (no ORDER_NOTIFICATION_EMAILS)';
  const { razorpayPaymentId } = getOrderPaymentReference(order);
  const placedAt = order.createdAt ? new Date(order.createdAt) : new Date();
  const phoneDigits = String(order.phone || '').replace(/\D/g, '');
  const html = `
    <div style="font-family:sans-serif;max-width:640px;margin:auto;color:#111">
      <h2 style="margin:0 0 4px">New paid order ${escapeEmailHtml(order.orderNumber)}</h2>
      <p style="margin:0 0 16px;color:#555">${escapeEmailHtml(placedAt.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }))} IST
        ${razorpayPaymentId ? ` · Razorpay payment <b>${escapeEmailHtml(razorpayPaymentId)}</b>` : ''}</p>

      <h3 style="margin:16px 0 6px">Ship to</h3>
      <div style="padding:12px 14px;border:2px solid #111;border-radius:8px;font-size:15px;line-height:1.5">
        <b>${escapeEmailHtml(order.customer)}</b><br>
        ${addressHtml(order)}<br>
        Phone: <a href="tel:${escapeEmailHtml(order.phone)}">${escapeEmailHtml(order.phone)}</a>
        ${phoneDigits ? ` · <a href="https://wa.me/${phoneDigits.length === 10 ? `91${phoneDigits}` : phoneDigits}">WhatsApp</a>` : ''}<br>
        ${order.email ? `Email: <a href="mailto:${escapeEmailHtml(order.email)}">${escapeEmailHtml(order.email)}</a>` : ''}
      </div>

      <h3 style="margin:20px 0 6px">Items</h3>
      ${orderItemsTableHtml(order)}
      <p style="margin-top:14px;font-size:16px"><b>Total paid: ${formatRupees(order.total)}</b></p>
      <p><a href="https://leostrend.com/admin/orders">Open orders in the admin panel</a></p>
      <hr><small>Reply to this email to write to the customer.</small>
    </div>`;
  await transporter.sendMail({
    from: `"${MAIL_FROM_NAME} Orders" <${MAIL_FROM_EMAIL}>`,
    replyTo: order.email || undefined,
    to: ORDER_NOTIFICATION_RECIPIENTS.join(', '),
    subject: `New order ${order.orderNumber} – ${order.customer || 'customer'} – ${formatRupees(order.total)}`,
    html,
  });
  return `sent to ${ORDER_NOTIFICATION_RECIPIENTS.join(', ')}`;
};

const sendOrderConfirmationEmail = async (order) => {
  if (!order) return;
  if (!emailConfigured) {
    console.warn(`[EMAIL] Order ${order.orderNumber}: emails not sent (BREVO_SMTP_KEY not set).`);
    return;
  }
  const [customer, admin] = await Promise.allSettled([sendCustomerOrderEmail(order), sendAdminOrderEmail(order)]);
  const describe = (result) => (result.status === 'fulfilled'
    ? result.value
    : `FAILED (${result.reason?.responseCode || result.reason?.code || ''} ${String(result.reason?.response || result.reason?.message || '').slice(0, 160)})`);
  console.log(`[EMAIL] Order ${order.orderNumber}: customer email ${describe(customer)}; shop email ${describe(admin)}`);
};

const PORT = process.env.PORT || 1000;
const startServer = async () => {
  try {
    let databaseReady = false;

    try {
      const missingDbEnvVars = getMissingDbEnvVars();

      if (missingDbEnvVars.length > 0) {
        console.warn(
          `Database environment variables are incomplete: ${missingDbEnvVars.join(', ')}. ` +
            'Starting in fallback file-store mode.'
        );
      } else {
        await connectDB();
        databaseReady = true;
      }
    } catch (error) {
      console.warn(`MySQL unavailable at startup (${error.message}). Starting in fallback file-store mode.`);
    }

    await ensureProductStore();
    await ensureOrdersStore();
    await ensureWishlistStore();
    await ensureBogoStore();
    if (databaseReady) {
      console.log(`Database mode: MySQL SSL connected (${process.env.DB_NAME})`);
      console.log('Persistence mode: Products, orders, and wishlist use MySQL');
    } else {
      console.log('Database mode: unavailable at startup');
      console.log('Persistence mode: using fallback file stores for products, orders, and wishlist');
    }
    console.log('Image mode: Cloudinary URL storage (no image binaries in database)');

    app.listen(PORT, () => {
      console.log(`🚀 LeosTrend T-Shirts backend running on port ${PORT}`);
    });
  } catch (error) {
    console.error('Failed to start server:', error.message);
    process.exit(1);
  }
};


startServer();

