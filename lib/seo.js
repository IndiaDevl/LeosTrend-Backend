// Server-side SEO for the React single-page app.
//
// The site is a Vite/React SPA served by this Express app. Instead of a full
// SSR/Next.js migration, every HTML request is answered with dist/index.html
// plus, for that URL:
//   - the right <title>, meta description, canonical, Open Graph/Twitter tags
//   - JSON-LD structured data (Organization, WebSite, FAQPage, Product, ...)
//   - a plain-HTML snapshot of the page (H1, main text, links) inside #root,
//     which React replaces as soon as the app starts
//   - the right HTTP status: 301 for old/non-canonical URLs, 404 for unknown
//     pages and products
// It also serves a live /sitemap.xml built from the product database.
//
// Copy (titles, collections, FAQ) comes from dist/seo-data.json, which the
// frontend build writes from src/seo/content.js. slugify/productPath and the
// JSON-LD builders mirror src/seo/content.js and src/seo/schema.js in the
// frontend: keep them in step.

const fs = require('fs');
const path = require('path');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SITEMAP_CACHE_MS = 10 * 60 * 1000;

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const escapeXml = escapeHtml;

// JSON inside <script>: escape "<" so "</script>" in data can't break out.
const LINE_SEPARATORS = new RegExp('[' + String.fromCharCode(0x2028) + String.fromCharCode(0x2029) + ']', 'g');
const jsonForScript = (data) => JSON.stringify(data)
  .replace(/</g, '\\u003c')
  .replace(LINE_SEPARATORS, (ch) => (ch.charCodeAt(0) === 0x2028 ? '\\u2028' : '\\u2029'));

const slugify = (value) => String(value || '')
  .toLowerCase()
  .replace(/&/g, ' and ')
  .replace(/['’]/g, '')
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-+|-+$/g, '')
  .slice(0, 80);

const productId = (product) => String(product?.id || product?._id || '');

const productPath = (product) => {
  const id = productId(product);
  const shortId = UUID_RE.test(id) ? id.slice(0, 8) : id;
  return `/products/${slugify(product?.name) || 'product'}-${encodeURIComponent(shortId)}`;
};

const productKeyFromParam = (param) => {
  let value = '';
  try { value = decodeURIComponent(String(param || '')).trim(); } catch { value = String(param || '').trim(); }
  if (!value) return '';
  if (UUID_RE.test(value)) return value.toLowerCase();
  const match = value.match(/-([0-9a-f]{8})$/i) || value.match(/^([0-9a-f]{8})$/i);
  return match ? match[1].toLowerCase() : value;
};

const formatInr = (value) => {
  const amount = Number(value);
  return Number.isFinite(amount) ? `₹${amount.toLocaleString('en-IN', { maximumFractionDigits: 2 })}` : '';
};

const productImageList = (product) => {
  const list = [];
  const push = (value) => {
    const url = typeof value === 'string' ? value : value?.url || value?.src;
    if (url && !list.includes(url)) list.push(url);
  };
  (Array.isArray(product?.images) ? product.images : []).forEach(push);
  push(product?.imageUrl);
  push(product?.image);
  return list;
};

const productInStock = (product) => {
  const stockMap = product?.sizeStock && typeof product.sizeStock === 'object' ? product.sizeStock : null;
  if (stockMap && Object.keys(stockMap).length > 0) {
    return Object.values(stockMap).some((value) => Number(value) > 0);
  }
  return typeof product?.stock !== 'number' || product.stock > 0;
};

const productDisplayName = (product) => {
  const colors = Array.isArray(product?.colors) ? product.colors.filter(Boolean) : [];
  return colors.length === 1 ? `${product.name} – ${colors[0]}` : String(product?.name || 'Product');
};

// Same transform string as getOptimizedImageUrl() in the frontend, so the
// snapshot image and the React gallery share the browser cache.
const cloudinaryResized = (url, width, height) => {
  const value = String(url || '');
  if (!value.includes('res.cloudinary.com') || !value.includes('/image/upload/')) return value;
  return value.replace('/image/upload/', `/image/upload/f_auto,q_auto,dpr_1,c_limit,w_${width},h_${height}/`);
};

/* ------------------------------------------------------------------ */
/* Module                                                              */
/* ------------------------------------------------------------------ */

function createSeo({ distDir, readProductSummaries, findProductByKey, logger = console }) {
  const templatePath = path.join(distDir, 'index.html');
  const dataPath = path.join(distDir, 'seo-data.json');

  let template = '';
  let data = null;
  try {
    template = fs.readFileSync(templatePath, 'utf8');
    data = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
  } catch (error) {
    logger.warn(`[seo] disabled: ${error.message}`);
  }

  const enabled = Boolean(template && data && template.includes('<!--seo:start-->') && template.includes('<!--app-html-->'));
  if (template && data && !enabled) logger.warn('[seo] disabled: index.html has no SEO markers');

  const SITE_URL = data?.SITE_URL || 'https://leostrend.com';
  const BRAND = data?.BRAND_NAME || 'LeosTrend';
  const absoluteUrl = (value) => {
    const text = String(value || '');
    if (/^https?:\/\//i.test(text)) return text;
    return `${SITE_URL}${text.startsWith('/') ? '' : '/'}${text}`;
  };

  const collections = data?.COLLECTIONS || [];
  const collectionBySlug = (slug) => collections.find((item) => item.slug === slug) || null;
  const collectionByCategory = (category) => collections.find((item) => item.category === String(category || '').toLowerCase()) || null;
  const collectionPathFor = (category) => {
    const key = String(category || '').trim().toLowerCase();
    const slug = collectionByCategory(key)?.slug || data?.LEGACY_COLLECTION_KEYS?.[key] || 'all';
    return `/collections/${slug}`;
  };
  const privatePageFor = (pathname) => (data?.PRIVATE_PAGES || []).find((page) => pathname === page.prefix
    || pathname.startsWith(page.prefix.endsWith('/') ? page.prefix : `${page.prefix}/`)) || null;

  /* ---------------- JSON-LD (mirrors src/seo/schema.js) ---------------- */

  const organizationLd = () => ({
    '@context': 'https://schema.org',
    '@type': 'Organization',
    '@id': `${SITE_URL}/#organization`,
    name: BRAND,
    url: SITE_URL,
    logo: data?.LOGO_URL || `${SITE_URL}/icons/logo-600.png`,
  });

  const websiteLd = () => ({
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    '@id': `${SITE_URL}/#website`,
    name: BRAND,
    url: SITE_URL,
    publisher: { '@id': `${SITE_URL}/#organization` },
    potentialAction: {
      '@type': 'SearchAction',
      target: { '@type': 'EntryPoint', urlTemplate: `${SITE_URL}/collections/all?q={search_term_string}` },
      'query-input': 'required name=search_term_string',
    },
  });

  const faqLd = (items = data?.HOME_FAQ || []) => ({
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: items.map((item) => ({
      '@type': 'Question',
      name: item.q,
      acceptedAnswer: { '@type': 'Answer', text: item.a },
    })),
  });

  const breadcrumbLd = (items) => ({
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: item.name,
      item: absoluteUrl(item.path),
    })),
  });

  const itemListLd = (products) => ({
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    itemListElement: products.slice(0, 30).map((product, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      url: absoluteUrl(productPath(product)),
      name: product.name,
    })),
  });

  // AggregateRating ONLY when the product has real reviews.
  const productLd = (product) => {
    const url = absoluteUrl(productPath(product));
    const price = Number(product.price);
    const ld = {
      '@context': 'https://schema.org',
      '@type': 'Product',
      name: product.name,
      image: productImageList(product).slice(0, 6).map(absoluteUrl),
      description: String(product.description || `${product.name} by ${BRAND}.`).slice(0, 5000),
      sku: product.sku || productId(product),
      brand: { '@type': 'Brand', name: product.brand || BRAND },
      url,
      offers: {
        '@type': 'Offer',
        url,
        priceCurrency: 'INR',
        price: Number.isFinite(price) ? price.toFixed(2) : undefined,
        availability: productInStock(product) ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
        itemCondition: 'https://schema.org/NewCondition',
        seller: { '@id': `${SITE_URL}/#organization` },
      },
    };
    if (product.material) ld.material = product.material;
    const reviewCount = Number(product.reviewCount || 0);
    const ratingValue = Number(product.averageRating || 0);
    if (reviewCount > 0 && ratingValue > 0) {
      ld.aggregateRating = {
        '@type': 'AggregateRating',
        ratingValue: ratingValue.toFixed(1),
        reviewCount,
        bestRating: '5',
        worstRating: '1',
      };
    }
    return ld;
  };

  const productSeo = (product) => {
    const colors = Array.isArray(product.colors) ? product.colors.filter(Boolean) : [];
    const colour = colors.length === 1 ? ` in ${colors[0]}` : '';
    const fit = String(product.fit || '').trim();
    const material = String(product.material || '').trim().replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase());
    const fabricLine = [fit && `${fit.charAt(0).toUpperCase()}${fit.slice(1)} fit`, material].filter(Boolean).join(', ');
    const sizes = Array.isArray(product.sizes) && product.sizes.length > 0 ? `Sizes ${product.sizes.join(', ')}.` : '';
    const parts = [
      `${product.name}${colour} by ${BRAND}.`,
      fabricLine ? `${fabricLine}.` : '',
      String(product.description || '').replace(/\s+/g, ' ').trim(),
      sizes,
    ].filter(Boolean);
    // Add whole parts while the description stays within ~160 characters.
    let description = '';
    for (const part of parts) {
      const next = description ? `${description} ${part}` : part;
      if (next.length > 160 && description) continue;
      description = next.length > 160 ? `${next.slice(0, 157).replace(/\s+\S*$/, '')}…` : next;
    }
    return {
      title: `${productDisplayName(product)} | Buy Online | ${BRAND}`,
      description,
    };
  };

  /* ---------------- HTML snapshot ---------------- */

  const SNAPSHOT_STYLE = '<style>'
    + '.ssr{font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#0a0a0a;background:#fff;min-height:100vh}'
    + '.ssr a{color:inherit}'
    + '.ssr-bar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 24px;padding:16px 5vw;background:#0a0a0a;color:#fff}'
    + '.ssr-logo{font-family:Georgia,serif;font-weight:700;letter-spacing:.3em;text-decoration:none}'
    + '.ssr-nav{display:flex;flex-wrap:wrap;gap:6px 18px;font-size:14px}.ssr-nav a{text-decoration:none;opacity:.85}'
    + '.ssr-main{max-width:1100px;margin:0 auto;padding:40px 5vw 64px;line-height:1.6}'
    + '.ssr h1{font-size:clamp(1.8rem,4vw,2.6rem);line-height:1.15;margin:0 0 12px}'
    + '.ssr h2{font-size:1.25rem;margin:36px 0 12px}'
    + '.ssr-crumbs{font-size:13px;color:#555;margin:0 0 16px}.ssr-crumbs a{color:#555}'
    + '.ssr-list{list-style:none;padding:0;margin:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:8px 24px}'
    + '.ssr-list a{text-decoration:none}.ssr-price{color:#555;margin-left:6px}'
    + '.ssr-product{display:grid;grid-template-columns:minmax(0,1fr);gap:24px}'
    + '@media(min-width:768px){.ssr-product{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}}'
    + '.ssr-product img{width:100%;height:auto;aspect-ratio:4/5;object-fit:cover;background:#f2f2f2}'
    + '.ssr-cost{font-size:1.4rem;font-weight:700;margin:0 0 12px}'
    + '.ssr dl{display:grid;grid-template-columns:auto 1fr;gap:4px 16px;margin:16px 0 0}.ssr dt{font-weight:600}.ssr dd{margin:0}'
    + '</style>';

  const shell = (inner) => `<div class="ssr">${SNAPSHOT_STYLE}`
    + `<header class="ssr-bar"><a class="ssr-logo" href="/">LEOSTREND</a>`
    + '<nav class="ssr-nav" aria-label="Main"><a href="/collections/all">Shop all</a>'
    + '<a href="/collections/oversized-t-shirts">Oversized t-shirts</a><a href="/collections/sweatshirts">Sweatshirts</a>'
    + '<a href="/about">About</a><a href="/orders">Track order</a><a href="/contact">Contact</a></nav></header>'
    + `<main class="ssr-main">${inner}</main></div>`;

  const productLinks = (products) => `<ul class="ssr-list">${products.map((product) => `<li><a href="${escapeHtml(productPath(product))}">${escapeHtml(productDisplayName(product))}</a><span class="ssr-price">${escapeHtml(formatInr(product.price))}</span></li>`).join('')}</ul>`;

  const uniqueByName = (products) => {
    const seen = new Set();
    return products.filter((product) => {
      const key = String(product.name || '').toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };

  const crumbs = (items) => `<nav class="ssr-crumbs" aria-label="Breadcrumb">${items.map((item, index) => (index === items.length - 1
    ? `<span>${escapeHtml(item.name)}</span>`
    : `<a href="${escapeHtml(item.path)}">${escapeHtml(item.name)}</a> / `)).join('')}</nav>`;

  /* ---------------- Page resolution ---------------- */

  const loadProducts = async () => {
    const list = await readProductSummaries();
    return Array.isArray(list) ? list : [];
  };

  const notFoundPage = (pathname) => ({
    status: 404,
    head: {
      title: `Page not found | ${BRAND}`,
      description: `This page doesn't exist. Browse ${BRAND} oversized tees and sweatshirts.`,
      canonical: null,
      noindex: true,
    },
    body: shell('<h1>Page not found</h1><p>The link may be old or mistyped.</p>'
      + '<p><a href="/collections/all">Shop all products</a> · <a href="/">Back to home</a></p>'),
    path: pathname,
  });

  const homePage = async () => {
    const products = await loadProducts();
    const newest = uniqueByName([...products].sort((a, b) => (Date.parse(b.createdAt || '') || 0) - (Date.parse(a.createdAt || '') || 0))).slice(0, 12);
    const faq = data.HOME_FAQ || [];
    const shopCollections = collections.filter((item) => item.slug !== 'all'
      && products.some((product) => String(product.category || '').toLowerCase() === item.category));
    return {
      status: 200,
      head: { title: data.DEFAULT_TITLE, description: data.DEFAULT_DESCRIPTION, canonical: '/', image: data.DEFAULT_OG_IMAGE },
      jsonLd: [organizationLd(), websiteLd(), faqLd()],
      body: shell('<h1>Premium Oversized T-Shirts &amp; Sweatshirts</h1>'
        + `<p>${escapeHtml(data.DEFAULT_DESCRIPTION)}</p>`
        + `<h2>Shop by category</h2><ul class="ssr-list">${shopCollections.map((item) => `<li><a href="/collections/${escapeHtml(item.slug)}">${escapeHtml(item.label)}</a></li>`).join('')}<li><a href="/collections/all">All products</a></li></ul>`
        + (newest.length ? `<h2>New drops</h2>${productLinks(newest)}` : '')
        + (faq.length ? `<h2>Frequently asked questions</h2>${faq.map((item) => `<h3>${escapeHtml(item.q)}</h3><p>${escapeHtml(item.a)}</p>`).join('')}` : '')),
    };
  };

  const collectionPage = async (collection) => {
    const products = await loadProducts();
    const list = collection.category === 'all'
      ? products
      : products.filter((product) => String(product.category || '').trim().toLowerCase() === collection.category);
    const canonical = `/collections/${collection.slug}`;
    const firstImage = list[0] ? productImageList(list[0])[0] : null;
    return {
      status: 200,
      head: {
        title: collection.title,
        description: collection.description,
        canonical,
        image: firstImage ? cloudinaryResized(firstImage, 1200, 1200) : data.DEFAULT_OG_IMAGE,
        // An empty collection is thin content: keep it out of the index until stock arrives.
        noindex: list.length === 0,
      },
      jsonLd: [
        breadcrumbLd([{ name: 'Home', path: '/' }, { name: collection.label, path: canonical }]),
        ...(list.length ? [itemListLd(list)] : []),
        ...(collection.faq?.length ? [faqLd(collection.faq)] : []),
      ],
      body: shell(crumbs([{ name: 'Home', path: '/' }, { name: collection.label, path: canonical }])
        + `<h1>${escapeHtml(collection.label)}</h1><p>${escapeHtml(collection.intro)}</p>`
        + (list.length ? `<p>${list.length} ${list.length === 1 ? 'product' : 'products'}</p>${productLinks(list)}` : '<p>New pieces are on the way. <a href="/collections/all">Browse all products</a>.</p>')
        + (collection.body?.length ? `<h2>About ${escapeHtml(collection.slug === 'all' ? BRAND : collection.label.toLowerCase())}</h2>${collection.body.map((p) => `<p>${escapeHtml(p)}</p>`).join('')}` : '')
        + (collection.faq?.length ? `<h2>Questions</h2>${collection.faq.map((item) => `<h3>${escapeHtml(item.q)}</h3><p>${escapeHtml(item.a)}</p>`).join('')}` : '')),
    };
  };

  const productPage = (product) => {
    const meta = productSeo(product);
    const canonical = productPath(product);
    const collection = collectionByCategory(product.category);
    const trail = [
      { name: 'Home', path: '/' },
      ...(collection ? [{ name: collection.label, path: collectionPathFor(product.category) }] : []),
      { name: product.name, path: canonical },
    ];
    const images = productImageList(product);
    const firstImage = images[0];
    const details = [
      ['Price', formatInr(product.price)],
      ['Availability', productInStock(product) ? 'In stock' : 'Out of stock'],
      ['Sizes', Array.isArray(product.sizes) ? product.sizes.join(', ') : ''],
      ['Colour', Array.isArray(product.colors) ? product.colors.join(', ') : ''],
      ['Material', product.material],
      ['Fit', product.fit],
      ['Care', product.careInstructions],
    ].filter(([, value]) => value);
    const imageHtml = firstImage
      ? `<img src="${escapeHtml(cloudinaryResized(firstImage, 900, 1125))}" srcset="${[480, 720, 900, 1200].map((w) => `${escapeHtml(cloudinaryResized(firstImage, w, Math.round(w * 1.25)))} ${w}w`).join(', ')}" sizes="(min-width: 768px) 50vw, 100vw" width="900" height="1125" alt="${escapeHtml(productDisplayName(product))}">`
      : '';
    return {
      status: 200,
      head: {
        title: meta.title,
        description: meta.description,
        canonical,
        image: firstImage ? cloudinaryResized(firstImage, 1200, 1200).replace('f_auto', 'f_jpg') : data.DEFAULT_OG_IMAGE,
        type: 'product',
      },
      jsonLd: [productLd(product), breadcrumbLd(trail)],
      body: shell(crumbs(trail)
        + `<div class="ssr-product"><div>${imageHtml}</div><div>`
        + `<h1>${escapeHtml(product.name)}</h1>`
        + `<p class="ssr-cost">${escapeHtml(formatInr(product.price))}</p>`
        + (product.description ? `<p>${escapeHtml(product.description)}</p>` : '')
        + `<dl>${details.map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`).join('')}</dl>`
        + `<p><a href="${escapeHtml(collection ? collectionPathFor(product.category) : '/collections/all')}">More ${escapeHtml(collection ? collection.label.toLowerCase() : 'products')}</a></p>`
        + '</div></div>'),
    };
  };

  // Returns { status, redirect } or { status, head, jsonLd, body }.
  const resolve = async (pathname, search) => {
    const query = search || '';

    // Trailing slash → canonical path without it.
    if (pathname.length > 1 && pathname.endsWith('/')) {
      return { status: 301, redirect: `${pathname.replace(/\/+$/, '') || '/'}${query}` };
    }

    if (pathname === '/') return homePage();

    if (pathname === '/collection' || pathname === '/collections') {
      return { status: 301, redirect: `/collections/all${query}` };
    }

    let match = pathname.match(/^\/collection\/([^/]+)$/);
    if (match) {
      const key = decodeURIComponent(match[1]).toLowerCase();
      if (!collectionBySlug(data.LEGACY_COLLECTION_KEYS?.[key] || key)) return notFoundPage(pathname);
      return { status: 301, redirect: `${collectionPathFor(key)}${query}` };
    }

    match = pathname.match(/^\/collections\/([^/]+)$/);
    if (match) {
      const collection = collectionBySlug(decodeURIComponent(match[1]).toLowerCase());
      return collection ? collectionPage(collection) : notFoundPage(pathname);
    }

    match = pathname.match(/^\/products?\/([^/]+)$/);
    if (match) {
      const key = productKeyFromParam(match[1]);
      const product = key ? await findProductByKey(key) : null;
      if (!product) return notFoundPage(pathname);
      const canonical = productPath(product);
      if (pathname !== canonical) return { status: 301, redirect: `${canonical}${query}` };
      return productPage(product);
    }

    const posts = data.BLOG_POSTS || [];
    if (pathname === '/blog') {
      const blog = data.BLOG_PAGE || {};
      return {
        status: 200,
        head: { title: blog.title, description: blog.description, canonical: '/blog', noindex: !posts.some((post) => !post.draft) },
        jsonLd: [breadcrumbLd([{ name: 'Home', path: '/' }, { name: 'Blog', path: '/blog' }])],
        body: shell(`<h1>${escapeHtml(blog.h1)}</h1><p>${escapeHtml(blog.intro)}</p><ul>${posts.map((post) => `<li><a href="/blog/${escapeHtml(post.slug)}">${escapeHtml(post.title)}</a>${post.draft ? ' (draft)' : ''}: ${escapeHtml(post.description)}</li>`).join('')}</ul>`),
      };
    }

    match = pathname.match(/^\/blog\/([^/]+)$/);
    if (match) {
      const post = posts.find((item) => item.slug === match[1]);
      if (!post) return notFoundPage(pathname);
      const postPath = `/blog/${post.slug}`;
      return {
        status: 200,
        head: { title: `${post.title} | ${BRAND}`, description: post.description, canonical: postPath, type: 'article', noindex: Boolean(post.draft) },
        jsonLd: [
          breadcrumbLd([{ name: 'Home', path: '/' }, { name: 'Blog', path: '/blog' }, { name: post.title, path: postPath }]),
          ...(post.draft ? [] : [{
            '@context': 'https://schema.org',
            '@type': 'BlogPosting',
            headline: post.title,
            description: post.description,
            datePublished: post.date || undefined,
            mainEntityOfPage: absoluteUrl(postPath),
            author: { '@type': 'Organization', name: BRAND },
            publisher: { '@type': 'Organization', name: BRAND, logo: { '@type': 'ImageObject', url: data.LOGO_URL } },
          }]),
        ],
        body: shell(crumbs([{ name: 'Home', path: '/' }, { name: 'Blog', path: '/blog' }, { name: post.title, path: postPath }])
          + `<h1>${escapeHtml(post.title)}</h1><p>${escapeHtml(post.description)}</p>`
          + (post.sections || []).map((section) => `<h2>${escapeHtml(section.heading)}</h2>${(section.paragraphs || []).map((p) => `<p>${escapeHtml(p)}</p>`).join('')}`).join('')),
      };
    }

    const staticPage = data.STATIC_PAGES?.[pathname];
    if (staticPage) {
      return {
        status: 200,
        head: { title: staticPage.title, description: staticPage.description, canonical: pathname },
        body: shell(`<h1>${escapeHtml(staticPage.h1)}</h1><p>${escapeHtml(staticPage.text)}</p>`),
      };
    }

    const privatePage = privatePageFor(pathname);
    if (privatePage) {
      return {
        status: 200,
        head: { title: privatePage.title, description: data.DEFAULT_DESCRIPTION, canonical: pathname, noindex: true },
        body: '',
      };
    }

    return notFoundPage(pathname);
  };

  const renderHead = (head, jsonLd = []) => {
    const title = head.title || data.DEFAULT_TITLE;
    const description = head.description || data.DEFAULT_DESCRIPTION;
    const image = absoluteUrl(head.image || data.DEFAULT_OG_IMAGE);
    const url = head.canonical ? absoluteUrl(head.canonical) : null;
    const tags = [
      `<title>${escapeHtml(title)}</title>`,
      `<meta name="description" content="${escapeHtml(description)}" data-seo />`,
      `<meta name="robots" content="${head.noindex ? 'noindex, follow' : 'index, follow'}" data-seo />`,
      url ? `<link rel="canonical" href="${escapeHtml(url)}" data-seo />` : '',
      `<meta property="og:site_name" content="${escapeHtml(BRAND)}" data-seo />`,
      `<meta property="og:type" content="${escapeHtml(head.type || 'website')}" data-seo />`,
      `<meta property="og:title" content="${escapeHtml(title)}" data-seo />`,
      `<meta property="og:description" content="${escapeHtml(description)}" data-seo />`,
      url ? `<meta property="og:url" content="${escapeHtml(url)}" data-seo />` : '',
      `<meta property="og:image" content="${escapeHtml(image)}" data-seo />`,
      '<meta name="twitter:card" content="summary_large_image" data-seo />',
      `<meta name="twitter:title" content="${escapeHtml(title)}" data-seo />`,
      `<meta name="twitter:description" content="${escapeHtml(description)}" data-seo />`,
      `<meta name="twitter:image" content="${escapeHtml(image)}" data-seo />`,
      ...jsonLd.map((item) => `<script type="application/ld+json" data-seo>${jsonForScript(item)}</script>`),
    ];
    return tags.filter(Boolean).join('\n    ');
  };

  const render = (page) => {
    const start = template.indexOf('<!--seo:start-->');
    const end = template.indexOf('<!--seo:end-->') + '<!--seo:end-->'.length;
    return template.slice(0, start)
      + renderHead(page.head, page.jsonLd)
      + template.slice(end).replace('<!--app-html-->', page.body || '');
  };

  // Express handler for every non-API GET that isn't a static file.
  const handler = async (req, res, next) => {
    if (!enabled) return next();
    const pathname = req.path || '/';
    // A missing file (old hashed bundle, typo'd image...) gets a plain 404,
    // never the HTML page: browsers would otherwise try to run HTML as JS/CSS.
    if (/\.[a-z0-9]{2,8}$/i.test(pathname) && !/\.html?$/i.test(pathname)) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(404).type('text/plain').send('Not found');
    }
    let page;
    try {
      page = await resolve(pathname, req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '');
    } catch (error) {
      // Database trouble must never take the site down: send the plain app.
      logger.warn(`[seo] ${pathname}: ${error.message}`);
      return next();
    }
    if (page.redirect) {
      res.setHeader('Cache-Control', 'public, max-age=3600');
      return res.redirect(page.status, page.redirect);
    }
    res.status(page.status);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
    return res.send(render(page));
  };

  /* ---------------- Sitemap ---------------- */

  let sitemapCache = { xml: '', expiresAt: 0 };

  const buildSitemap = async () => {
    const products = await loadProducts();
    const lastmodOf = (product) => {
      const value = Date.parse(product.updatedAt || product.createdAt || '');
      return Number.isFinite(value) ? new Date(value).toISOString().slice(0, 10) : null;
    };
    const newest = products.map(lastmodOf).filter(Boolean).sort().pop() || new Date().toISOString().slice(0, 10);
    const urls = [
      { loc: '/', lastmod: newest, changefreq: 'daily', priority: '1.0' },
      ...collections
        .filter((item) => item.category === 'all' || products.some((product) => String(product.category || '').toLowerCase() === item.category))
        .map((item) => {
          const inCollection = item.category === 'all' ? products : products.filter((product) => String(product.category || '').toLowerCase() === item.category);
          return { loc: `/collections/${item.slug}`, lastmod: inCollection.map(lastmodOf).filter(Boolean).sort().pop() || newest, changefreq: 'daily', priority: '0.8' };
        }),
      ...products.map((product) => ({ loc: productPath(product), lastmod: lastmodOf(product), changefreq: 'weekly', priority: '0.7' })),
      ...Object.keys(data.STATIC_PAGES || {}).map((pagePath) => ({ loc: pagePath, changefreq: 'monthly', priority: '0.4' })),
      ...(() => {
        const published = (data.BLOG_POSTS || []).filter((post) => !post.draft);
        if (!published.length) return [];
        return [
          { loc: '/blog', lastmod: published.map((post) => post.date).filter(Boolean).sort().pop() || null, changefreq: 'weekly', priority: '0.5' },
          ...published.map((post) => ({ loc: `/blog/${post.slug}`, lastmod: post.date || null, changefreq: 'monthly', priority: '0.5' })),
        ];
      })(),
    ];
    return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
      + urls.map((url) => `  <url><loc>${escapeXml(absoluteUrl(url.loc))}</loc>${url.lastmod ? `<lastmod>${url.lastmod}</lastmod>` : ''}<changefreq>${url.changefreq}</changefreq><priority>${url.priority}</priority></url>`).join('\n')
      + '\n</urlset>\n';
  };

  const sitemapHandler = async (_req, res) => {
    if (!enabled) return res.status(404).type('text/plain').send('Not found');
    try {
      if (!sitemapCache.xml || sitemapCache.expiresAt < Date.now()) {
        sitemapCache = { xml: await buildSitemap(), expiresAt: Date.now() + SITEMAP_CACHE_MS };
      }
      res.setHeader('Content-Type', 'application/xml; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=600');
      return res.send(sitemapCache.xml);
    } catch (error) {
      logger.warn(`[seo] sitemap: ${error.message}`);
      return res.status(503).type('text/plain').send('Sitemap temporarily unavailable');
    }
  };

  const invalidate = () => { sitemapCache = { xml: '', expiresAt: 0 }; };

  return { enabled, handler, sitemapHandler, invalidate, resolve };
}

module.exports = { createSeo, productPath, slugify, productKeyFromParam };
