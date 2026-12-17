/* Check definitions (id -> severity, title, plain-English commercial
   explanation + one-line fix) and the batched analysis engine.

   Core model: CSV rows are grouped into PRODUCTS (see buildProducts). A
   product has one or more rows: "variant" rows (carry their own SKU/price/
   barcode) and, for Shopify-style exports, optional "image-only" rows that
   exist purely to attach an extra photo to the same product. Checks are
   either product-level (image, title, description, category — run once per
   product) or variant-level (price, SKU, barcode — run once per variant
   row). This split exists so that a second/third row of the same product
   (a different colour, or an extra image) never produces a false "empty
   description" or "duplicate title" finding against its own sibling rows.

   Checks whose required field(s) were not mapped are skipped entirely
   rather than reported as broken. */
(function (global) {
  'use strict';

  // ===== Tunable thresholds — change these, not the logic below =====

  // Thin-description tiers (word count after stripping HTML tags).
  // 0 words -> missing_description (its own check, always HIGH).
  // 1..THIN_DESCRIPTION_HIGH_MAX_WORDS -> thin_description (HIGH).
  // next up to THIN_DESCRIPTION_MEDIUM_MAX_WORDS -> short_description (MEDIUM).
  // THIN_DESCRIPTION_MEDIUM_MAX_WORDS+1 or more -> no finding.
  var THIN_DESCRIPTION_HIGH_MAX_WORDS = 9;
  var THIN_DESCRIPTION_MEDIUM_MAX_WORDS = 19;

  var TITLE_TOO_SHORT_CHARS = 10;      // under this many characters -> title_too_short (MEDIUM)
  var TITLE_SEO_TRUNCATE_CHARS = 70;   // over this -> title_seo_truncated (MEDIUM, Google SERP cutoff)
  var TITLE_TOO_LONG_CHARS = 150;      // over this -> title_too_long (LOW, breaks layouts/feeds)

  // Accepted price endings (in cents). .90 is a normal price point across
  // Portugal and much of Europe, so it must never be flagged. A single
  // decimal like "79.9" is treated as "79.90" automatically, because
  // (79.9 - 79) * 100 already rounds to 90 in floating point.
  var ACCEPTED_PRICE_ENDING_CENTS = [0, 50, 90, 95, 99];

  var VALID_BARCODE_LENGTHS = [8, 12, 13, 14]; // GTIN-8 / UPC-A(12) / EAN-13 / GTIN-14

  var SHOUTY_PROMO_PHRASES = [
    'best price', 'cheap', 'sale', 'free shipping', 'promo', 'promotion',
    'clearance', '% off', 'lowest price', 'discount', 'limited time'
  ];

  var ACTIVE_STATUS_VALUES = ['active', 'published', 'publish', 'enabled', 'enable', 'yes', 'true', '1', 'in stock', 'visible'];

  // Relative weight per severity, used only to rank "Where to start" among
  // checks of the SAME severity tier (ties are broken by product count, not
  // this). Kept as a constant in case that ever needs tuning.
  var SEVERITY_WEIGHT = { critical: 3, high: 2, medium: 1, low: 0.5 };

  // Health-score penalty weights: how many points each severity costs per
  // 100% of the catalogue it touches. Critical issues on the whole catalogue
  // (fraction = 1) would cost 60 points on their own, etc. See computeScore
  // in app.js, which imports these same constants.
  var SCORE_WEIGHTS = { critical: 60, high: 30, medium: 15, low: 5 };

  var CHECKS = {
    missing_image: {
      severity: 'critical',
      title: 'Missing image',
      explain: 'Products without a photo rarely get clicked, let alone bought. Shoppers scroll straight past them, and on marketplaces they may be excluded from listings entirely.',
      fix: 'Add a product photo — even one on a plain background is better than none.'
    },
    missing_title: {
      severity: 'critical',
      title: 'Missing title',
      explain: "A product with no title can't be found in search or browsed in a category page. It is effectively invisible to customers.",
      fix: 'Add a short, descriptive title — brand, product type and a key attribute is usually enough.'
    },
    invalid_price: {
      severity: 'critical',
      title: 'Invalid price',
      explain: 'A missing, zero, negative or non-numeric price usually means the product cannot be purchased at all, or can be added to cart for free.',
      fix: 'Set a positive, numeric price for every variant before this goes live.'
    },
    inverted_sale_price: {
      severity: 'critical',
      title: 'Inverted sale price',
      explain: "When the price actually charged is higher than the price shown as the reference/compare-at price, customers feel misled — and in several regions this kind of pricing display is regulated.",
      fix: 'Make sure the sale price is lower than the regular price, or remove the sale price if there is no real discount.'
    },
    duplicate_sku: {
      severity: 'high',
      title: 'Duplicate SKU',
      explain: 'The same SKU used by two different products breaks inventory sync and sales reporting, and can cause the wrong item to ship.',
      fix: 'Give each product its own unique SKU so inventory and orders map to the right item.'
    },
    price_format_invalid: {
      severity: 'high',
      title: 'Price format breaks import',
      explain: 'A price written with a currency symbol, thousands separator or decimal comma will usually fail to import as a number, or import as a wildly wrong amount (e.g. "899,00" misread as 89900).',
      fix: 'Export prices as a plain number with a dot decimal (e.g. 899.00), no currency symbol or thousands separator.'
    },
    invalid_barcode: {
      severity: 'high',
      title: 'Invalid barcode / GTIN',
      explain: "A barcode that isn't a plausible GTIN will be rejected by marketplaces and price-comparison feeds that validate it, or silently mismatched against the wrong product.",
      fix: 'Correct the barcode to a plain 8, 12, 13 or 14-digit number, or remove it if it is not a real GTIN.'
    },
    missing_description: {
      severity: 'high',
      title: 'Missing description',
      explain: 'No description means shoppers have no answer to "what is this and why should I buy it", and search engines have nothing to index.',
      fix: 'Write at least a couple of sentences — what it is, who it is for, and one standout detail.'
    },
    thin_description: {
      severity: 'high',
      title: 'Thin description',
      explain: 'Very short descriptions under-inform buyers and give search engines little to work with, which hurts organic ranking.',
      fix: 'Expand to at least a short paragraph — material, dimensions, use case, what is included.'
    },
    duplicate_description: {
      severity: 'high',
      title: 'Duplicate description',
      explain: 'Near-identical copy across unrelated products reads as low effort to shoppers and can be treated as duplicate content by search engines, hurting rankings for all of the affected pages.',
      fix: 'Write unique copy for each product, even if it is a short variation — identical paragraphs can hurt search rankings for all of them.'
    },
    missing_category: {
      severity: 'high',
      title: 'Missing category',
      explain: 'Uncategorised products are hard to browse to and often missing from navigation and filters, so shoppers never find them.',
      fix: 'Assign a category so the product appears in the right navigation and filters.'
    },
    duplicate_title: {
      severity: 'high',
      title: 'Duplicate title',
      explain: 'Identical titles make it hard for shoppers to tell products apart, and can dilute or confuse search results between listings.',
      fix: 'Make each title unique — add the distinguishing attribute (colour, size, material) that tells them apart.'
    },
    missing_sku: {
      severity: 'medium',
      title: 'Missing SKU',
      explain: 'Without a SKU, inventory sync, reporting and reordering have nothing reliable to key on — mistakes and stockouts follow.',
      fix: 'Assign a unique SKU to this variant for inventory and order tracking.'
    },
    compare_at_not_higher: {
      severity: 'medium',
      title: 'Compare-at price not higher than price',
      explain: "A reference/compare-at price that isn't actually higher than the price charged shows no real discount, which can feel misleading even without being strictly inverted.",
      fix: 'Either raise the compare-at price to reflect a real discount, or remove it so no crossed-out price is shown.'
    },
    missing_alt_text: {
      severity: 'medium',
      title: 'Missing image alt text',
      explain: 'Shoppers using screen readers get no description of the product, and search engines have one less signal to understand and rank the image.',
      fix: 'Add a short, descriptive alt text for the main image — helps accessibility and image search.'
    },
    shouty_title: {
      severity: 'medium',
      title: 'Shouty or promotional title',
      explain: 'ALL CAPS and repeated exclamation marks read as spammy to shoppers and can get listings suppressed or rejected on some marketplaces and ad platforms.',
      fix: 'Rewrite in normal sentence case and drop the promotional language — let the price and description do that job.'
    },
    title_seo_truncated: {
      severity: 'medium',
      title: 'Title too long for search snippets',
      explain: 'Titles over about 70 characters get truncated in Google search results, cutting off the part meant to sell the click.',
      fix: 'Trim to around 60-70 characters so the full title shows in search results.'
    },
    title_too_short: {
      severity: 'medium',
      title: 'Title too short',
      explain: "Very short titles usually lack the descriptive detail (brand, material, size) shoppers search for, hurting discoverability.",
      fix: 'Add a distinguishing detail — brand, material or size — so the title is actually searchable.'
    },
    short_description: {
      severity: 'medium',
      title: 'Short description',
      explain: 'Short descriptions still under-inform buyers a little and give search engines less to work with than a fuller one would.',
      fix: 'A few more sentences (aim for 20+ words) would give shoppers and search engines more to work with.'
    },
    active_out_of_stock: {
      severity: 'medium',
      title: 'Active but out of stock',
      explain: 'The product is live and being promoted but cannot actually be bought — wasted traffic and a poor experience for shoppers who reach it.',
      fix: 'Either restock, hide the listing, or switch it to a backorder/out-of-stock state so shoppers are not misled.'
    },
    suspicious_price: {
      severity: 'medium',
      title: 'Suspicious price',
      explain: "This price is far outside the normal range for its category. It may be a genuine premium or clearance item, or it may be a data error (misplaced decimal, wrong currency, copy-paste mistake) — worth a quick manual check.",
      fix: 'Double-check this price against the category — confirm it is intentional, or fix a likely data entry error.'
    },
    title_too_long: {
      severity: 'low',
      title: 'Title too long',
      explain: 'Extremely long titles get cut off in browser tabs, breadcrumbs and some marketplace feeds, and can fail strict character limits on ad platforms.',
      fix: 'Shorten the title — anything this long usually breaks layouts or gets cut off everywhere it is shown.'
    },
    missing_barcode: {
      severity: 'low',
      title: 'Missing barcode / GTIN',
      explain: 'Many small catalogues never had barcodes assigned. It is optional for a direct-to-consumer store, but required by most marketplaces and comparison-shopping feeds.',
      fix: 'Optional — add a GTIN/barcode if you sell on marketplaces or price-comparison feeds that require one.'
    },
    gtin_checksum_invalid: {
      severity: 'low',
      title: 'GTIN check digit invalid',
      explain: "The barcode has the right shape (digits, right length) but its check digit does not match — it is very likely mistyped, reused, or made up rather than a real GTIN.",
      fix: 'Double-check this barcode against the product packaging — the check digit does not match a valid GTIN.'
    },
    unrounded_price: {
      severity: 'low',
      title: 'Unrounded price',
      explain: "Prices that don't end in a typical price point (like .99, .95, .90 or .00) often come from automated percentage-discount rules. Inconsistent-looking prices next to hand-set ones can make a store feel less trustworthy. This is an observation, not necessarily an error.",
      fix: 'Optional: round to a standard price ending (.00, .50, .90, .95 or .99) for visual consistency with the rest of the catalogue.'
    }
  };

  var SEVERITY_ORDER = ['critical', 'high', 'medium', 'low'];

  // ===== Price parsing (currency symbol / comma-decimal normalisation) =====

  function parsePrice(raw) {
    if (raw === null || raw === undefined) return NaN;
    var s = String(raw).trim();
    if (s === '') return NaN;
    var negative = /^-/.test(s.replace(/[^0-9,.\-]/g, ''));
    s = s.replace(/[^0-9.,]/g, '');
    if (s === '') return NaN;

    var lastDot = s.lastIndexOf('.');
    var lastComma = s.lastIndexOf(',');

    if (lastDot !== -1 && lastComma !== -1) {
      if (lastComma > lastDot) {
        s = s.replace(/\./g, '').replace(',', '.');
      } else {
        s = s.replace(/,/g, '');
      }
    } else if (lastComma !== -1) {
      var afterComma = s.length - lastComma - 1;
      var commaCount = s.split(',').length - 1;
      if (commaCount === 1 && afterComma <= 2) {
        s = s.replace(',', '.');
      } else {
        s = s.replace(/,/g, '');
      }
    } else if (lastDot !== -1) {
      var afterDot = s.length - lastDot - 1;
      var dotCount = s.split('.').length - 1;
      if (dotCount > 1 || afterDot === 3) {
        s = s.replace(/\./g, '');
      }
    }

    var n = parseFloat(s);
    if (!isFinite(n)) return NaN;
    return negative ? -n : n;
  }

  // A price "looks messy" (likely to break a plain CSV/number import) if it
  // carries a currency symbol or a comma. A clean machine export always
  // writes a plain dot-decimal number — a comma in this field is either a
  // decimal comma (89,00) or a thousands separator (1,234.00), and both
  // break a naive numeric import even though parsePrice() above can still
  // make sense of them for our own checks.
  function isMessyPriceFormat(raw) {
    if (raw === null || raw === undefined) return false;
    var s = String(raw).trim();
    if (s === '') return false;
    if (/[€$£]/.test(s)) return true;
    if (/,/.test(s)) return true;
    if (/\s/.test(s)) return true;
    return false;
  }

  // GS1 check-digit algorithm, same alternating 3/1 weighting regardless of
  // GTIN length (8/12/13/14) — weight 3 starts on the digit immediately to
  // the left of the check digit. `digits` must already be validated as
  // all-numeric of a valid GTIN length.
  function gtinCheckDigitValid(digits) {
    var nums = String(digits).split('').map(Number);
    var checkDigit = nums.pop();
    var sum = 0;
    for (var i = 0; i < nums.length; i++) {
      var posFromRight = nums.length - 1 - i;
      var weight = (posFromRight % 2 === 0) ? 3 : 1;
      sum += nums[i] * weight;
    }
    var expected = (10 - (sum % 10)) % 10;
    return expected === checkDigit;
  }

  // "Shouty": repeated exclamation marks, a recognisable promo phrase, or an
  // ALL-CAPS word of 4+ letters (so short acronyms like "TV" or "USB" never
  // trigger it on their own), or the whole title in caps across 2+ words.
  function isShoutyTitle(title) {
    if (!title) return false;
    if (/!{2,}/.test(title)) return true;
    var lower = title.toLowerCase();
    for (var i = 0; i < SHOUTY_PROMO_PHRASES.length; i++) {
      if (lower.indexOf(SHOUTY_PROMO_PHRASES[i]) !== -1) return true;
    }
    var letterWords = title.match(/[A-Za-zÀ-ÿ]+/g) || [];
    var hasLongShoutyWord = letterWords.some(function (w) {
      return w.length >= 4 && w === w.toUpperCase() && w !== w.toLowerCase();
    });
    if (hasLongShoutyWord) return true;
    var allCapsMultiWord = letterWords.length >= 2 &&
      letterWords.every(function (w) { return w === w.toUpperCase(); }) &&
      letterWords.some(function (w) { return w.length >= 3; });
    return allCapsMultiWord;
  }

  function isActiveStatus(status) {
    return ACTIVE_STATUS_VALUES.indexOf(String(status).toLowerCase().trim()) !== -1;
  }

  function get(rawRow, headerName) {
    if (!headerName) return '';
    var v = rawRow[headerName];
    if (v === null || v === undefined) return '';
    return String(v).trim();
  }

  // ===== Row normalisation =====

  function buildNormalizedRows(data, mapping) {
    return data.map(function (raw, index) {
      var priceRaw = get(raw, mapping.price);
      var salePriceRaw = get(raw, mapping.salePrice);
      var stockRaw = get(raw, mapping.stock);
      var sku = get(raw, mapping.sku);
      var title = get(raw, mapping.title);

      return {
        index: index,
        sku: sku,
        title: title,
        description: get(raw, mapping.description),
        priceRaw: priceRaw,
        price: parsePrice(priceRaw),
        salePriceRaw: salePriceRaw,
        salePrice: parsePrice(salePriceRaw),
        // The price actually charged: the sale price when one is set,
        // otherwise the regular price. Needed because which of the two
        // fields is "always populated" is platform-dependent — Shopify
        // exports typically leave Compare At Price (our "price") blank for
        // non-sale products and always populate Price (our "salePrice"),
        // while WooCommerce is the other way around.
        effectivePriceRaw: salePriceRaw !== '' ? salePriceRaw : priceRaw,
        effectivePrice: salePriceRaw !== '' ? parsePrice(salePriceRaw) : parsePrice(priceRaw),
        imageUrl: get(raw, mapping.imageUrl),
        imageAlt: get(raw, mapping.imageAlt),
        category: get(raw, mapping.category),
        stockRaw: stockRaw,
        stock: stockRaw === '' ? NaN : parseFloat(stockRaw.replace(',', '.')),
        status: get(raw, mapping.status),
        barcode: get(raw, mapping.barcode),
        handle: get(raw, mapping.handle),
        wooParent: get(raw, mapping.wooParent),
        productId: get(raw, mapping.productId),
        // A row with no SKU, no price and no title of its own carries no
        // variant-identifying data — in a real Shopify export that shape is
        // used only to attach an extra product image or an extra option
        // value, never a sellable line on its own. Such rows still
        // contribute their image to the product, but are skipped by every
        // variant-level check (price, SKU, barcode) so they can never cause
        // a false alarm.
        isImageOnlyRow: !sku && priceRaw === '' && salePriceRaw === '' && !title
      };
    });
  }

  // ===== Grouping rows into products =====
  //
  // Priority: Shopify Handle, then a WooCommerce-style parent/variation
  // relationship (a "Parent" column holding the parent row's own SKU),
  // then a PrestaShop-style shared product ID, then plain SKU, and finally
  // (if none of those are mapped or present) the row's own index — which
  // reproduces the old one-row-one-product behaviour for a file that gives
  // us nothing to group on.
  //
  // Assumptions about non-Shopify column names (documented here since there
  // is no one standard export format for either platform):
  //  - WooCommerce: a column literally named "Parent" / "Parent SKU" /
  //    "Variation of" holding the parent product's own SKU on each
  //    variation row, blank on the parent/simple-product row itself.
  //  - PrestaShop: a column literally named "Product ID" / "ID produit" /
  //    "id_product" shared by a base product and its combinations. We do
  //    NOT match a bare "id" or "reference" header — those are common
  //    names for something else (a row ID, or the SKU-equivalent) and
  //    would cause false grouping.
  function groupKeyFor(row, mapped) {
    if (mapped.handle && row.handle) return 'h:' + row.handle.toLowerCase().trim();
    if (mapped.wooParent) {
      // A variation row carries the parent's own SKU in the Parent column;
      // the parent/simple-product row itself leaves Parent blank and is
      // identified by its own SKU instead. Anchoring both on the SAME
      // value (the parent's SKU) is what makes them group together —
      // using row.wooParent only on variation rows and row.sku only on the
      // parent row would give them two different, never-matching keys.
      var anchor = row.wooParent || row.sku;
      if (anchor) return 'wc:' + anchor.toLowerCase().trim();
    }
    if (mapped.productId && row.productId) return 'ps:' + row.productId.trim();
    if (mapped.sku && row.sku) return 'sku:' + row.sku.toLowerCase().trim();
    return 'row:' + row.index;
  }

  function buildProducts(rows, mapped) {
    var order = [];
    var byKey = {};
    rows.forEach(function (row) {
      var key = groupKeyFor(row, mapped);
      row.groupKey = key;
      if (!byKey[key]) {
        byKey[key] = {
          key: key,
          index: order.length,
          rowIndexes: [],
          variantRowIndexes: [],
          title: '',
          description: '',
          category: '',
          hasImage: false,
          mainImageAlt: ''
        };
        order.push(key);
      }
      var p = byKey[key];
      p.rowIndexes.push(row.index);
      if (!row.isImageOnlyRow) p.variantRowIndexes.push(row.index);
      // Title / description / category come from the first row that has
      // them — blank values on later rows (variants, extra-image rows) are
      // normal and must never overwrite an already-found value.
      if (!p.title && row.title) p.title = row.title;
      if (!p.description && row.description) p.description = row.description;
      if (!p.category && row.category) p.category = row.category;
      if (row.imageUrl && !p.hasImage) {
        p.hasImage = true;
        p.mainImageAlt = row.imageAlt;
      }
    });
    return order.map(function (key) { return byKey[key]; });
  }

  function computeCategoryMedians(rows, mappedAnyPrice, mappedCategory) {
    if (!mappedAnyPrice || !mappedCategory) return {};
    var byCategory = {};
    rows.forEach(function (r) {
      if (!r.category || !isFinite(r.effectivePrice) || r.effectivePrice <= 0) return;
      if (!byCategory[r.category]) byCategory[r.category] = [];
      byCategory[r.category].push(r.effectivePrice);
    });
    var medians = {};
    Object.keys(byCategory).forEach(function (cat) {
      var prices = byCategory[cat];
      if (prices.length >= 5) {
        medians[cat] = global.CatalogueChecker.similarity.median(prices);
      }
    });
    return medians;
  }

  function runChecks(config) {
    var data = config.data;
    var mapping = config.mapping;
    var similarityThreshold = config.similarityThreshold || 90;
    var onProgress = config.onProgress || function () {};
    var onComplete = config.onComplete || function () {};
    var similarity = global.CatalogueChecker.similarity;

    var mapped = {};
    Object.keys(mapping).forEach(function (k) { mapped[k] = !!mapping[k]; });

    var rows = buildNormalizedRows(data, mapping);
    var products = buildProducts(rows, mapped);
    var productByKey = {};
    products.forEach(function (p) { productByKey[p.key] = p; });

    // Blank category/title on a later row of a multi-row product is normal
    // (see buildProducts) — backfill it from the product so that per-row
    // consumers (the category-median price check, display fallbacks) see
    // the product's resolved value instead of an empty string.
    rows.forEach(function (row) {
      var p = productByKey[row.groupKey];
      if (!row.category && p.category) row.category = p.category;
    });

    var mappedAnyPrice = mapped.price || mapped.salePrice;

    // Exact-match duplicate detection now runs over PRODUCTS (title,
    // description) so that two variants of the same product never count as
    // "duplicates" of each other — only two different products can be.
    var titleDupes = mapped.title
      ? similarity.findExactDuplicateGroups(products, function (p) { return p.title; })
      : new Map();

    // SKU duplicates still need to look at individual VARIANT rows (two
    // different products can each have several variants), but a duplicate
    // is only reported when the group spans more than one product — two
    // variants of the SAME product sharing a SKU is a different, narrower
    // problem this check does not cover.
    var skuDupesRaw = mapped.sku
      ? similarity.findExactDuplicateGroups(rows, function (r) { return r.isImageOnlyRow ? '' : r.sku.toLowerCase(); })
      : new Map();
    var skuDupes = new Map();
    var skuGroupsByKey = {};
    skuDupesRaw.forEach(function (info, idx) {
      if (!skuGroupsByKey[info.key]) skuGroupsByKey[info.key] = [];
      skuGroupsByKey[info.key].push(idx);
    });
    Object.keys(skuGroupsByKey).forEach(function (key) {
      var memberIdxs = skuGroupsByKey[key];
      var productKeys = new Set(memberIdxs.map(function (i) { return rows[i].groupKey; }));
      if (productKeys.size < 2) return; // same product, different variants — not this check's concern
      memberIdxs.forEach(function (i) { skuDupes.set(i, { groupSize: memberIdxs.length, key: key }); });
    });

    var categoryMedians = computeCategoryMedians(rows, mappedAnyPrice, mapped.category);

    function distinctGroupCount(dupMap) {
      var keys = new Set();
      dupMap.forEach(function (v) { keys.add(v.key); });
      return keys.size;
    }
    var skuDuplicateGroups = distinctGroupCount(skuDupes);
    var titleDuplicateGroups = distinctGroupCount(titleDupes);

    var findings = [];
    var checkCounts = {};

    function addFinding(row, product, checkId, message, value, groupKey) {
      findings.push({
        rowIndex: row.index,
        productKey: product.key,
        // Table/CSV identifier: prefer the row's own SKU, then the
        // Shopify handle, then the product's title — a blank SKU should
        // never render as a blank identifier.
        sku: row.sku || row.handle || product.title || '',
        title: row.title || product.title || '',
        category: row.category || product.category || '',
        checkId: checkId,
        severity: CHECKS[checkId].severity,
        message: message,
        value: value,
        groupKey: groupKey || null
      });
      checkCounts[checkId] = (checkCounts[checkId] || 0) + 1;
    }

    var categoryTotals = {};
    if (mapped.category) {
      products.forEach(function (p) {
        if (!p.category) return;
        categoryTotals[p.category] = (categoryTotals[p.category] || 0) + 1;
      });
    }

    function processProductLevelChecks(product, descDupResult) {
      var row = rows[product.rowIndexes[0]];

      if (mapped.imageUrl && !product.hasImage) {
        var rowWord = product.rowIndexes.length === 1 ? 'its row' : 'any of its ' + product.rowIndexes.length + ' rows';
        addFinding(row, product, 'missing_image', 'No product image found across ' + rowWord, '');
      }
      if (mapped.imageAlt && product.hasImage && !product.mainImageAlt) {
        addFinding(row, product, 'missing_alt_text', 'Main image has no alt text', '');
      }
      if (mapped.title && !product.title) {
        addFinding(row, product, 'missing_title', 'Title is empty', '');
      }
      if (mapped.title && product.title) {
        if (titleDupes.has(product.index)) {
          var tg = titleDupes.get(product.index);
          var otherCount = tg.groupSize - 1;
          addFinding(row, product, 'duplicate_title',
            'Title matches ' + otherCount + ' other product' + (otherCount === 1 ? '' : 's') + ' exactly',
            product.title, 'title:' + tg.key);
        }
        if (product.title.length > TITLE_TOO_LONG_CHARS) {
          addFinding(row, product, 'title_too_long', 'Title is ' + product.title.length + ' characters (over ' + TITLE_TOO_LONG_CHARS + ')', product.title.length);
        }
        if (product.title.length > TITLE_SEO_TRUNCATE_CHARS) {
          addFinding(row, product, 'title_seo_truncated', 'Title is ' + product.title.length + ' characters (over ' + TITLE_SEO_TRUNCATE_CHARS + ')', product.title.length);
        } else if (product.title.length < TITLE_TOO_SHORT_CHARS) {
          addFinding(row, product, 'title_too_short', 'Title is only ' + product.title.length + ' characters (under ' + TITLE_TOO_SHORT_CHARS + ')', product.title.length);
        }
        if (isShoutyTitle(product.title)) {
          addFinding(row, product, 'shouty_title', 'Title reads as shouty or promotional', product.title);
        }
      }

      if (mapped.description) {
        var wc = similarity.wordCount(product.description);
        if (wc === 0) {
          addFinding(row, product, 'missing_description', 'Description is empty', '');
        } else if (wc <= THIN_DESCRIPTION_HIGH_MAX_WORDS) {
          addFinding(row, product, 'thin_description', 'Description is only ' + wc + ' word' + (wc === 1 ? '' : 's'), wc);
        } else if (wc <= THIN_DESCRIPTION_MEDIUM_MAX_WORDS) {
          addFinding(row, product, 'short_description', 'Description is only ' + wc + ' words', wc);
        }
        if (descDupResult.rowGroups.has(product.index)) {
          var dg = descDupResult.rowGroups.get(product.index);
          var otherDescCount = dg.groupSize - 1;
          addFinding(row, product, 'duplicate_description',
            'Matches ' + otherDescCount + ' other product' + (otherDescCount === 1 ? '' : 's') + ' (group #' + dg.groupId + ', ~' + dg.bestMatchPercent + '% similar)',
            dg.bestMatchPercent + '%', 'desc:' + dg.groupId);
        }
      }

      if (mapped.category && !product.category) {
        addFinding(row, product, 'missing_category', 'Category is empty', '');
      }
    }

    function processVariantLevelChecks(row) {
      if (row.isImageOnlyRow) return;
      var product = productByKey[row.groupKey];

      if (mappedAnyPrice) {
        if (row.effectivePriceRaw === '' || !isFinite(row.effectivePrice) || row.effectivePrice <= 0) {
          addFinding(row, product, 'invalid_price', 'Price is missing, zero, negative or not a number', row.effectivePriceRaw);
        }
      }

      if (mapped.price && mapped.salePrice && row.salePriceRaw !== '' && isFinite(row.salePrice) && isFinite(row.price) && row.price > 0) {
        if (row.salePrice > row.price) {
          addFinding(row, product, 'inverted_sale_price',
            'Sale price (' + row.salePriceRaw + ') is higher than regular price (' + row.priceRaw + ')', row.salePriceRaw);
        } else if (row.salePrice === row.price) {
          addFinding(row, product, 'compare_at_not_higher',
            'Sale price (' + row.salePriceRaw + ') equals regular price (' + row.priceRaw + ') — no actual discount', row.salePriceRaw);
        }
      }

      if (mapped.price || mapped.salePrice) {
        var messyPrice = isMessyPriceFormat(row.priceRaw) ? row.priceRaw : (isMessyPriceFormat(row.salePriceRaw) ? row.salePriceRaw : null);
        if (messyPrice !== null) {
          addFinding(row, product, 'price_format_invalid',
            'Price "' + messyPrice + '" uses a currency symbol, thousands separator or decimal comma that will likely break a plain CSV import', messyPrice);
        }
      }

      if (mapped.sku) {
        if (!row.sku) {
          addFinding(row, product, 'missing_sku', 'SKU is empty', '');
        } else if (skuDupes.has(row.index)) {
          var skuGroup = skuDupes.get(row.index);
          addFinding(row, product, 'duplicate_sku', 'SKU "' + row.sku + '" is used by ' + skuGroup.groupSize + ' products', row.sku, 'sku:' + skuGroup.key);
        }
      }

      if (mapped.barcode) {
        if (!row.barcode) {
          addFinding(row, product, 'missing_barcode', 'Barcode/GTIN is empty', '');
        } else {
          var digitsOnly = /^[0-9]+$/.test(row.barcode);
          if (!digitsOnly || VALID_BARCODE_LENGTHS.indexOf(row.barcode.length) === -1) {
            addFinding(row, product, 'invalid_barcode', 'Barcode "' + row.barcode + '" is not plain digits of length 8, 12, 13 or 14', row.barcode);
          } else if (!gtinCheckDigitValid(row.barcode)) {
            addFinding(row, product, 'gtin_checksum_invalid', 'Barcode "' + row.barcode + '" has the right shape but an invalid check digit', row.barcode);
          }
        }
      }

      if (mappedAnyPrice && mapped.category && row.category && isFinite(row.effectivePrice) && row.effectivePrice > 0 && categoryMedians[row.category] != null) {
        var med = categoryMedians[row.category];
        var ratio = row.effectivePrice / med;
        if (ratio >= 4 || ratio <= 0.25) {
          var comparison = ratio >= 1
            ? ratio.toFixed(1) + 'x higher than'
            : (1 / ratio).toFixed(1) + 'x lower than';
          addFinding(row, product, 'suspicious_price', 'Price ' + row.effectivePriceRaw + ' is ' + comparison + ' the category median (' + med.toFixed(2) + ')', row.effectivePriceRaw);
        }
      }

      if (mappedAnyPrice && isFinite(row.effectivePrice) && row.effectivePrice > 0) {
        var cents = Math.round((row.effectivePrice - Math.floor(row.effectivePrice)) * 100);
        if (ACCEPTED_PRICE_ENDING_CENTS.indexOf(cents) === -1) {
          addFinding(row, product, 'unrounded_price', 'Price ends in .' + (cents < 10 ? '0' + cents : cents), row.effectivePriceRaw);
        }
      }

      if (mapped.status && mapped.stock) {
        if (isActiveStatus(row.status) && isFinite(row.stock) && row.stock === 0) {
          addFinding(row, product, 'active_out_of_stock', 'Status is "' + row.status + '" with 0 units in stock', 0);
        }
      }
    }

    function finish(descDupResult) {
      var pi = 0;
      var productChunk = 2000;
      function productStep() {
        var end = Math.min(pi + productChunk, products.length);
        for (; pi < end; pi++) processProductLevelChecks(products[pi], descDupResult);
        onProgress(0.4 + 0.3 * (products.length ? pi / products.length : 1));
        if (pi < products.length) {
          setTimeout(productStep, 0);
        } else {
          var ri = 0;
          var rowChunk = 2000;
          function rowStep() {
            var rend = Math.min(ri + rowChunk, rows.length);
            for (; ri < rend; ri++) processVariantLevelChecks(rows[ri]);
            onProgress(0.7 + 0.3 * (rows.length ? ri / rows.length : 1));
            if (ri < rows.length) {
              setTimeout(rowStep, 0);
            } else {
              var checkProductCounts = {};
              var seenForCheck = {};
              findings.forEach(function (f) {
                var k = f.checkId + '::' + f.productKey;
                if (seenForCheck[k]) return;
                seenForCheck[k] = true;
                checkProductCounts[f.checkId] = (checkProductCounts[f.checkId] || 0) + 1;
              });
              onComplete({
                findings: findings,
                checkCounts: checkCounts,
                checkProductCounts: checkProductCounts,
                totalProducts: products.length,
                totalRows: rows.length,
                descriptionDuplicateGroups: descDupResult.groupCount,
                skuDuplicateGroups: skuDuplicateGroups,
                titleDuplicateGroups: titleDuplicateGroups,
                categoryTotals: categoryTotals
              });
            }
          }
          rowStep();
        }
      }
      productStep();
    }

    if (mapped.description) {
      similarity.findDuplicateDescriptionGroupsAsync(
        products,
        similarityThreshold,
        function (fraction) { onProgress(0.4 * fraction); },
        function (result) { finish(result); }
      );
    } else {
      onProgress(0.4);
      finish({ rowGroups: new Map(), groupCount: 0 });
    }
  }

  // Sets of distinct PRODUCTS (not rows, not raw findings) affected per
  // severity. A product with several findings of the same severity still
  // counts once here. This is the one definition of "affected" the whole
  // app uses — tiles, "Where to start", the category breakdown and the
  // health score all read from the same sets, so they can never disagree.
  function affectedSets(findings) {
    var sets = {};
    SEVERITY_ORDER.forEach(function (sev) { sets[sev] = new Set(); });
    findings.forEach(function (f) { sets[f.severity].add(f.productKey); });
    return sets;
  }

  // Weighted by how much of the catalogue each severity touches, not raw
  // finding counts — a catalogue where every product has one medium issue
  // is healthier than one where a third of products have a critical issue.
  // Same file, same findings, always the same score (no randomness, no
  // hidden state) — the bands are deliberately simple: 80+ healthy, 50-79
  // needs attention, under 50 critical.
  function computeHealthScore(sets, total) {
    if (!total) return { score: 100, band: 'good' };
    var penalty = 0;
    SEVERITY_ORDER.forEach(function (sev) {
      penalty += (sets[sev].size / total) * SCORE_WEIGHTS[sev];
    });
    penalty = Math.min(100, penalty);
    var score = Math.round(100 - penalty);
    var band = score >= 80 ? 'good' : score >= 50 ? 'caution' : 'poor';
    return { score: score, band: band };
  }

  global.CatalogueChecker = global.CatalogueChecker || {};
  global.CatalogueChecker.CHECKS = CHECKS;
  global.CatalogueChecker.SEVERITY_ORDER = SEVERITY_ORDER;
  global.CatalogueChecker.SEVERITY_WEIGHT = SEVERITY_WEIGHT;
  global.CatalogueChecker.SCORE_WEIGHTS = SCORE_WEIGHTS;
  global.CatalogueChecker.THIN_DESCRIPTION_HIGH_MAX_WORDS = THIN_DESCRIPTION_HIGH_MAX_WORDS;
  global.CatalogueChecker.THIN_DESCRIPTION_MEDIUM_MAX_WORDS = THIN_DESCRIPTION_MEDIUM_MAX_WORDS;
  global.CatalogueChecker.TITLE_TOO_SHORT_CHARS = TITLE_TOO_SHORT_CHARS;
  global.CatalogueChecker.TITLE_SEO_TRUNCATE_CHARS = TITLE_SEO_TRUNCATE_CHARS;
  global.CatalogueChecker.TITLE_TOO_LONG_CHARS = TITLE_TOO_LONG_CHARS;
  global.CatalogueChecker.ACCEPTED_PRICE_ENDING_CENTS = ACCEPTED_PRICE_ENDING_CENTS;
  global.CatalogueChecker.VALID_BARCODE_LENGTHS = VALID_BARCODE_LENGTHS;
  global.CatalogueChecker.parsePrice = parsePrice;
  global.CatalogueChecker.isMessyPriceFormat = isMessyPriceFormat;
  global.CatalogueChecker.isShoutyTitle = isShoutyTitle;
  global.CatalogueChecker.gtinCheckDigitValid = gtinCheckDigitValid;
  global.CatalogueChecker.groupKeyFor = groupKeyFor;
  global.CatalogueChecker.affectedSets = affectedSets;
  global.CatalogueChecker.computeHealthScore = computeHealthScore;
  global.CatalogueChecker.buildNormalizedRows = buildNormalizedRows;
  global.CatalogueChecker.buildProducts = buildProducts;
  global.CatalogueChecker.runChecks = runChecks;
})(window);
