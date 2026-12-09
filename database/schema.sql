-- LeosTrend database schema (MySQL 8 compatible: TiDB Cloud, AWS RDS, ...)
-- Extracted from the backend code: controllers/productController.js, controllers/reviewController.js,
-- controllers/customerAuthController.js, controllers/wishlistController.js, server.js.
-- Run on a new, empty database:  mysqlsh --sql -h HOST -u USER -p < schema.sql
-- Or run scripts/import-fallback-to-db.js, which applies this file and loads data/*.fallback.json.
-- Note: the backend also creates these tables automatically on startup if missing.

CREATE DATABASE IF NOT EXISTS leo_trend
  DEFAULT CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE leo_trend;

-- 1. Products (images are Cloudinary URLs, not files)
CREATE TABLE IF NOT EXISTS products (
  id                 CHAR(36)      NOT NULL PRIMARY KEY,       -- UUID
  name               VARCHAR(255)  NOT NULL,
  price              DECIMAL(10,2) NOT NULL DEFAULT 0,          -- selling price (INR)
  mrp                DECIMAL(10,2) NULL,                        -- original price, for discount badge
  category           VARCHAR(120)  NOT NULL,                    -- oversized / street / graphic ...
  sizes              JSON          NOT NULL,                    -- ["S","M","L","XL"]
  size_stock         JSON          NULL,                        -- {"M": 5, "L": 2}
  size_chart         JSON          NULL,                        -- size chart shown on product page
  colors             JSON          NOT NULL,                    -- ["Black","White"]
  description        TEXT          NULL,
  stock              INT           NOT NULL DEFAULT 0,          -- reduced when an order is placed
  brand              VARCHAR(120)  NULL,
  rating             VARCHAR(64)   NULL,
  review_count       INT           NOT NULL DEFAULT 0,          -- kept in sync with reviews
  average_rating     DECIMAL(3,2)  NOT NULL DEFAULT 0,
  material          VARCHAR(255)  NULL,
  fit                VARCHAR(120)  NULL,
  care_instructions  TEXT          NULL,
  sku                VARCHAR(120)  NULL,
  is_trending        TINYINT(1)    NOT NULL DEFAULT 0,          -- shown in "Trending Now"
  trending_position  TINYINT       NULL,
  image_url          TEXT          NOT NULL,                    -- main Cloudinary image URL
  gallery_images     JSON          NOT NULL,                    -- extra Cloudinary URLs
  created_at         DATETIME(3)   NOT NULL,
  updated_at         DATETIME(3)   NOT NULL,
  INDEX idx_products_created_at (created_at),
  INDEX idx_products_category (category)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. Orders (created after a successful Razorpay payment)
CREATE TABLE IF NOT EXISTS orders (
  id                  BIGINT        NOT NULL PRIMARY KEY,       -- currently Date.now()
  order_number        VARCHAR(32)   NOT NULL,                   -- LT-12345678
  order_date          DATETIME(3)   NOT NULL,
  customer            VARCHAR(255)  NOT NULL,                   -- customer name
  phone               VARCHAR(32)   NOT NULL,
  phone_normalized    VARCHAR(16)   NOT NULL,                   -- last 10 digits
  email               VARCHAR(255)  NULL,
  items               JSON          NOT NULL,                   -- [{id,name,price,quantity,size,color,image}]
  total               DECIMAL(10,2) NOT NULL DEFAULT 0,
  shipping_address    TEXT          NULL,
  razorpay_order_id   VARCHAR(64)   NULL,
  razorpay_payment_id VARCHAR(64)   NULL,
  payment             JSON          NOT NULL,                   -- full Razorpay payment details
  status              VARCHAR(32)   NOT NULL,                   -- pending/confirmed/shipped/delivered/cancelled
  status_timeline     JSON          NOT NULL,                   -- [{status,updatedAt,note}]
  last_updated_at     DATETIME(3)   NULL,
  created_at          DATETIME(3)   NOT NULL,
  updated_at          DATETIME(3)   NOT NULL,
  INDEX idx_orders_phone_normalized (phone_normalized),
  INDEX idx_orders_email (email),
  INDEX idx_orders_status (status),
  INDEX idx_orders_created_at (created_at),
  INDEX idx_orders_razorpay_order_id (razorpay_order_id),
  UNIQUE KEY uniq_orders_razorpay_payment_id (razorpay_payment_id)  -- blocks duplicate orders
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Customers (login accounts)
CREATE TABLE IF NOT EXISTS customers (
  id            CHAR(36)     NOT NULL PRIMARY KEY,              -- UUID
  name          VARCHAR(120) NOT NULL,
  email         VARCHAR(191) NOT NULL,
  phone         VARCHAR(32)  DEFAULT NULL,
  password_hash VARCHAR(255) NOT NULL,                          -- bcrypt hash
  created_at    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_customers_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. Wishlist (customer <-> product)
CREATE TABLE IF NOT EXISTS wishlist (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id    VARCHAR(191)    NOT NULL,                          -- customers.id
  product_id CHAR(36)        NOT NULL,
  created_at TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_wishlist_user_product (user_id, product_id),
  INDEX idx_wishlist_user_created (user_id, created_at),
  CONSTRAINT fk_wishlist_product
    FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. Product reviews
CREATE TABLE IF NOT EXISTS reviews (
  id                CHAR(36)     NOT NULL PRIMARY KEY,
  product_id        CHAR(36)     NOT NULL,
  customer_name     VARCHAR(120) NOT NULL,
  customer_email    VARCHAR(191) NULL,
  customer_phone    VARCHAR(32)  NULL,
  rating            TINYINT      NOT NULL,                      -- 1..5
  title             VARCHAR(160) NULL,
  comment           TEXT         NOT NULL,
  is_verified_buyer TINYINT(1)   NOT NULL DEFAULT 0,
  is_hidden         TINYINT(1)   NOT NULL DEFAULT 0,             -- hidden by admin
  created_at        DATETIME(3)  NOT NULL,
  updated_at        DATETIME(3)  NOT NULL,
  INDEX idx_reviews_product_created (product_id, created_at),
  INDEX idx_reviews_product_hidden (product_id, is_hidden),
  INDEX idx_reviews_rating (rating),
  CONSTRAINT fk_reviews_product
    FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 6. Buy-1-Get-1 offer banner (single row, id = 1)
CREATE TABLE IF NOT EXISTS bogo_offer (
  id         TINYINT      NOT NULL DEFAULT 1,
  is_active  TINYINT(1)   NOT NULL DEFAULT 0,
  title      VARCHAR(255) NOT NULL DEFAULT 'Buy 1 Get 1 Free',
  subtitle   VARCHAR(500) NULL,
  end_time   DATETIME     NULL,
  updated_at TIMESTAMP    DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO bogo_offer (id) VALUES (1);

-- Optional: an app user with only the rights the backend needs (don't run the app as master user)
-- CREATE USER 'leostrend_app'@'%' IDENTIFIED BY 'CHANGE_ME_STRONG_PASSWORD';
-- GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES ON leo_trend.* TO 'leostrend_app'@'%';
-- FLUSH PRIVILEGES;
