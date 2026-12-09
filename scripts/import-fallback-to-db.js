// Imports the JSON fallback store (data/products.fallback.json, data/orders.fallback.json)
// into the MySQL-compatible database configured in .env (DB_HOST, DB_USER, ...).
//
// Usage (from the backend folder):
//   node scripts/import-fallback-to-db.js                    -> insert missing rows only
//   node scripts/import-fallback-to-db.js --update-existing  -> also overwrite products with the file's data
// Safe to re-run. Orders are never overwritten. Set ENV_FILE to use a different .env file.

require('dotenv').config({ path: process.env.ENV_FILE || require('path').join(__dirname, '..', '.env') });

const UPDATE_EXISTING = process.argv.includes('--update-existing');

const fs = require('fs');
const path = require('path');
const { connectDB, getDbPool } = require('../config/db');

const DATA_DIR = path.join(__dirname, '..', 'data');
const SCHEMA_FILE = path.join(__dirname, '..', 'database', 'schema.sql');

const readJsonArray = (file) => {
  const full = path.join(DATA_DIR, file);
  if (!fs.existsSync(full)) return [];
  const parsed = JSON.parse(fs.readFileSync(full, 'utf8') || '[]');
  return Array.isArray(parsed) ? parsed : [];
};

const toDate = (value, fallback = new Date()) => {
  if (!value) return fallback;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date;
};

// Same rules as normalizeImageUrlValue in controllers/productController.js
const normalizeImageUrl = (value) => {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (/^(https?:|data:|blob:)/i.test(raw)) return raw;
  const slashed = raw.replace(/\\/g, '/');
  const idx = slashed.toLowerCase().indexOf('/uploads/');
  if (idx >= 0) return slashed.slice(idx);
  if (slashed.startsWith('uploads/')) return `/${slashed}`;
  return raw;
};

const normalizePhone = (value) => {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
};

const runSchema = async (pool) => {
  const statements = fs.readFileSync(SCHEMA_FILE, 'utf8')
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
    // The pool is already connected to DB_NAME; skip database-level statements.
    .filter((s) => !/^(CREATE DATABASE|USE)\b/i.test(s));

  for (const statement of statements) {
    await pool.query(statement);
  }

  // Tables created by older versions of the app may lack newer columns.
  const columnUpgrades = [
    ['products', 'size_stock', 'JSON NULL AFTER sizes'],
    ['products', 'size_chart', 'JSON NULL AFTER size_stock'],
    ['products', 'review_count', 'INT NOT NULL DEFAULT 0 AFTER rating'],
    ['products', 'average_rating', 'DECIMAL(3, 2) NOT NULL DEFAULT 0 AFTER review_count'],
  ];
  for (const [table, column, definition] of columnUpgrades) {
    const [existing] = await pool.query(`SHOW COLUMNS FROM ${table} LIKE ?`, [column]);
    if (!existing.length) {
      await pool.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      console.log(`Added column ${table}.${column}`);
    }
  }
};

const importProducts = async (pool) => {
  const products = readJsonArray('products.fallback.json');
  let inserted = 0;
  let updated = 0;

  for (const p of products) {
    const id = String(p._id || p.id || '').trim();
    if (!id) continue;

    const mainImage = normalizeImageUrl(p.imageUrl || p.image);
    const gallery = [...new Set(
      [...(Array.isArray(p.galleryImages) ? p.galleryImages : []), ...(Array.isArray(p.images) ? p.images : [])]
        .map(normalizeImageUrl)
        .filter((img) => img && img !== mainImage)
    )];
    const trendingPosition = Number.isInteger(Number(p.trendingPosition)) && p.trendingPosition !== null && p.trendingPosition !== ''
      ? Math.min(4, Math.max(1, Number(p.trendingPosition)))
      : null;

    const columns = [
      'id', 'name', 'price', 'mrp', 'category', 'sizes', 'size_stock', 'size_chart', 'colors',
      'description', 'stock', 'brand', 'rating', 'review_count', 'average_rating', 'material', 'fit',
      'care_instructions', 'sku', 'is_trending', 'trending_position', 'image_url', 'gallery_images',
      'created_at', 'updated_at',
    ];
    const updateClause = columns
      .filter((c) => c !== 'id' && c !== 'created_at')
      .map((c) => `${c} = VALUES(${c})`)
      .join(', ');
    const sql = UPDATE_EXISTING
      ? `INSERT INTO products (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) ON DUPLICATE KEY UPDATE ${updateClause}`
      : `INSERT IGNORE INTO products (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`;

    const [result] = await pool.query(
      sql,
      [
        id,
        p.name || '',
        Number(p.price || 0),
        p.mrp === undefined || p.mrp === null || p.mrp === '' ? null : Number(p.mrp),
        p.category || '',
        JSON.stringify(Array.isArray(p.sizes) ? p.sizes : []),
        JSON.stringify(p.sizeStock && typeof p.sizeStock === 'object' ? p.sizeStock : {}),
        JSON.stringify(p.sizeChart && typeof p.sizeChart === 'object' ? p.sizeChart : {}),
        JSON.stringify(Array.isArray(p.colors) ? p.colors : []),
        p.description || '',
        Number(p.stock || 0),
        p.brand || '',
        p.rating || '',
        Math.max(0, Math.trunc(Number(p.reviewCount || 0) || 0)),
        Number(Number(p.averageRating || 0).toFixed(2)),
        p.material || '',
        p.fit || '',
        p.careInstructions || '',
        p.sku || '',
        p.isTrending ? 1 : 0,
        p.isTrending ? trendingPosition : null,
        mainImage,
        JSON.stringify(gallery),
        toDate(p.createdAt),
        toDate(p.updatedAt || p.createdAt),
      ]
    );
    // MySQL/TiDB affectedRows: 1 = inserted, 2 = existing row updated, 0 = unchanged/skipped.
    if (result.affectedRows === 1) inserted += 1;
    if (result.affectedRows === 2) updated += 1;
  }

  return { total: products.length, inserted, updated };
};

const importOrders = async (pool) => {
  const orders = readJsonArray('orders.fallback.json');
  let inserted = 0;

  for (const o of orders) {
    if (!o.id) continue;
    const payment = o.payment || {};
    const [result] = await pool.query(
      `INSERT IGNORE INTO orders (
        id, order_number, order_date, customer, phone, phone_normalized, email, items, total,
        shipping_address, razorpay_order_id, razorpay_payment_id, payment, status, status_timeline,
        last_updated_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        Number(o.id),
        o.orderNumber || `LT-${String(o.id).slice(-8)}`,
        toDate(o.date || o.createdAt),
        o.customer || '',
        o.phone || '',
        normalizePhone(o.phoneNormalized || o.phone),
        String(o.email || '').trim().toLowerCase(),
        JSON.stringify(Array.isArray(o.items) ? o.items : []),
        Number(o.total || 0),
        o.shippingAddress || '',
        String(payment.razorpayOrderId || '').trim() || null,
        String(payment.razorpayPaymentId || '').trim() || null,
        JSON.stringify(payment),
        o.status || 'pending',
        JSON.stringify(Array.isArray(o.statusTimeline) ? o.statusTimeline : []),
        o.lastUpdatedAt ? toDate(o.lastUpdatedAt) : null,
        toDate(o.createdAt || o.date),
        toDate(o.updatedAt || o.lastUpdatedAt || o.date),
      ]
    );
    inserted += result.affectedRows || 0;
  }

  return { total: orders.length, inserted };
};

(async () => {
  try {
    await connectDB();
    const pool = getDbPool();
    console.log(`Connected to ${process.env.DB_HOST} / ${process.env.DB_NAME}`);

    await runSchema(pool);
    console.log('Tables ready: products, orders, customers, wishlist, reviews, bogo_offer');

    const products = await importProducts(pool);
    console.log(
      `Products: ${products.inserted} inserted, ${products.updated} updated, ` +
        `${products.total - products.inserted - products.updated} unchanged/skipped (file has ${products.total})` +
        (UPDATE_EXISTING ? '' : ' - use --update-existing to refresh existing products')
    );

    const orders = await importOrders(pool);
    console.log(`Orders:   ${orders.inserted} inserted, ${orders.total - orders.inserted} already existed (file has ${orders.total})`);

    const [[counts]] = await pool.query(
      'SELECT (SELECT COUNT(*) FROM products) AS products, (SELECT COUNT(*) FROM orders) AS orders, (SELECT COUNT(*) FROM customers) AS customers, (SELECT COUNT(*) FROM wishlist) AS wishlist, (SELECT COUNT(*) FROM reviews) AS reviews'
    );
    console.log('Rows now in database:', counts);
    await pool.end();
  } catch (error) {
    console.error('Import failed:', error.code || '', error.message);
    process.exitCode = 1;
  }
})();
