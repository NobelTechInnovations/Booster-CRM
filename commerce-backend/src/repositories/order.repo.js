import mongoose from "mongoose";
import { isMongoConnected } from "../config/database.js";
import { Channel } from "../models/channel.model.js";
import { SyncedOrder } from "../models/synced-order.model.js";
import { SyncedProduct } from "../models/synced-product.model.js";
import { SyncedCustomer } from "../models/synced-customer.model.js";
import { ProductMapping } from "../models/product-mapping.model.js";
import { memory, id, clone, now, toDate, toNumber, fullName } from "./memory-store.js";
import { listSkuCosts } from "./sku-cost.repo.js";
import { listAssetMappings, listAssets } from "./asset.repo.js";
import { parseUtmFromOrder } from "../utils/utm.js";
import { computeOrderStage, orderStageLabel } from "../utils/order-stage.js";
import { amazonTransactionOrderId, compactAmazonTransaction, isRefundedByChannel, orderChannelFees, orderShippingCost, summarizeAmazonFinance } from "../utils/amazon-finance.js";

// companyId is stored as Schema.Types.Mixed across these models, so the same id
// can end up saved as a string or an ObjectId depending on the write path — a
// bare equality filter only catches whichever form it happens to be. Most
// query functions in this file already guard against this inline; this was
// the one shared, reusable version, added after getSavedCommerceData (the
// function every Dashboard number is built from) was found still doing a
// bare-equality match and silently returning zero orders/products/customers/
// channels for any company whose companyId happens to be stored as a real
// ObjectId rather than a string.
function mixedIdFilter(idValue) {
  const str = String(idValue || "");
  return mongoose.Types.ObjectId.isValid(str) ? { $in: [str, new mongoose.Types.ObjectId(str)] } : str;
}

// ─── Normalizers ─────────────────────────────────────────────────────────────

// A real online payment gateway name — if one of these actually processed the
// order, money was genuinely collected online, regardless of what else is on
// the order (a leftover "cod" tag from the checkout-method step, a
// COD-conversion app like Fastrr, etc).
const REAL_PAYMENT_GATEWAYS = ["cashfree", "payu", "razorpay", "instamojo", "ccavenue", "paytm", "phonepe", "gpay", "upi", "card", "net banking", "netbanking", "wallet", "stripe"];

function isCodPayment(order) {
  const paymentGatewayNames = (order.payment_gateway_names || []).map((name) => String(name).toLowerCase());
  const tagsLower = String(order.tags || "").toLowerCase();

  const hasRealGateway = paymentGatewayNames.some((name) => REAL_PAYMENT_GATEWAYS.some((g) => name.includes(g)));
  const isPaidStatus = ["paid", "partially_paid", "refunded", "partially_refunded", "voided"].includes(order.financial_status);

  // Paid status + an actual payment gateway (Cashfree, PayU, ...) together
  // mean money was genuinely collected online — this is the one combination
  // that reliably means prepaid. Paid status alone is NOT enough: several
  // real orders here show financial_status "paid" with gateway "Cash on
  // Delivery (COD)" or "manual" and an explicit "✅ COD-Verified" tag — these
  // are genuinely COD, just marked "paid" for an internal workflow reason
  // unrelated to cash actually changing hands, so blindly trusting
  // financial_status alone was wrong and got reverted.
  if (isPaidStatus && hasRealGateway) return false;

  // COD-verification apps (Fastrr, Cashfree's own COD product) tag orders
  // this explicitly — trust it outright over everything else.
  const explicitCodTag = /cod[\s-]?(verified|pending)|cashfree\s*-\s*cod/.test(tagsLower);
  if (explicitCodTag) return true;

  const gatewayCodMatch = paymentGatewayNames.some((name) => name.includes("cod") || name.includes("cash") || name.includes("manual"));
  const isPending = order.financial_status === "pending";
  const tagCod = tagsLower.includes("cod");

  return gatewayCodMatch || isPending || tagCod;
}

// Shopify's own test-order flag (raw.test:true, set by the Bogus Gateway /
// "This is a test order" checkout) or a manual "test"/"test-order" tag.
// Either way this never represents real revenue or cost.
export function isTestOrderPayload(order) {
  if (order.test === true) return true;
  return String(order.tags || "").toLowerCase().split(",").some((t) => t.trim().includes("test"));
}

// Courier/3PL RTO ("Return to Origin") tag — shipment bounced back to us
// undelivered. Matches "rto", "rto_initiated", "rto-initiated" etc.
export function isRtoPayload(order) {
  return String(order.tags || "").toLowerCase().split(",").some((t) => /rto/.test(t.trim()));
}

export function normalizeOrder({ companyId, channelId, provider, shop, order }) {
  const customer        = order.customer || {};
  const shippingAddress = order.shipping_address || {};
  const customerName    = fullName(customer.first_name, customer.last_name) || shippingAddress.name || order.email || "Guest customer";
  const paymentGatewayNames = order.payment_gateway_names || [];
  const cod = isCodPayment(order);
  const totalPrice = toNumber(order.total_price);

  return {
    companyId,
    channelId,
    provider,
    shop,
    externalId:         String(order.id),
    name:               order.name,
    orderNumber:        order.order_number,
    email:              order.email || customer.email,
    phone:              order.phone || customer.phone || shippingAddress.phone,
    customerExternalId: customer.id ? String(customer.id) : undefined,
    customerName,
    financialStatus:    order.financial_status,
    fulfillmentStatus:  order.fulfillment_status || "unfulfilled",
    note:               order.note,
    tags: String(order.tags || "").split(",").map((tag) => tag.trim()).filter(Boolean),
    currency:           order.currency || order.presentment_currency,
    totalPrice,
    subtotalPrice:      toNumber(order.subtotal_price),
    totalTax:           toNumber(order.total_tax),
    // Some orders (e.g. converted from a draft order — seen on real data as
    // source_name:"shopify_draft_order") don't carry a top-level
    // total_discounts field at all, even when a real discount was applied —
    // it showed as undefined while line_items[].total_discount correctly
    // had the real per-item amount ("99.00" on a fully-discounted line).
    // Fall back to summing line-item discounts when the order-level field
    // is genuinely absent, so a real discount doesn't silently show as ₹0.
    totalDiscounts: order.total_discounts !== undefined
      ? toNumber(order.total_discounts)
      : (order.line_items || []).reduce((sum, item) => sum + (toNumber(item.total_discount) || 0), 0),
    // What the customer paid for shipping — see totalShipping's schema
    // comment. Prefer the modern money-set field; fall back to summing
    // shipping_lines for older orders/API versions that only carry that.
    totalShipping: order.total_shipping_price_set?.shop_money?.amount !== undefined
      ? toNumber(order.total_shipping_price_set.shop_money.amount)
      : (order.shipping_lines || []).reduce((sum, line) => sum + (toNumber(line.price) || 0), 0),
    paymentGatewayNames,
    isCOD:     cod,
    codAmount:  cod ? totalPrice : 0,
    isTestOrder: isTestOrderPayload(order),
    isRTO:       isRtoPayload(order),
    shippingAddress: {
      name:         shippingAddress.name,
      address1:     shippingAddress.address1,
      address2:     shippingAddress.address2,
      city:         shippingAddress.city,
      province:     shippingAddress.province,
      provinceCode: shippingAddress.province_code,
      country:      shippingAddress.country,
      countryCode:  shippingAddress.country_code,
      zip:          shippingAddress.zip,
      phone:        shippingAddress.phone,
    },
    lineItems: (order.line_items || []).map((item) => ({
      externalId:        item.id ? String(item.id) : undefined,
      productExternalId: item.product_id ? String(item.product_id) : undefined,
      variantExternalId: item.variant_id ? String(item.variant_id) : undefined,
      title:             item.title,
      variantTitle:      item.variant_title,
      sku:               item.sku,
      quantity:          item.quantity,
      price:             toNumber(item.price),
      grams:             toNumber(item.grams),
      vendor:            item.vendor,
      requiresShipping:  item.requires_shipping !== false,
    })),
    omsStatus:        "pending",
    shopifyCreatedAt: toDate(order.created_at),
    processedAt:      toDate(order.processed_at),
    cancelledAt:      toDate(order.cancelled_at),
    ...extractShopifyTracking(order),
    raw:              order,
  };
}

// Pulls tracking number/url/courier from Shopify's fulfillments array — covers orders
// fulfilled via the Shopify admin or another channel/app, not just our own ship flow.
function extractShopifyTracking(order) {
  const fulfillments = Array.isArray(order.fulfillments) ? order.fulfillments : [];
  if (!fulfillments.length) return { fulfillments: [] };

  const events = fulfillments.map((f) => ({
    status:          f.status,
    shipmentStatus:  f.shipment_status,
    trackingNumber:  f.tracking_number || (f.tracking_numbers || [])[0],
    trackingUrl:     f.tracking_url || (f.tracking_urls || [])[0],
    trackingCompany: f.tracking_company,
    createdAt:       toDate(f.created_at),
    updatedAt:       toDate(f.updated_at),
  }));

  // Shopify's fulfillments array is append-only — a cancelled fulfillment
  // stays in it forever with status:"cancelled", it doesn't get removed. The
  // most-recent-by-array-position used to be promoted to the top-level
  // trackingNumber/trackingUrl/trackingCompany fields unconditionally, so a
  // cancelled AWB kept showing as if it were live tracking on an order that
  // had gone back to unfulfilled. Only promote the latest fulfillment that
  // isn't itself cancelled — and explicitly null the fields (not just omit
  // them) when none qualifies, so a stale value from a prior sync actually
  // clears instead of lingering forever under $set's partial-update semantics.
  const latestActive = [...events].reverse().find((f) => f.status !== "cancelled");

  return {
    fulfillments:    events,
    trackingNumber:  latestActive?.trackingNumber || null,
    trackingUrl:     latestActive?.trackingUrl || null,
    trackingCompany: latestActive?.trackingCompany || null,
  };
}

function normalizeProduct({ companyId, channelId, provider, shop, product }) {
  const variants = product.variants || [];
  return {
    companyId, channelId, provider, shop,
    externalId:      String(product.id),
    title:           product.title,
    handle:          product.handle,
    status:          product.status,
    vendor:          product.vendor,
    productType:     product.product_type,
    tags:            String(product.tags || "").split(",").map((t) => t.trim()).filter(Boolean),
    imageUrl:        product.image?.src || product.images?.[0]?.src,
    totalInventory:  variants.reduce((total, v) => total + toNumber(v.inventory_quantity), 0),
    variants:        variants.map((v) => ({
      externalId:        v.id ? String(v.id) : undefined,
      title:             v.title,
      sku:               v.sku,
      price:             toNumber(v.price),
      inventoryQuantity: toNumber(v.inventory_quantity),
      barcode:           v.barcode,
    })),
    shopifyCreatedAt: toDate(product.created_at),
    shopifyUpdatedAt: toDate(product.updated_at),
    publishedAt:      toDate(product.published_at),
    raw:              product,
  };
}

function normalizeCustomer({ companyId, channelId, provider, shop, customer }) {
  const defaultAddress = customer.default_address || {};
  const name = fullName(customer.first_name, customer.last_name) || customer.email || customer.phone || "Shopify customer";
  return {
    companyId, channelId, provider, shop,
    externalId: String(customer.id),
    email:      customer.email,
    phone:      customer.phone,
    firstName:  customer.first_name,
    lastName:   customer.last_name,
    name,
    state:      customer.state,
    tags:       String(customer.tags || "").split(",").map((t) => t.trim()).filter(Boolean),
    note:       customer.note,
    ordersCount: toNumber(customer.orders_count),
    totalSpent:  toNumber(customer.total_spent),
    currency:    customer.currency,
    defaultAddress: {
      address1: defaultAddress.address1,
      address2: defaultAddress.address2,
      city:     defaultAddress.city,
      province: defaultAddress.province,
      country:  defaultAddress.country,
      zip:      defaultAddress.zip,
    },
    shopifyCreatedAt: toDate(customer.created_at),
    shopifyUpdatedAt: toDate(customer.updated_at),
    raw: customer,
  };
}

// Amazon normalizers — orders in the SP-API Orders v2026-01-01 shape.
const AMAZON_FULFILLMENT = { SHIPPED: "fulfilled", PARTIALLY_SHIPPED: "partial", CANCELLED: "cancelled" };

// GST, delivery charge and discount inside the order total, where Amazon sent them.
function amazonProceeds(order) {
  const breakdowns = order.proceeds?.breakdowns;
  if (!breakdowns?.length) return {};
  const of = (type) => Math.abs(breakdowns.filter((entry) => entry.type === type).reduce((sum, entry) => sum + toNumber(entry.subtotal?.amount), 0));
  return { totalTax: of("TAX"), totalShipping: of("SHIPPING"), totalDiscounts: of("DISCOUNT") };
}

function normalizeAmazonOrder({ companyId, channelId, shop, order }) {
  const status      = order.fulfillment?.fulfillmentStatus || "";
  const byAmazon    = order.fulfillment?.fulfilledBy === "AMAZON";
  const buyer       = order.buyer || {};
  const address     = order.recipient?.deliveryAddress;
  const total       = order.proceeds?.grandTotal;
  const money       = amazonProceeds(order);
  const purchasedAt = toDate(order.createdTime);
  const isCancelled = status === "CANCELLED";
  // Buyer details stay out of raw: they're kept only in the fields that use them.
  const { buyer: _buyer, recipient: _recipient, ...raw } = order;

  return {
    companyId, channelId, provider: "amazon", shop,
    externalId:         String(order.orderId),
    name:               order.orderId,
    email:              buyer.buyerEmail,
    phone:              address?.phone,
    customerExternalId: buyer.buyerEmail || buyer.buyerName,
    customerName:       buyer.buyerName || address?.name,
    financialStatus:    isCancelled ? "voided" : status.startsWith("PENDING") ? "pending" : "paid",
    fulfillmentStatus:  AMAZON_FULFILLMENT[status] || "unfulfilled",
    tags:               ["Amazon", byAmazon ? "FBA" : "Seller fulfilled"],
    // Amazon leaves the total out of pending and cancelled orders.
    ...(total ? { currency: total.currencyCode, totalPrice: toNumber(total.amount), subtotalPrice: toNumber(total.amount) } : {}),
    ...money,
    // Amazon collects cash on delivery itself, so it is never COD to chase here.
    isCOD:              false,
    codAmount:          0,
    paymentGatewayNames: [...new Set((order.payment?.paymentExecutions || []).map((entry) => entry.paymentMethod).filter(Boolean))],
    lineItems: (order.orderItems || []).map((item) => ({
      externalId:        item.orderItemId,
      productExternalId: item.product?.sellerSku || item.product?.asin,
      variantExternalId: item.product?.sellerSku || item.product?.asin,
      title:             item.product?.title,
      sku:               item.product?.sellerSku,
      quantity:          toNumber(item.quantityOrdered),
      price:             toNumber(item.product?.price?.unitPrice?.amount),
      requiresShipping:  !byAmazon,
    })),
    ...(address ? {
      shippingAddress: {
        name:         address.name,
        address1:     address.addressLine1,
        address2:     [address.addressLine2, address.addressLine3].filter(Boolean).join(", ") || undefined,
        city:         address.city,
        province:     address.stateOrRegion,
        country:      address.countryCode,
        countryCode:  address.countryCode,
        zip:          address.postalCode,
        phone:        address.phone,
      },
    } : {}),
    // Orders Amazon ships itself never wait in our own to-ship list.
    omsStatus:        isCancelled ? "cancelled" : status === "SHIPPED" ? "shipped" : byAmazon ? "processing" : "pending",
    shopifyCreatedAt: purchasedAt,
    processedAt:      purchasedAt,
    ...(isCancelled ? { cancelledAt: toDate(order.lastUpdatedTime) || purchasedAt } : {}),
    raw,
  };
}

// Only buyers Amazon actually identifies become customers. Without the
// buyer-data role every order would otherwise add a nameless one.
function normalizeAmazonCustomer({ companyId, channelId, shop, order }) {
  const buyer      = order.buyer || {};
  const address    = order.recipient?.deliveryAddress || {};
  const externalId = buyer.buyerEmail || buyer.buyerName;
  if (!externalId) return null;
  return {
    companyId, channelId, provider: "amazon", shop,
    externalId: String(externalId),
    email:      buyer.buyerEmail,
    phone:      address.phone,
    name:       buyer.buyerName || address.name || "Amazon customer",
    tags:       ["Amazon"],
    defaultAddress: {
      address1: address.addressLine1,
      address2: address.addressLine2,
      city:     address.city,
      province: address.stateOrRegion,
      country:  address.countryCode,
      zip:      address.postalCode,
    },
    shopifyCreatedAt: toDate(order.createdTime),
    shopifyUpdatedAt: toDate(order.lastUpdatedTime),
  };
}

function normalizeAmazonProduct({ companyId, channelId, shop, listing }) {
  const summary  = listing.summaries?.[0] || {};
  const price    = listing.offers?.[0]?.price?.amount;
  const quantity = toNumber(listing.fbaQuantity ?? listing.fulfillmentAvailability?.[0]?.quantity);
  const sku      = listing.sku;
  const title    = summary.itemName || sku;
  return {
    companyId, channelId, provider: "amazon", shop,
    externalId:  String(sku || ""),
    title,
    handle:      summary.asin,
    status:      (summary.status || []).includes("BUYABLE") ? "active" : "draft",
    productType: summary.productType,
    tags:        [summary.asin, listing.fbaQuantity === undefined ? "" : "FBA"].filter(Boolean),
    imageUrl:    summary.mainImage?.link,
    totalInventory: quantity,
    variants: [{ externalId: String(sku || ""), title, sku, price: toNumber(price), inventoryQuantity: quantity }],
    shopifyCreatedAt: toDate(summary.createdDate),
    shopifyUpdatedAt: toDate(summary.lastUpdatedDate) || new Date(),
    publishedAt:      toDate(summary.createdDate),
    raw:              listing,
  };
}

// ─── Oyklane ─────────────────────────────────────────────────────────────────
// Field names follow https://oyklane.com/developers. Amounts arrive in major
// units (rupees). Only the order shape is fully documented there, so product
// and customer mapping accepts the obvious alternates for each field.

const OYKLANE_FULFILLMENT = { fulfilled: "fulfilled", shipped: "fulfilled", delivered: "fulfilled", partial: "partial", partially_fulfilled: "partial", cancelled: "cancelled" };

function normalizeOyklaneOrder({ companyId, channelId, shop, order }) {
  const customer        = order.customer || {};
  const shippingAddress = order.shipping_address || {};
  const paymentStatus   = String(order.payment_status || "").toLowerCase();
  const fulfillment     = String(order.fulfillment_status || "").toLowerCase();
  const isCOD           = /cod|cash/i.test(String(order.payment_method || ""));
  const totalPrice      = toNumber(order.total);
  const isCancelled     = fulfillment === "cancelled" || paymentStatus === "cancelled" || Boolean(order.cancelled_at);
  const createdAt       = toDate(order.created_at || order.placed_at);

  return {
    companyId, channelId, provider: "oyklane", shop,
    externalId:         String(order.id),
    name:               order.number ? `#${order.number}` : String(order.id),
    orderNumber:        order.number,
    email:              order.email || customer.email,
    phone:              order.phone || shippingAddress.phone,
    customerExternalId: customer.id ? String(customer.id) : order.email || undefined,
    customerName:       customer.name || shippingAddress.name || order.email || "Oyklane customer",
    financialStatus:    paymentStatus === "paid" ? "paid" : paymentStatus === "refunded" ? "refunded" : isCancelled ? "voided" : "pending",
    fulfillmentStatus:  OYKLANE_FULFILLMENT[fulfillment] || "unfulfilled",
    note:               order.note,
    tags:               [order.payment_method, order.gstin ? "GST" : null].filter(Boolean),
    currency:           order.currency || "INR",
    totalPrice,
    subtotalPrice:      toNumber(order.subtotal),
    totalTax:           toNumber(order.tax),
    totalShipping:      toNumber(order.shipping),
    totalDiscounts:     toNumber(order.discount),
    paymentGatewayNames: [order.payment_method].filter(Boolean),
    isCOD,
    codAmount:          isCOD && paymentStatus !== "paid" ? totalPrice : 0,
    shippingAddress: {
      name:     shippingAddress.name,
      address1: shippingAddress.address1,
      address2: shippingAddress.address2,
      city:     shippingAddress.city,
      province: shippingAddress.province,
      country:  shippingAddress.country,
      zip:      shippingAddress.zip,
      phone:    shippingAddress.phone,
    },
    lineItems: (order.line_items || []).map((item) => ({
      externalId:        item.id ? String(item.id) : undefined,
      productExternalId: item.product_id ? String(item.product_id) : undefined,
      variantExternalId: item.variant_id ? String(item.variant_id) : undefined,
      title:             item.title,
      variantTitle:      item.variant_title,
      sku:               item.sku,
      quantity:          toNumber(item.quantity),
      price:             toNumber(item.price),
      requiresShipping:  true,
    })),
    trackingNumber:   order.tracking_number,
    trackingCompany:  order.courier,
    omsStatus:        "pending",
    shopifyCreatedAt: createdAt,
    processedAt:      createdAt,
    cancelledAt:      isCancelled ? toDate(order.cancelled_at || order.updated_at) || createdAt : undefined,
    raw:              order,
  };
}

function normalizeOyklaneProduct({ companyId, channelId, shop, product }) {
  const variants = (product.variants || []).map((variant) => ({
    externalId:        String(variant.id),
    title:             variant.title || product.title,
    sku:               variant.sku || "",
    price:             toNumber(variant.price),
    inventoryQuantity: toNumber(variant.quantity ?? variant.inventory_quantity ?? variant.stock),
  }));
  const image = (product.images || [])[0];
  return {
    companyId, channelId, provider: "oyklane", shop,
    externalId:     String(product.id),
    title:          product.title,
    handle:         product.handle || product.slug,
    status:         product.status,
    vendor:         product.vendor || product.brand,
    productType:    product.product_type || product.category,
    tags:           Array.isArray(product.tags) ? product.tags : String(product.tags || "").split(",").map((t) => t.trim()).filter(Boolean),
    imageUrl:       typeof image === "string" ? image : image?.url || image?.src,
    totalInventory: variants.reduce((sum, v) => sum + toNumber(v.inventoryQuantity), 0),
    variants,
    shopifyCreatedAt: toDate(product.created_at),
    shopifyUpdatedAt: toDate(product.updated_at) || new Date(),
    publishedAt:      toDate(product.published_at || product.created_at),
    raw:              product,
  };
}

function normalizeOyklaneCustomer({ companyId, channelId, shop, customer }) {
  const address = customer.default_address || customer.address || {};
  return {
    companyId, channelId, provider: "oyklane", shop,
    externalId:  String(customer.id),
    email:       customer.email,
    phone:       customer.phone,
    name:        customer.name || customer.email || "Oyklane customer",
    ordersCount: toNumber(customer.orders_count),
    totalSpent:  toNumber(customer.total_spent),
    currency:    customer.currency || "INR",
    defaultAddress: {
      address1: address.address1,
      address2: address.address2,
      city:     address.city,
      province: address.province,
      country:  address.country,
      zip:      address.zip,
    },
    shopifyCreatedAt: toDate(customer.created_at),
    shopifyUpdatedAt: toDate(customer.updated_at),
    raw: customer,
  };
}

export async function saveSyncedOyklaneData({ companyId, channelId, shop, orders = [], products = [], customers = [] }) {
  const normOrders = orders.map((order) => normalizeOyklaneOrder({ companyId, channelId, shop, order }));
  const normProds  = products.map((product) => normalizeOyklaneProduct({ companyId, channelId, shop, product })).filter((p) => p.externalId && p.title);
  const normCusts  = customers.map((customer) => normalizeOyklaneCustomer({ companyId, channelId, shop, customer }));

  if (isMongoConnected()) {
    await Promise.all([
      bulkUpsert(SyncedOrder, normOrders, orderFilter, { preserveOnUpdate: ["omsStatus"] }),
      bulkUpsert(SyncedProduct, normProds, productFilter),
      customerBulkUpsert(normCusts, customerFilter),
    ]);
  } else {
    for (const o of normOrders) memory.orders.set(`${companyId}:${channelId}:${o.externalId}`, clone(o));
    for (const p of normProds)  memory.products.set(`${companyId}:${channelId}:${p.externalId}`, clone(p));
    for (const c of normCusts)  memory.customers.set(`${companyId}:${channelId}:${c.externalId}`, clone(c));
  }

  return { orders: normOrders, products: normProds, customers: normCusts };
}

// ─── Bulk Upsert ─────────────────────────────────────────────────────────────

function recordFilter(r) {
  const compIdStr = String(r.companyId || "");
  const compFilter = mongoose.Types.ObjectId.isValid(compIdStr)
    ? { $in: [compIdStr, new mongoose.Types.ObjectId(compIdStr)] }
    : compIdStr;

  const chanIdStr = r.channelId ? String(r.channelId) : "";
  const chanFilter = chanIdStr && mongoose.Types.ObjectId.isValid(chanIdStr)
    ? { $in: [chanIdStr, new mongoose.Types.ObjectId(chanIdStr)] }
    : chanIdStr ? chanIdStr : { $exists: true };

  return {
    companyId:  compFilter,
    channelId:  chanFilter,
    externalId: String(r.externalId),
  };
}

async function bulkUpsert(model, records, filterForRecord, { preserveOnUpdate = [] } = {}) {
  if (!records.length) return;
  await model.bulkWrite(
    records.map((record) => {
      const updateDoc = { ...record };
      delete updateDoc._id;

      // Fields we own in our own OMS (e.g. omsStatus) should only be set on first
      // insert — a re-sync from Shopify must never stomp on shipped/cancelled state
      // we've already recorded locally.
      const setOnInsert = {};
      for (const field of preserveOnUpdate) {
        if (field in updateDoc) {
          setOnInsert[field] = updateDoc[field];
          delete updateDoc[field];
        }
      }

      const update = { $set: updateDoc };
      if (Object.keys(setOnInsert).length) update.$setOnInsert = setOnInsert;

      return {
        updateOne: { filter: filterForRecord(record), update, upsert: true },
      };
    }),
    { ordered: false },
  );
}

// Customers: never overwrite CRM-only follow-up fields on re-sync
async function customerBulkUpsert(records, filterForRecord) {
  if (!records.length) return;
  const CRM_FIELDS = ["followUps", "followUpStatus", "nextFollowUpAt"];
  await SyncedCustomer.bulkWrite(
    records.map((record) => {
      const updateDoc = { ...record };
      delete updateDoc._id;
      // Remove CRM fields from $set so they are never reset by Shopify sync
      const setOnInsert = {};
      for (const f of CRM_FIELDS) {
        if (f in updateDoc) {
          setOnInsert[f] = updateDoc[f];
          delete updateDoc[f];
        }
      }
      const update = { $set: updateDoc };
      if (Object.keys(setOnInsert).length) update.$setOnInsert = setOnInsert;
      return {
        updateOne: { filter: filterForRecord(record), update, upsert: true },
      };
    }),
    { ordered: false },
  );
}

const orderFilter    = recordFilter;
const productFilter  = recordFilter;
const customerFilter = recordFilter;

// Defense-in-depth: if two documents ever exist for the same (companyId, externalId)
// — e.g. a webhook-created partial record racing a full sync, or any residual data
// from before the Mixed-type companyId/channelId write-filter fix — prefer the one
// with a fuller Shopify payload (note_attributes present, needed for UTM/ad
// attribution) instead of whichever happened to come first in sort order.
function deduplicateRecords(records) {
  const bestByKey = new Map();
  for (const r of records) {
    const key = `${String(r.companyId)}::${String(r.externalId || r.id || r._id)}`;
    const existing = bestByKey.get(key);
    if (!existing) {
      bestByKey.set(key, r);
      continue;
    }
    const existingScore = existing.raw?.note_attributes?.length ? 1 : 0;
    const candidateScore = r.raw?.note_attributes?.length ? 1 : 0;
    if (candidateScore > existingScore) bestByKey.set(key, r);
  }
  return [...bestByKey.values()];
}

// ─── Shopify Sync ─────────────────────────────────────────────────────────────

export async function saveSyncedShopifyData({ companyId, channelId, shop, orders = [], products = [], customers = [] }) {
  const provider    = "shopify";
  const normOrders  = orders.map((o) => normalizeOrder({ companyId, channelId, provider, shop, order: o }));
  const normProds   = products.map((p) => normalizeProduct({ companyId, channelId, provider, shop, product: p }));
  const normCusts   = customers.map((c) => normalizeCustomer({ companyId, channelId, provider, shop, customer: c }));

  if (isMongoConnected()) {
    await Promise.all([
      bulkUpsert(SyncedOrder, normOrders, orderFilter, { preserveOnUpdate: ["omsStatus"] }),
      bulkUpsert(SyncedProduct, normProds, productFilter),
      customerBulkUpsert(normCusts, customerFilter),
    ]);

    const compIdStr = String(companyId);
    const compFilter = mongoose.Types.ObjectId.isValid(compIdStr)
      ? { $in: [compIdStr, new mongoose.Types.ObjectId(compIdStr)] }
      : compIdStr;

    const [dbOrders, dbProducts, dbCustomers] = await Promise.all([
      normOrders.length ? SyncedOrder.find({ companyId: compFilter, externalId: { $in: normOrders.map((o) => o.externalId) } }).lean() : [],
      normProds.length ? SyncedProduct.find({ companyId: compFilter, externalId: { $in: normProds.map((p) => p.externalId) } }).lean() : [],
      normCusts.length ? SyncedCustomer.find({ companyId: compFilter, externalId: { $in: normCusts.map((c) => c.externalId) } }).lean() : [],
    ]);

    return {
      orders: dbOrders.length ? dbOrders : normOrders,
      products: dbProducts.length ? dbProducts : normProds,
      customers: dbCustomers.length ? dbCustomers : normCusts,
    };
  } else {
    for (const o of normOrders)  memory.orders.set(`${companyId}:${channelId}:${o.externalId}`, clone(o));
    for (const p of normProds)   memory.products.set(`${companyId}:${channelId}:${p.externalId}`, clone(p));
    for (const c of normCusts)   memory.customers.set(`${companyId}:${channelId}:${c.externalId}`, clone(c));
  }

  return { orders: normOrders, products: normProds, customers: normCusts };
}

// Every entry in SyncedOrder.statusHistory looks like this — see that
// field's own model comment for why it's keyed on computed *stage*
// (utils/order-stage.js) rather than a raw field name.
function buildStatusHistoryEntry(stage, note) {
  return { stage, label: orderStageLabel(stage), note: note || "", at: new Date() };
}

// Upsert a single order (used by webhook handlers) — also the place a raw
// Shopify/Amazon resync (a merchant cancelling directly in Shopify, an RTO
// tag appearing, a refund recorded on Shopify's side) first becomes
// visible to us, so it's one of the two places (with updateOrderOmsStatus
// below) that appends to statusHistory whenever the order's computed stage
// actually changes.
export async function upsertSingleOrder({ companyId, channelId, provider, shop, order }) {
  const normalized = provider === "shopify"
    ? normalizeOrder({ companyId, channelId, provider, shop, order })
    : provider === "oyklane"
      ? normalizeOyklaneOrder({ companyId, channelId, shop, order })
      : normalizeAmazonOrder({ companyId, channelId, shop, order });

  // omsStatus is owned by our own fulfillment flow (shipped/cancelled/etc) — never
  // let a webhook re-sync stomp on it after the first insert.
  const { omsStatus, ...updateFields } = normalized;

  if (isMongoConnected()) {
    const filter = orderFilter(normalized);
    const before = await SyncedOrder.findOne(filter).select("omsStatus cancelledAt financialStatus isRTO isDraft").lean();
    const beforeStage = before ? computeOrderStage(before) : null;

    const updated = await SyncedOrder.findOneAndUpdate(
      filter,
      { $set: updateFields, $setOnInsert: { omsStatus } },
      { new: true, upsert: true },
    ).lean();

    const afterStage = computeOrderStage(updated);
    if (!before) {
      await SyncedOrder.updateOne({ _id: updated._id }, { $push: { statusHistory: buildStatusHistoryEntry(afterStage, "Order synced") } });
    } else if (afterStage !== beforeStage) {
      await SyncedOrder.updateOne({ _id: updated._id }, { $push: { statusHistory: buildStatusHistoryEntry(afterStage, "") } });
    }
    return updated;
  }

  const key = `${companyId}:${channelId}:${normalized.externalId}`;
  const existing = memory.orders.get(key);
  const beforeStage = existing ? computeOrderStage(existing) : null;
  const stored = existing ? { ...existing, ...updateFields } : { _id: id(), ...normalized, statusHistory: [] };
  const afterStage = computeOrderStage(stored);
  stored.statusHistory = existing?.statusHistory ? [...existing.statusHistory] : [];
  if (!existing || afterStage !== beforeStage) {
    stored.statusHistory.push(buildStatusHistoryEntry(afterStage, existing ? "" : "Order synced"));
  }
  memory.orders.set(key, clone(stored));
  return clone(stored);
}

// Creates an order entirely inside the panel — no Shopify/Amazon channel
// involved (phone/WhatsApp orders, walk-ins, anything not placed through a
// connected sales channel). Lands with omsStatus:"pending", so it shows up in
// the exact same Fulfillment "ready to ship" queue as every synced order —
// the whole ship/track/cancel pipeline downstream is unchanged, this only
// adds a second way to get an order INTO that queue.
//
// isDraft:true relaxes the address requirement below (a draft is explicitly
// scratch space for an order that's still being put together — the PIN code
// might not be known yet) and tags the order number #DR- instead of #LC- so
// it reads as unmistakably provisional. Line items are still required either
// way; an order with nothing in it isn't useful even as a draft.
export async function createLocalOrder({ companyId, customer = {}, shippingAddress = {}, lineItems = [], isCOD = true, note = "", isDraft = false }) {
  const cleanItems = (lineItems || [])
    .filter((item) => item && item.title)
    .map((item) => ({
      title: String(item.title).trim(),
      sku: item.sku || "",
      quantity: Math.max(1, Number(item.quantity) || 1),
      price: Math.max(0, Number(item.price) || 0),
      grams: Number(item.grams) || 0,
      requiresShipping: item.requiresShipping !== false,
    }));

  if (!cleanItems.length) return { error: "At least one line item is required" };
  if (!isDraft && !shippingAddress.zip) return { error: "Shipping address PIN code is required" };

  const totalPrice = cleanItems.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const externalId = `local-${id()}`;
  const shortCode = Date.now().toString(36).toUpperCase().slice(-6);

  const orderDoc = {
    companyId,
    channelId: undefined,
    provider: "local",
    shop: "local",
    externalId,
    name: `${isDraft ? "#DR" : "#LC"}-${shortCode}`,
    email: customer.email || "",
    phone: customer.phone || shippingAddress.phone || "",
    customerName: customer.name || shippingAddress.name || "Customer",
    financialStatus: isCOD ? "pending" : "paid",
    fulfillmentStatus: "unfulfilled",
    note,
    currency: "INR",
    totalPrice,
    subtotalPrice: totalPrice,
    isCOD,
    codAmount: isCOD ? totalPrice : 0,
    isDraft,
    shippingAddress: {
      name: shippingAddress.name || customer.name || "",
      address1: shippingAddress.address1 || "",
      address2: shippingAddress.address2 || "",
      city: shippingAddress.city || "",
      province: shippingAddress.province || "",
      country: shippingAddress.country || "India",
      zip: String(shippingAddress.zip || ""),
      phone: shippingAddress.phone || customer.phone || "",
    },
    lineItems: cleanItems,
    omsStatus: "pending",
    shopifyCreatedAt: new Date(),
    raw: { manualCreate: true },
    tags: [isDraft ? "draft-order" : "local-order"],
  };

  if (isMongoConnected()) {
    const order = await SyncedOrder.create(orderDoc);
    return { order: order.toObject() };
  }

  const stored = { _id: id(), ...orderDoc, createdAt: now(), updatedAt: now() };
  memory.orders.set(`${companyId}:local:${externalId}`, stored);
  return { order: clone(stored) };
}

// Full edit of a draft order's own content (line items, address, note,
// isCOD) — distinct from updateOrderManualAdjustments (which only ever
// layers a discount/extra-charge on top of a committed total): a draft
// hasn't been placed anywhere yet, so its actual contents are still meant
// to change freely up until it's finalized. Only ever allowed while
// isDraft is still true — once finalized the real Shopify order is the
// source of truth and this draft row no longer exists.
export async function updateDraftOrder({ companyId, orderId, customer, shippingAddress, lineItems, isCOD, note }) {
  const order = await getOrderById({ companyId, orderId });
  if (!order) return null;
  if (!order.isDraft) return { error: "This order is no longer a draft" };

  const update = {};
  if (lineItems) {
    const cleanItems = lineItems
      .filter((item) => item && item.title)
      .map((item) => ({
        title: String(item.title).trim(),
        sku: item.sku || "",
        quantity: Math.max(1, Number(item.quantity) || 1),
        price: Math.max(0, Number(item.price) || 0),
        grams: Number(item.grams) || 0,
        requiresShipping: item.requiresShipping !== false,
      }));
    if (!cleanItems.length) return { error: "At least one line item is required" };
    update.lineItems = cleanItems;
    const totalPrice = cleanItems.reduce((sum, item) => sum + item.price * item.quantity, 0);
    update.totalPrice = totalPrice;
    update.subtotalPrice = totalPrice;
  }
  if (shippingAddress) {
    update.shippingAddress = {
      name: shippingAddress.name || order.shippingAddress?.name || "",
      address1: shippingAddress.address1 || "",
      address2: shippingAddress.address2 || "",
      city: shippingAddress.city || "",
      province: shippingAddress.province || "",
      country: shippingAddress.country || "India",
      zip: String(shippingAddress.zip || ""),
      phone: shippingAddress.phone || order.shippingAddress?.phone || "",
    };
  }
  if (customer) {
    if (customer.name) update.customerName = customer.name;
    if (customer.email !== undefined) update.email = customer.email;
    if (customer.phone !== undefined) update.phone = customer.phone;
  }
  if (isCOD !== undefined) {
    const total = update.totalPrice !== undefined ? update.totalPrice : toNumber(order.totalPrice);
    update.isCOD = Boolean(isCOD);
    update.codAmount = update.isCOD ? total : 0;
    update.financialStatus = update.isCOD ? "pending" : "paid";
  }
  if (note !== undefined) update.note = note;

  const updated = await updateOrderOmsStatus({ companyId, shopifyOrderId: order.externalId, update });
  return updated ? finalizeOrder(updated) : null;
}

// Permanently removes a draft order — used once a draft has been finalized
// (superseded by the real, now-synced Shopify order) or when the seller
// just wants to discard one that never went anywhere. Refuses to touch
// anything that isn't a draft, so this can never be used to delete a real
// order's history.
export async function deleteDraftOrder({ companyId, orderId }) {
  const order = await getOrderById({ companyId, orderId });
  if (!order) return { error: "Order not found" };
  if (!order.isDraft) return { error: "Only draft orders can be deleted this way" };

  if (isMongoConnected()) {
    await SyncedOrder.deleteOne({ _id: order._id, companyId });
  } else {
    for (const [key, o] of memory.orders.entries()) {
      if (String(o.companyId) === String(companyId) && String(o._id) === String(order._id)) {
        memory.orders.delete(key);
        break;
      }
    }
  }
  return { success: true };
}

// Plain read counterpart to updateOrderOmsStatus below (same filter logic)
// — for a webhook that needs the order's current state without writing
// anything itself, e.g. refunds/create reading the order's already-synced
// financialStatus rather than guessing it from the refund payload alone.
export async function getOrderByExternalId({ companyId, shopifyOrderId }) {
  if (isMongoConnected()) {
    const compIdStr = String(companyId || "");
    const compFilter = mongoose.Types.ObjectId.isValid(compIdStr)
      ? { $in: [compIdStr, new mongoose.Types.ObjectId(compIdStr)] }
      : compIdStr;
    return SyncedOrder.findOne({ companyId: compFilter, externalId: shopifyOrderId }).lean();
  }
  for (const order of memory.orders.values()) {
    if (String(order.companyId) === String(companyId) && order.externalId === shopifyOrderId) {
      return clone(order);
    }
  }
  return null;
}

// The other of the two statusHistory choke points (with upsertSingleOrder
// above) — every app-driven status change (ship, deliver, cancel, RTO via
// courier tracking, the cancel/refund webhook handlers) goes through here.
export async function updateOrderOmsStatus({ companyId, shopifyOrderId, update }) {
  if (isMongoConnected()) {
    const compIdStr = String(companyId || "");
    const compFilter = mongoose.Types.ObjectId.isValid(compIdStr)
      ? { $in: [compIdStr, new mongoose.Types.ObjectId(compIdStr)] }
      : compIdStr;
    const filter = { companyId: compFilter, externalId: shopifyOrderId };

    const before = await SyncedOrder.findOne(filter).select("omsStatus cancelledAt financialStatus isRTO isDraft").lean();
    const beforeStage = before ? computeOrderStage(before) : null;

    const updated = await SyncedOrder.findOneAndUpdate(filter, { $set: update }, { new: true }).lean();
    if (!updated) return null;

    const afterStage = computeOrderStage(updated);
    if (before && afterStage !== beforeStage) {
      await SyncedOrder.updateOne({ _id: updated._id }, { $push: { statusHistory: buildStatusHistoryEntry(afterStage, "") } });
    }
    return updated;
  }

  for (const order of memory.orders.values()) {
    if (String(order.companyId) === String(companyId) && order.externalId === shopifyOrderId) {
      const beforeStage = computeOrderStage(order);
      Object.assign(order, update, { updatedAt: now() });
      const afterStage = computeOrderStage(order);
      if (afterStage !== beforeStage) {
        order.statusHistory = [...(order.statusHistory || []), buildStatusHistoryEntry(afterStage, "")];
      }
      return clone(order);
    }
  }
  return null;
}

// ─── Amazon Sync ─────────────────────────────────────────────────────────────

const definedOnly = (record) => Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));

// Amazon drops buyer details from older orders and totals from cancelled ones,
// so only what it sent is written: a later sync never blanks what we have.
async function upsertAmazonOrders(records) {
  if (!records.length) return;
  await SyncedOrder.bulkWrite(
    records.map((record) => {
      const { omsStatus, shippingAddress, customerName, ...fields } = record;
      const $set = definedOnly(fields);
      for (const [key, value] of Object.entries(definedOnly(shippingAddress || {}))) $set[`shippingAddress.${key}`] = value;
      if (customerName) $set.customerName = customerName;
      return {
        updateOne: {
          filter: recordFilter(record),
          update: { $set, $setOnInsert: { omsStatus, ...(customerName ? {} : { customerName: "Amazon customer" }) } },
          upsert: true,
        },
      };
    }),
    { ordered: false },
  );

  // Shipped or cancelled on Amazon after it first came in: move it along here
  // too, without touching orders already further ahead in our own flow.
  for (const stage of ["shipped", "cancelled"]) {
    const ids = records.filter((record) => record.omsStatus === stage).map((record) => record.externalId);
    if (!ids.length) continue;
    await SyncedOrder.updateMany(
      { companyId: records[0].companyId, channelId: records[0].channelId, externalId: { $in: ids }, omsStatus: { $in: ["pending", "awaiting_shipment", "processing"] } },
      { $set: { omsStatus: stage } },
    );
  }
}

// Amazon orders this company already has from an import (saved by name, as
// "#123-…"), by Amazon order number.
async function importedAmazonOrders({ companyId, shop, orderIds }) {
  const byId = new Map();
  if (!orderIds.length) return byId;
  const rows = await SyncedOrder.find({
    companyId,
    provider: "amazon",
    shop: { $ne: shop },
    name: { $in: orderIds.flatMap((orderId) => [orderId, `#${orderId}`, `# ${orderId}`]) },
  }).select("name channelId channelOrderId totalPrice totalTax totalShipping").sort({ totalPrice: -1, _id: 1 }).lean();
  for (const row of rows) {
    const orderId = String(row.name).replace(/^#\s*/, "");
    byId.set(orderId, [...(byId.get(orderId) || []), row]);
  }
  return byId;
}

// Ties imported orders to their Amazon order. Only blanks are filled in:
// amounts, items, customer and status stay as they were imported.
async function linkImportedAmazonOrders({ channelId, orders, imported }) {
  const updates = orders.flatMap((order) => {
    const orderId = String(order.orderId);
    const money = amazonProceeds(order);
    return imported.get(orderId).map((row, index) => {
      const $set = {};
      if (!row.channelId) $set.channelId = channelId;
      if (row.channelOrderId !== orderId) $set.channelOrderId = orderId;
      // An order imported as two rows gets its tax and delivery charge once.
      if (!index && !toNumber(row.totalTax) && money.totalTax) $set.totalTax = money.totalTax;
      if (!index && row.totalShipping === undefined && money.totalShipping) $set.totalShipping = money.totalShipping;
      return Object.keys($set).length ? { updateOne: { filter: { _id: row._id }, update: { $set } } } : null;
    }).filter(Boolean);
  });
  if (updates.length) await SyncedOrder.bulkWrite(updates, { ordered: false });
  return orders.length;
}

export async function saveSyncedAmazonData({ companyId, channelId, shop, orders = [], products = [] }) {
  const normProds = products.map((p) => normalizeAmazonProduct({ companyId, channelId, shop, listing: p })).filter((p) => p.externalId && p.title);
  const imported  = isMongoConnected()
    ? await importedAmazonOrders({ companyId, shop, orderIds: orders.map((o) => String(o.orderId)) })
    : new Map();
  const fresh      = orders.filter((o) => !imported.has(String(o.orderId)));
  const linked     = await linkImportedAmazonOrders({ channelId, orders: orders.filter((o) => imported.has(String(o.orderId))), imported });
  const normOrders = fresh.map((o) => normalizeAmazonOrder({ companyId, channelId, shop, order: o }));
  const customers  = new Map(fresh.map((o) => normalizeAmazonCustomer({ companyId, channelId, shop, order: o })).filter(Boolean).map((c) => [c.externalId, definedOnly(c)]));
  const normCusts  = [...customers.values()];

  if (isMongoConnected()) {
    await Promise.all([
      upsertAmazonOrders(normOrders),
      bulkUpsert(SyncedProduct, normProds.map(definedOnly), productFilter),
      customerBulkUpsert(normCusts, customerFilter),
    ]);
  } else {
    for (const o of normOrders) memory.orders.set(`${companyId}:${channelId}:${o.externalId}`, clone(o));
    for (const p of normProds)  memory.products.set(`${companyId}:${channelId}:${p.externalId}`, clone(p));
    for (const c of normCusts)  memory.customers.set(`${companyId}:${channelId}:${c.externalId}`, clone(c));
  }

  return { orders: normOrders, products: normProds, customers: normCusts, linked };
}

// Saves what Amazon charged on each order. Every transaction is kept by its id,
// so reading the same period twice never counts anything twice.
export async function saveAmazonFinances({ companyId, channelId, transactions }) {
  if (!isMongoConnected()) return 0;
  const byOrder = new Map();
  for (const transaction of transactions) {
    const orderId = amazonTransactionOrderId(transaction);
    if (orderId) byOrder.set(orderId, [...(byOrder.get(orderId) || []), compactAmazonTransaction(transaction)]);
  }
  if (!byOrder.size) return 0;

  const orderIds = [...byOrder.keys()];
  const rows = await SyncedOrder.find({
    companyId,
    channelId,
    $or: [{ externalId: { $in: orderIds } }, { channelOrderId: { $in: orderIds } }],
  }).select("externalId channelOrderId totalPrice channelFinance").sort({ totalPrice: -1, _id: 1 }).lean();

  // One Amazon order imported as two rows: its costs go on one of them only.
  const rowFor = new Map();
  for (const row of rows) {
    const orderId = row.channelOrderId || row.externalId;
    const current = rowFor.get(orderId);
    if (!current || (!current.channelFinance && row.channelFinance)) rowFor.set(orderId, row);
  }

  const updates = [...rowFor].map(([orderId, row]) => {
    const kept = new Map((row.channelFinance?.transactions || []).map((entry) => [entry.id, entry]));
    for (const entry of byOrder.get(orderId)) kept.set(entry.id, entry);
    const all = [...kept.values()];
    return { updateOne: { filter: { _id: row._id }, update: { $set: { channelFinance: { ...summarizeAmazonFinance(all), transactions: all, updatedAt: new Date() } } } } };
  });
  if (updates.length) await SyncedOrder.bulkWrite(updates, { ordered: false });
  return updates.length;
}

export async function getOldestChannelOrderDate({ companyId, channelId }) {
  if (!isMongoConnected()) return null;
  const order = await SyncedOrder.findOne({ companyId, channelId, shopifyCreatedAt: { $ne: null } }).sort({ shopifyCreatedAt: 1 }).select("shopifyCreatedAt").lean();
  return order?.shopifyCreatedAt || null;
}

// Syncs only fetch what changed, so totals come from everything saved so far.
export async function getAmazonChannelMetrics({ companyId, channelId }) {
  const mine = (record) => String(record.companyId) === String(companyId) && String(record.channelId) === String(channelId);
  const [orders, productCount, customerCount] = isMongoConnected()
    ? await Promise.all([
        SyncedOrder.find({ companyId, channelId }).select("name totalPrice currency cancelledAt shopifyCreatedAt").sort({ shopifyCreatedAt: -1 }).lean(),
        SyncedProduct.countDocuments({ companyId, channelId }),
        SyncedCustomer.countDocuments({ companyId, channelId }),
      ])
    : [
        [...memory.orders.values()].filter(mine).sort((a, b) => new Date(b.shopifyCreatedAt) - new Date(a.shopifyCreatedAt)),
        [...memory.products.values()].filter(mine).length,
        [...memory.customers.values()].filter(mine).length,
      ];
  return {
    orderCount: orders.length,
    productCount,
    customerCount,
    salesTotal:    orders.reduce((sum, order) => sum + (order.cancelledAt ? 0 : toNumber(order.totalPrice)), 0),
    currency:      orders.find((order) => order.currency)?.currency || "",
    lastOrderName: orders[0]?.name || "",
    lastOrderAt:   orders[0]?.shopifyCreatedAt,
  };
}

// ─── Queries ─────────────────────────────────────────────────────────────────

// Layers manualDiscount/manualExtraCharge on top of the channel-reported
// totalPrice at READ time — never persisted back into totalPrice itself, so
// a Shopify re-sync (which re-writes totalPrice straight from the live
// order on every poll/webhook) can never silently wipe out an adjustment.
// originalTotalPrice is kept on the returned object too, so the UI can show
// "₹499 (adjusted from ₹549)" instead of hiding that a manual edit happened.
function applyManualAdjustments(order) {
  const discount = toNumber(order.manualDiscount);
  const extraCharge = toNumber(order.manualExtraCharge);
  if (!discount && !extraCharge) return order;

  const originalTotalPrice = toNumber(order.totalPrice);
  return {
    ...order,
    originalTotalPrice,
    totalPrice: Math.max(0, originalTotalPrice - discount + extraCharge),
  };
}

// Shared return path for every single-order mutation below (confirmation,
// fulfillment assignment, manual adjustments) — applies the money adjustment
// AND attaches the panel-only stage badge, so the order object handed back
// to the frontend's optimistic update always carries a fresh `.stage`
// instead of the caller's merge silently keeping a stale one.
export function finalizeOrder(order) {
  return { ...applyManualAdjustments(order), stage: computeOrderStage(order) };
}

export async function getSavedCommerceData(companyId) {
  if (isMongoConnected()) {
    const filter = mixedIdFilter(companyId);
    const [orders, products, customers, channels] = await Promise.all([
      SyncedOrder.find({ companyId: filter }).sort({ shopifyCreatedAt: -1 }).limit(5000).lean(),
      SyncedProduct.find({ companyId: filter }).sort({ shopifyUpdatedAt: -1 }).limit(5000).lean(),
      SyncedCustomer.find({ companyId: filter }).sort({ shopifyUpdatedAt: -1 }).limit(5000).lean(),
      Channel.find({ companyId: filter }).sort({ updatedAt: -1 }).lean(),
    ]);
    return {
      orders: deduplicateRecords(orders).map(applyManualAdjustments),
      products: deduplicateRecords(products),
      customers: deduplicateRecords(customers),
      channels,
    };
  }

  const owned = (e) => String(e.companyId) === String(companyId);
  return {
    orders:    deduplicateRecords([...memory.orders.values()].filter(owned).sort((a, b) => new Date(b.shopifyCreatedAt || 0) - new Date(a.shopifyCreatedAt || 0))).map(applyManualAdjustments),
    products:  deduplicateRecords([...memory.products.values()].filter(owned).sort((a, b) => new Date(b.shopifyUpdatedAt || 0) - new Date(a.shopifyUpdatedAt || 0))),
    customers: deduplicateRecords([...memory.customers.values()].filter(owned).sort((a, b) => new Date(b.shopifyUpdatedAt || 0) - new Date(a.shopifyUpdatedAt || 0))),
    channels:  [...memory.channels.values()].filter(owned).map(withoutCredentials),
  };
}

function publicSyncedRecord(record, channels = []) {
  const copy    = clone(record);
  const channel = channels.find((ch) => String(ch._id) === String(copy.channelId));
  copy.id           = copy._id || copy.externalId;
  copy.channelName  = channel?.name || copy.provider;
  copy.channelStatus = channel?.status || "connected";
  copy.channelShop  = channel?.shop || copy.shop;

  // Orders carry their full Shopify payload in `raw` (landing_site,
  // referring_site, note_attributes) — parseUtmFromOrder already derives
  // campaign attribution from it for ad-spend matching, but nothing ever
  // surfaced those fields on the order itself, and `raw` is deleted right
  // below before this goes to the frontend. orders-view.jsx has always
  // read order.utmSource/utmCampaign/order.landingSite expecting them to
  // exist — they never did, so that "which campaign was this order from"
  // card never rendered for any order. Deriving it here (from the same
  // `raw` data attribution already uses) fixes that for every order,
  // historical included, with no backfill needed.
  if (copy.raw && (copy.provider === "shopify" || copy.externalId)) {
    const utm = parseUtmFromOrder(copy);
    copy.utmSource = utm.source || "";
    copy.utmMedium = utm.medium || "";
    copy.utmCampaign = utm.campaign || "";
    copy.utmContent = utm.content || "";
    copy.landingSite = copy.raw?.landing_site || "";
  }

  // What the CUSTOMER was actually charged for shipping at Shopify checkout
  // — never captured into its own field on sync (see totalShipping's schema
  // comment), so it silently disappeared into totalPrice with nothing to
  // show it on the order or its invoice. Same fix as the UTM block above:
  // derive it from the raw payload already stored on every order, at read
  // time, so it appears immediately for existing orders too — no resync or
  // backfill needed. Shopify's modern orders carry total_shipping_price_set;
  // older ones only have shipping_lines, so fall back to summing those.
  if (copy.raw && copy.totalShipping === undefined) {
    const raw = copy.raw;
    const fromSet = Number(raw.total_shipping_price_set?.shop_money?.amount);
    const fromLines = Array.isArray(raw.shipping_lines)
      ? raw.shipping_lines.reduce((sum, line) => sum + (Number(line.price) || 0), 0)
      : 0;
    copy.totalShipping = Number.isFinite(fromSet) && fromSet > 0 ? fromSet : fromLines;
  }

  // Same gap on customers: normalizeCustomer never mapped address1/address2
  // from Shopify's default_address into our own defaultAddress (only
  // city/province/country/zip), even though the schema had fields for them
  // and the full address was sitting right there in raw the whole time — so
  // "Create Order" pre-filled city but left the street address blank for
  // every customer synced before that mapping was added. Same read-time
  // derivation as above, so it's fixed immediately with no resync needed.
  if (copy.raw && copy.defaultAddress && !copy.defaultAddress.address1) {
    const rawAddress = copy.raw.default_address || {};
    if (rawAddress.address1) {
      copy.defaultAddress = { ...copy.defaultAddress, address1: rawAddress.address1, address2: rawAddress.address2 };
    }
  }

  // Panel-only order stage badge — see order-stage.js. Computed at read time
  // (not stored) so it's always in sync with whatever fields actually drove
  // it, with no separate write path to keep consistent or ever go stale.
  copy.stage = isRefundedByChannel(copy) && !copy.cancelledAt ? "refunded" : computeOrderStage(copy);

  if (copy.channelFinance) {
    copy.shippingCost = orderShippingCost(copy);
    delete copy.channelFinance.transactions;
  }
  delete copy.raw;
  return copy.totalPrice !== undefined ? applyManualAdjustments(copy) : copy;
}

function modelForResource(resource) {
  if (resource === "orders")    return SyncedOrder;
  if (resource === "products")  return SyncedProduct;
  if (resource === "customers") return SyncedCustomer;
  return null;
}

function memoryMapForResource(resource) {
  if (resource === "orders")    return memory.orders;
  if (resource === "products")  return memory.products;
  if (resource === "customers") return memory.customers;
  return null;
}

export async function listCommerceRecords({ companyId, resource, page = 1, limit = 200 }) {
  const model     = modelForResource(resource);
  const memoryMap = memoryMapForResource(resource);
  if (!model || !memoryMap) return null;

  if (isMongoConnected()) {
    const [records, channels] = await Promise.all([
      model.find({ companyId })
        // _id keeps the order steady between pages when dates are equal.
        .sort(resource === "orders" ? { shopifyCreatedAt: -1, _id: -1 } : { updatedAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Channel.find({ companyId }).lean(),
    ]);
    return { records: deduplicateRecords(records.map((r) => publicSyncedRecord(r, channels))), hasMore: records.length === limit };
  }

  const channels = [...memory.channels.values()].filter((ch) => String(ch.companyId) === String(companyId));
  return {
    records: deduplicateRecords(
      [...memoryMap.values()]
        .filter((r) => String(r.companyId) === String(companyId))
        .map((r) => publicSyncedRecord(r, channels)),
    ),
    hasMore: false,
  };
}

export async function getCommerceRecordForUpdate({ companyId, resource, recordId }) {
  const model     = modelForResource(resource);
  const memoryMap = memoryMapForResource(resource);
  if (!model || !memoryMap) return null;

  if (isMongoConnected()) {
    const isObjectId = mongoose.Types.ObjectId.isValid(recordId);
    const filter = isObjectId
      ? { $or: [{ _id: recordId }, { externalId: String(recordId) }], companyId }
      : { externalId: String(recordId), companyId };

    const record = await model.findOne(filter).lean();
    if (!record) return null;
    const isChanObjId = mongoose.Types.ObjectId.isValid(record.channelId);
    const chanFilter = isChanObjId
      ? { $or: [{ _id: record.channelId }, { provider: record.provider, companyId }], companyId }
      : { provider: record.provider, companyId };
    const channel = await Channel.findOne(chanFilter).select("+credentials.accessToken").lean();
    if (!channel) return null;
    return { record, channel };
  }

  const record = [...memoryMap.values()].find(
    (e) => (String(e._id) === String(recordId) || String(e.externalId) === String(recordId)) && String(e.companyId) === String(companyId),
  );
  if (!record) return null;
  const channel = memory.channels.get(record.channelId);
  if (!channel || String(channel.companyId) !== String(companyId)) return null;
  return { record: clone(record), channel: clone(channel) };
}

export async function getOrderById({ companyId, orderId }) {
  if (!orderId) return null;

  if (isMongoConnected()) {
    const isObjectId = mongoose.Types.ObjectId.isValid(orderId);
    const filter = isObjectId
      ? { $or: [{ _id: orderId }, { externalId: String(orderId) }], companyId }
      : { externalId: String(orderId), companyId };

    return SyncedOrder.findOne(filter).lean();
  }

  return clone(
    [...memory.orders.values()].find(
      (o) => String(o.companyId) === String(companyId) && (String(o._id) === String(orderId) || String(o.externalId) === String(orderId)),
    ) || null,
  );
}

export async function listPendingOrders(companyId, { page = 1, limit = 100 } = {}) {
  if (isMongoConnected()) {
    const orders = await SyncedOrder.find({
      companyId,
      omsStatus: { $in: ["pending", "awaiting_shipment"] },
      cancelledAt: null,
      // Exclude orders that Shopify already marked as fulfilled (e.g. fulfilled via another channel or Shopify admin)
      fulfillmentStatus: { $nin: ["fulfilled", "partial"] },
      // Drafts aren't committed orders yet (never synced to Shopify) — they
      // don't belong in the "ready to ship" queue until finalized.
      isDraft: { $ne: true },
      // Same reasoning as isRevenueOrder() — once this order has been
      // copied to a different Shopify channel (migration.service.js), its
      // copy is the live one; the original shouldn't still show as
      // actionable here too.
      migratedToOrderId: null,
    })
      .sort({ shopifyCreatedAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();
    return { orders: deduplicateRecords(orders), hasMore: orders.length === limit };
  }
  const orders = deduplicateRecords(
    [...memory.orders.values()]
      .filter((o) =>
        String(o.companyId) === String(companyId) &&
        ["pending", "awaiting_shipment"].includes(o.omsStatus) &&
        !o.cancelledAt &&
        !["fulfilled", "partial"].includes(o.fulfillmentStatus) &&
        !o.isDraft &&
        !o.migratedToOrderId,
      )
      .sort((a, b) => new Date(b.shopifyCreatedAt || 0) - new Date(a.shopifyCreatedAt || 0)),
  );
  return { orders, hasMore: false };
}

export async function listFulfilledOrders(companyId, { page = 1, limit = 200 } = {}) {
  if (isMongoConnected()) {
    const orders = await SyncedOrder.find({
      companyId,
      $or: [
        { fulfillmentStatus: { $in: ["fulfilled", "partial"] } },
        { omsStatus: "shipped" },
      ],
    })
      .sort({ shopifyCreatedAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();
    return { orders: deduplicateRecords(orders), hasMore: orders.length === limit };
  }
  const orders = deduplicateRecords(
    [...memory.orders.values()]
      .filter((o) =>
        String(o.companyId) === String(companyId) &&
        (["fulfilled", "partial"].includes(o.fulfillmentStatus) || o.omsStatus === "shipped"),
      )
      .sort((a, b) => new Date(b.shopifyCreatedAt || 0) - new Date(a.shopifyCreatedAt || 0)),
  );
  return { orders, hasMore: false };
}

export async function listActiveShipmentOrders(companyId) {
  if (isMongoConnected()) {
    return SyncedOrder.find({ companyId, omsStatus: "shipped" }).sort({ shopifyCreatedAt: -1 }).limit(500).lean();
  }
  return [...memory.orders.values()]
    .filter((o) => String(o.companyId) === String(companyId) && o.omsStatus === "shipped")
    .sort((a, b) => new Date(b.shopifyCreatedAt || 0) - new Date(a.shopifyCreatedAt || 0));
}

// ─── Dashboard Summary Helper ───────────────────────────────────────────────

function startOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function isSameDate(left, right) {
  return startOfDay(left).getTime() === startOfDay(right).getTime();
}

// Always the full rupee value with 2 decimals, never abbreviated (no k/L) —
// matches the app-wide formatMoney convention in lib/utils.js on the frontend.
function formatMoney(value, currency = "INR") {
  const amount = Number(value) || 0;
  if (currency === "INR") {
    return `₹${amount.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  return `${currency} ${amount.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function dayLabel(date) {
  return new Intl.DateTimeFormat("en-IN", { weekday: "short" }).format(date);
}

// Maps the topbar period selector to a concrete date range. The trend chart /
// channel mix / recent orders sections scope to this range — the Today /
// Yesterday / Monthly KPI cards stay fixed since those are inherently
// period-labeled and shouldn't rename themselves when the selector changes.
function resolvePeriodRange(period, today) {
  const end = new Date(today);
  end.setHours(23, 59, 59, 999);

  if (period === "yesterday") {
    const y = new Date(today);
    y.setDate(y.getDate() - 1);
    const yEnd = new Date(y);
    yEnd.setHours(23, 59, 59, 999);
    return { start: y, end: yEnd };
  }
  if (period === "month") {
    return { start: new Date(today.getFullYear(), today.getMonth(), 1), end };
  }
  if (period === "last90") {
    const start = new Date(today);
    start.setDate(start.getDate() - 89);
    return { start, end };
  }
  if (period === "lifetime") {
    return { start: new Date("2000-01-01"), end };
  }
  // "today" / default
  return { start: today, end };
}

// Real per-order profit — replaces what used to be a flat "totalPrice × 18%"
// guess everywhere it was shown (this dashboard's trend chart and Recent
// Orders table). Cost = each line item's SKU buying price (SkuCost) + its
// mapped packaging cost (Asset unitCost via AssetMapping), both ₹0 until
// actually set — never a guessed percentage. Same "never fabricate" rule
// getMfgCostTotal already follows for Finance.
async function buildOrderCostLookup(companyId) {
  const [skuCosts, assetMappings, assets] = await Promise.all([
    listSkuCosts(companyId),
    listAssetMappings(companyId),
    listAssets(companyId),
  ]);

  // Each SKU carries the current price PLUS a sorted history of past prices.
  // priceAtDate(sku, orderDate) walks that history to find the buying price
  // that was in effect on the order's date — so a price change today doesn't
  // silently rewrite profit on orders that shipped months ago.
  const skuCostMap = new Map(skuCosts.map((c) => [c.sku, c]));

  function priceAtDate(sku, orderDate) {
    const cost = skuCostMap.get(sku);
    if (!cost) return 0;
    const current = toNumber(cost.buyingPrice);
    if (!orderDate || !(cost.priceHistory?.length)) return current;
    // priceHistory entries record the OLD price and when it was replaced.
    // If the order is before the earliest price-change date, use the oldest
    // historical price. Otherwise use current.
    const sorted = [...(cost.priceHistory || [])].sort((a, b) => new Date(a.changedAt) - new Date(b.changedAt));
    const orderTs = new Date(orderDate).getTime();
    for (const entry of sorted) {
      if (orderTs < new Date(entry.changedAt).getTime()) {
        return toNumber(entry.buyingPrice);
      }
    }
    return current;
  }

  const assetCostById = new Map(assets.map((a) => [String(a._id || a.id), toNumber(a.unitCost)]));
  const packagingCostBySku = new Map();
  for (const mapping of assetMappings) {
    const cost = (mapping.consumes || []).reduce(
      (sum, c) => sum + (assetCostById.get(String(c.assetId)) || 0) * toNumber(c.quantity),
      0,
    );
    packagingCostBySku.set(mapping.sku, cost);
  }

  // Keep a current-price map too (used by inventory/costing pages that don't
  // have an order date to anchor to).
  const buyingPriceBySku = new Map(skuCosts.map((c) => [c.sku, toNumber(c.buyingPrice)]));

  return { buyingPriceBySku, packagingCostBySku, priceAtDate };
}

// Cost only counts for line items with a real Shopify SKU — items without
// one (synthetic "novar-..." identifiers used elsewhere for costing) can't
// be matched from an order's own line-item data, same limitation
// getMfgCostTotal already has. Uncosted items contribute ₹0 cost, same as
// there — this can overstate profit for products you haven't priced yet,
// never understate it with a guess.
// orderDate is used for historical buying-price lookup; if omitted the
// current price is used.
function computeOrderCost(order, { buyingPriceBySku, packagingCostBySku, priceAtDate }) {
  const orderDate = order.shopifyCreatedAt || order.createdAt;
  let cost = 0;
  for (const item of order.lineItems || []) {
    if (!item.sku) continue;
    const qty = toNumber(item.quantity) || 1;
    // Use historical price if available, fall back to current-price map.
    const bp = priceAtDate ? priceAtDate(item.sku, orderDate) : (buyingPriceBySku.get(item.sku) || 0);
    const pp = packagingCostBySku.get(item.sku) || 0;
    cost += (bp + pp) * qty;
  }
  return order.provider === "amazon" ? cost + orderShippingCost(order) + orderChannelFees(order) : cost;
}

export async function getDashboardSummary(companyId, { period } = {}) {
  const [{ orders, products, customers, channels }, costLookup] = await Promise.all([
    getSavedCommerceData(companyId),
    buildOrderCostLookup(companyId),
  ]);
  const today = startOfDay(new Date());
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const monthStart = new Date(today.getFullYear(), today.getMonth(), 1);
  const currency = orders.find((order) => order.currency)?.currency || channels.find((channel) => channel.metrics?.currency)?.metrics?.currency || "INR";

  const periodRange = resolvePeriodRange(period, today);
  // Trend chart needs at least a handful of points to be readable — a single-day
  // period (Today/Yesterday) falls back to a 7-day trailing window ending on
  // that day instead of rendering one lonely bar.
  const rangeSpanDays = Math.round((periodRange.end - periodRange.start) / 86400000) + 1;
  const trendStart = rangeSpanDays >= 3
    ? periodRange.start
    : (() => { const d = new Date(periodRange.end); d.setDate(d.getDate() - 6); d.setHours(0, 0, 0, 0); return d; })();
  const trendDays = Math.max(1, Math.round((periodRange.end - trendStart) / 86400000) + 1);

  // Exclude cancelled/voided/refunded/RTO orders and Shopify test orders from
  // revenue — none of these are real sales. getSavedCommerceData deliberately
  // doesn't pre-filter test orders (Orders/Fulfillment still need to show and
  // manage them operationally), so isTestOrder is excluded here explicitly.
  const revenueOrders = orders.filter((o) => isRevenueOrder(o) && !o.isTestOrder);
  const salesTotal = revenueOrders.reduce((total, order) => total + toNumber(order.totalPrice), 0);
  const todaySales = revenueOrders
    .filter((order) => order.shopifyCreatedAt && isSameDate(new Date(order.shopifyCreatedAt), today))
    .reduce((total, order) => total + toNumber(order.totalPrice), 0);
  const yesterdaySales = revenueOrders
    .filter((order) => order.shopifyCreatedAt && isSameDate(new Date(order.shopifyCreatedAt), yesterday))
    .reduce((total, order) => total + toNumber(order.totalPrice), 0);
  const monthlySales = revenueOrders
    .filter((order) => order.shopifyCreatedAt && new Date(order.shopifyCreatedAt) >= monthStart)
    .reduce((total, order) => total + toNumber(order.totalPrice), 0);
  const pendingOrders = orders.filter((order) => order.fulfillmentStatus === "unfulfilled" && !order.cancelledAt && !order.isDraft).length;
  const cancelledOrders = orders.filter((order) => order.cancelledAt || order.financialStatus === "voided").length;
  const deliveredOrders = orders.filter((order) => order.fulfillmentStatus === "fulfilled").length;
  const lowStockProducts = products.filter((product) => toNumber(product.totalInventory) <= 5).length;

  // COD orders still in transit — not yet real revenue (see isRevenueOrder),
  // not yet dropped (not cancelled/RTO'd either). This is money that's
  // "on the way" to becoming a sale, shown separately so it's never
  // confused with confirmed revenue.
  const pendingCodOrdersList = orders.filter((order) => isPendingCodOrder(order) && !order.isTestOrder);
  const pendingCodOrders = pendingCodOrdersList.length;
  const pendingCodAmount = pendingCodOrdersList.reduce((total, order) => total + toNumber(order.totalPrice), 0);

  // Trend chart: daily buckets for shorter windows, weekly buckets once the
  // selected period gets wide (Last 90 Days) so the chart stays readable.
  const useWeeklyBuckets = trendDays > 31;
  const trendBucketCount = useWeeklyBuckets ? Math.ceil(trendDays / 7) : trendDays;
  const salesTrend = [...Array(trendBucketCount)].map((_, index) => {
    const bucketStart = new Date(trendStart);
    bucketStart.setDate(trendStart.getDate() + index * (useWeeklyBuckets ? 7 : 1));
    const bucketEnd = new Date(bucketStart);
    bucketEnd.setDate(bucketStart.getDate() + (useWeeklyBuckets ? 6 : 0));
    bucketEnd.setHours(23, 59, 59, 999);

    // Use revenueOrders so cancelled orders don't skew the chart
    const bucketOrders = revenueOrders.filter((order) => {
      if (!order.shopifyCreatedAt) return false;
      const d = new Date(order.shopifyCreatedAt);
      return d >= bucketStart && d <= bucketEnd;
    });
    const sales = bucketOrders.reduce((total, order) => total + toNumber(order.totalPrice), 0);
    const bucketCost = bucketOrders.reduce((total, order) => total + computeOrderCost(order, costLookup), 0);

    return {
      day: useWeeklyBuckets
        ? new Intl.DateTimeFormat("en-IN", { day: "2-digit", month: "short" }).format(bucketStart)
        : (trendDays <= 7 ? dayLabel(bucketStart) : new Intl.DateTimeFormat("en-IN", { day: "2-digit", month: "short" }).format(bucketStart)),
      sales,
      profit: Math.round(sales - bucketCost),
      orders: bucketOrders.length,
    };
  });

  // Channel mix + recent orders scope to the selected period (defaults to "today").
  const periodOrders = revenueOrders.filter((order) => {
    if (!order.shopifyCreatedAt) return false;
    const d = new Date(order.shopifyCreatedAt);
    return d >= periodRange.start && d <= periodRange.end;
  });

  const salesByChannel = channels.map((channel) => {
    const channelOrders = periodOrders.filter((order) => String(order.channelId) === String(channel._id));
    return {
      name: channel.name || channel.provider,
      value: channelOrders.reduce((total, order) => total + toNumber(order.totalPrice), 0),
    };
  });
  const channelTotal = salesByChannel.reduce((total, item) => total + item.value, 0);
  const channelMix = salesByChannel
    .filter((item) => item.value > 0)
    .map((item) => ({
      name: item.name,
      value: channelTotal ? Math.round((item.value / channelTotal) * 100) : 0,
    }));

  return {
    summary: {
      currency,
      salesTotal,
      todaySales,
      yesterdaySales,
      monthlySales,
      orderCount: orders.length,
      productCount: products.length,
      customerCount: customers.length,
      pendingOrders,
      pendingCodOrders,
      pendingCodAmount,
      deliveredOrders,
      cancelledOrders,
      lowStockProducts,
      connectedChannelCount: channels.filter((channel) => channel.status === "connected").length,
      lastSyncAt: channels
        .map((channel) => channel.sync?.lastSyncAt)
        .filter(Boolean)
        .sort()
        .at(-1),
    },
    kpis: [
      { label: "Today's Sales", value: formatMoney(todaySales, currency), change: `${revenueOrders.filter((order) => order.shopifyCreatedAt && isSameDate(new Date(order.shopifyCreatedAt), today)).length} orders`, tone: "green", info: "Confirmed revenue booked today — prepaid orders as soon as they're placed, COD orders once delivered. Cancelled/RTO'd orders are never counted." },
      { label: "Pending Sales", value: formatMoney(pendingCodAmount, currency), change: `${pendingCodOrders} COD order${pendingCodOrders === 1 ? "" : "s"} in transit`, tone: pendingCodOrders ? "amber" : "green", info: "Value of COD orders that are still on the way — not yet delivered, so not yet counted as revenue. Moves into Sales automatically once each order is marked delivered, or drops off if it's cancelled or returned (RTO)." },
      { label: "Monthly Revenue", value: formatMoney(monthlySales, currency), change: `${revenueOrders.length} paid orders`, tone: "green", info: "Confirmed revenue booked so far this calendar month." },
      { label: "Lifetime Revenue", value: formatMoney(salesTotal, currency), change: `${revenueOrders.length} paid orders all-time`, tone: "indigo", info: "All confirmed revenue since this store connected — excludes cancelled, refunded, RTO'd, and undelivered COD orders." },
      { label: "Yesterday Sales", value: formatMoney(yesterdaySales, currency), change: `${revenueOrders.filter((order) => order.shopifyCreatedAt && isSameDate(new Date(order.shopifyCreatedAt), yesterday)).length} orders`, tone: "blue", info: "Confirmed revenue booked yesterday, for a same-time comparison against today." },
      { label: "Total Orders", value: orders.length.toLocaleString("en-IN"), change: `${pendingOrders} pending`, tone: "blue", info: "Every order ever synced from your connected channels, including cancelled and RTO'd ones." },
      { label: "Avg Order Value", value: formatMoney(revenueOrders.length ? salesTotal / revenueOrders.length : 0, currency), change: "lifetime AOV", tone: "indigo", info: "Lifetime revenue divided by the number of orders that counted toward it." },
      { label: "Pending Orders", value: pendingOrders.toLocaleString("en-IN"), change: pendingOrders ? "needs shipping" : "all clear", tone: pendingOrders ? "amber" : "green", info: "Orders that are still unfulfilled and need to be shipped." },
      { label: "Products", value: products.length.toLocaleString("en-IN"), change: `${lowStockProducts} low stock`, tone: lowStockProducts ? "amber" : "green", info: "Total products synced from your catalog, and how many are running low on stock (5 units or fewer)." },
      { label: "Customers", value: customers.length.toLocaleString("en-IN"), change: `${channels.filter((channel) => channel.status === "connected").length} channels`, tone: "teal", info: "Unique customers synced across every connected sales channel." },
      { label: "Connected Channels", value: channels.filter((channel) => channel.status === "connected").length.toLocaleString("en-IN"), change: `${channels.length} total linked`, tone: "teal", info: "Sales channels (Shopify, Amazon, etc.) currently connected and syncing." },
      { label: "Delivered", value: deliveredOrders.toLocaleString("en-IN"), change: `${orders.length ? Math.round((deliveredOrders / orders.length) * 100) : 0}% fulfilment`, tone: "green", info: "Orders marked fulfilled/delivered, and what share of all orders that represents." },
      { label: "Cancelled", value: cancelledOrders.toLocaleString("en-IN"), change: `${orders.length ? Math.round((cancelledOrders / orders.length) * 100) : 0}% orders`, tone: cancelledOrders ? "rose" : "green", info: "Orders that were cancelled or voided, and what share of all orders that represents." },
    ],
    period: period || "today",
    periodSales: periodOrders.reduce((total, order) => total + toNumber(order.totalPrice), 0),
    periodOrderCount: periodOrders.length,
    salesTrend,
    channelMix: channelMix.length ? channelMix : [{ name: "No synced sales", value: 100 }],
    recentOrders: periodOrders.slice(0, 8).map((order) => ({
      id: order.name || order.externalId,
      customer: order.customerName || "Guest customer",
      channel: channels.find((channel) => String(channel._id) === String(order.channelId))?.name || order.provider,
      status: order.fulfillmentStatus || order.financialStatus || "open",
      payment: order.financialStatus || "unknown",
      courier: order.fulfillmentStatus === "fulfilled" ? "Fulfilled" : "Pending",
      total: formatMoney(order.totalPrice, order.currency || currency),
      profit: formatMoney(toNumber(order.totalPrice) - computeOrderCost(order, costLookup), order.currency || currency),
    })),
    inventory: products.slice(0, 8).map((product) => ({
      sku: product.variants?.find((variant) => variant.sku)?.sku || product.handle || product.externalId,
      product: product.title || "Shopify product",
      available: toNumber(product.totalInventory),
      reserved: 0,
      raw: product.productType || product.vendor || "Shopify",
      alert: toNumber(product.totalInventory) <= 0 ? "Low" : toNumber(product.totalInventory) <= 5 ? "Watch" : "Healthy",
    })),
  };
}

// ─── Sales Analytics (Finance module) ───────────────────────────────────────

function parseDateRange({ from, to }) {
  const end = to ? new Date(to) : new Date();
  end.setHours(23, 59, 59, 999);
  const start = from ? new Date(from) : new Date(end.getFullYear(), end.getMonth(), end.getDate() - 29);
  start.setHours(0, 0, 0, 0);
  return { start, end };
}

export function bucketKey(date, groupBy) {
  const d = new Date(date);
  if (groupBy === "month") {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  }
  if (groupBy === "week") {
    const firstDayOfYear = new Date(d.getFullYear(), 0, 1);
    const pastDays = (d - firstDayOfYear) / 86400000;
    const week = Math.ceil((pastDays + firstDayOfYear.getDay() + 1) / 7);
    return `${d.getFullYear()}-W${String(week).padStart(2, "0")}`;
  }
  return d.toISOString().slice(0, 10);
}

export function bucketLabel(key, groupBy) {
  if (groupBy === "month") {
    const [year, month] = key.split("-");
    return new Intl.DateTimeFormat("en-IN", { month: "short", year: "2-digit" }).format(new Date(Number(year), Number(month) - 1, 1));
  }
  if (groupBy === "week") return key;
  return new Intl.DateTimeFormat("en-IN", { day: "2-digit", month: "short" }).format(new Date(key));
}

// Every Finance function (revenue, shipping cost, refunds, mfg cost, ads
// attribution) is built on this — excluding test orders here means they can
// never leak into any expense/sales total anywhere, without having to
// remember to filter them at each call site.
export async function getOrdersInRange({ companyId, from, to, channelId }) {
  const { start, end } = parseDateRange({ from, to });

  if (isMongoConnected()) {
    const compIdStr = String(companyId);
    const compFilter = mongoose.Types.ObjectId.isValid(compIdStr)
      ? { $in: [compIdStr, new mongoose.Types.ObjectId(compIdStr)] }
      : compIdStr;
    // channelId on SyncedOrder is Mixed (some rows store it as a plain
    // string, some as a real ObjectId — same reason as companyId above),
    // so a bare equality match against a caller-supplied string silently
    // matched nothing for rows stored the other way. Found live via the
    // Reports channel filter returning 0 orders for a channel that very
    // much had some — same $in-both-forms fix used throughout this file
    // and public-tracking.repo.js for the identical field.
    const chanIdStr = channelId ? String(channelId) : "";
    const chanFilter = chanIdStr && mongoose.Types.ObjectId.isValid(chanIdStr)
      ? { $in: [chanIdStr, new mongoose.Types.ObjectId(chanIdStr)] }
      : chanIdStr;
    const filter = {
      companyId: compFilter,
      shopifyCreatedAt: { $gte: start, $lte: end },
      isTestOrder: { $ne: true },
      ...(chanIdStr ? { channelId: chanFilter } : {}),
    };
    const orders = await SyncedOrder.find(filter).sort({ shopifyCreatedAt: 1 }).limit(20000).lean();
    return { orders: deduplicateRecords(orders).map(applyManualAdjustments), start, end };
  }

  const owned = (o) =>
    String(o.companyId) === String(companyId) &&
    o.shopifyCreatedAt &&
    new Date(o.shopifyCreatedAt) >= start &&
    new Date(o.shopifyCreatedAt) <= end &&
    !o.isTestOrder &&
    (!channelId || String(o.channelId) === String(channelId));

  const orders = deduplicateRecords([...memory.orders.values()].filter(owned)).sort(
    (a, b) => new Date(a.shopifyCreatedAt) - new Date(b.shopifyCreatedAt),
  ).map(applyManualAdjustments);

  return { orders, start, end };
}

// An order counts as "clean revenue" only if it wasn't cancelled/voided/
// refunded and isn't a courier RTO ("Return to Origin" — shipment bounced
// back to us undelivered, tagged rto/rto_initiated). RTO is functionally a
// return, so its value is excluded from sales exactly like a refund.
//
// COD is the one case where "not cancelled/RTO'd yet" isn't enough on its
// own: nothing has actually been collected until the courier delivers and
// takes the cash, and every day before that the order can still cancel or
// bounce back as RTO. So a COD order only becomes revenue once it's
// actually delivered — until then it sits in "pending" (see
// isPendingCodOrder below), not sales/GST. A prepaid order already
// captured payment at checkout, so it keeps counting as revenue as soon as
// it's placed, same as before.
export function isRevenueOrder(order) {
  const eligible = !order.cancelledAt
    && order.financialStatus !== "voided"
    && order.financialStatus !== "refunded"
    && !order.isRTO
    && !isRefundedByChannel(order)
    // A draft isn't a committed sale — it's never even reached Shopify —
    // so it can't count toward revenue until it's finalized.
    && !order.isDraft
    // Once an order has been copied to a different (newer) Shopify channel
    // by migration.service.js, its own copy is what counts from then on —
    // this stops the same sale being counted here AND on the copy.
    && !order.migratedToOrderId;

  if (!eligible) return false;
  if (order.isCOD) return order.omsStatus === "delivered";
  return true;
}

// The mirror image of isRevenueOrder for COD orders — still alive (not
// cancelled/RTO'd/refunded/draft) but not yet delivered, so its value sits
// in "pending", waiting to either become real revenue (on delivery) or
// drop out entirely (on cancel/RTO). Used for the dashboard/finance
// "Pending Sales" card — never true for a prepaid order, since prepaid
// revenue is already recognized at order time.
export function isPendingCodOrder(order) {
  return Boolean(order.isCOD)
    && !order.cancelledAt
    && order.financialStatus !== "voided"
    && order.financialStatus !== "refunded"
    && !order.isRTO
    && !order.isDraft
    && !order.migratedToOrderId
    && order.omsStatus !== "delivered";
}

// "Pending Sales" is a snapshot of money currently stuck in transit right
// now — deliberately NOT scoped to whatever date range a page happens to
// have selected (a COD order placed 3 weeks ago that still hasn't been
// delivered is still pending today, even if "Last 30 Days" or "Today" is
// selected). Both the Dashboard and Finance Overview call this same
// function so the figure always matches between them, instead of Finance
// showing a smaller, range-scoped number (only orders PLACED inside the
// selected range) next to Dashboard's real, all-time pending total.
export async function getPendingCodSummary(companyId) {
  const { orders } = await getSavedCommerceData(companyId);
  const pending = orders.filter((order) => isPendingCodOrder(order) && !order.isTestOrder);
  return {
    pendingCodAmount: pending.reduce((sum, order) => sum + toNumber(order.totalPrice), 0),
    pendingCodOrders: pending.length,
  };
}

// Same historical/manually-imported fallback labels as channelReport() in
// reports.repo.js — orders with no live channelId (imported before a
// channel connection existed, or from a provider that's since been
// disconnected) still get a readable label instead of "Unknown".
const CHANNEL_PROVIDER_LABELS = { local: "Local Shop", website: "Website (Historical)", flipkart: "Flipkart", shopdeck: "Shopdeck", amazon: "Amazon", shopify: "Shopify" };

export async function getSalesAnalytics({ companyId, from, to, groupBy = "day", channelId }) {
  const [{ orders, start, end }, channels] = await Promise.all([
    getOrdersInRange({ companyId, from, to, channelId }),
    Channel.find({ companyId }).lean(),
  ]);
  const validOrders = orders.filter(isRevenueOrder);
  const channelNameById = new Map(channels.map((c) => [String(c._id), c.name || c.provider]));

  const currency = orders.find((o) => o.currency)?.currency || "INR";
  const revenue = validOrders.reduce((sum, o) => sum + toNumber(o.totalPrice), 0);
  const orderCount = validOrders.length;
  const aov = orderCount ? revenue / orderCount : 0;

  const buckets = new Map();
  for (const order of validOrders) {
    const key = bucketKey(order.shopifyCreatedAt, groupBy);
    const bucket = buckets.get(key) || { key, revenue: 0, orders: 0 };
    bucket.revenue += toNumber(order.totalPrice);
    bucket.orders += 1;
    buckets.set(key, bucket);
  }

  const trend = [...buckets.values()]
    .sort((a, b) => (a.key > b.key ? 1 : -1))
    .map((bucket) => ({
      period: bucketLabel(bucket.key, groupBy),
      key: bucket.key,
      revenue: Math.round(bucket.revenue),
      orders: bucket.orders,
      aov: bucket.orders ? Math.round(bucket.revenue / bucket.orders) : 0,
    }));

  const productTotals = new Map();
  const channelTotals = new Map();
  // City/state come straight from each order's real shipping address — the
  // same field the courier actually ships to — never inferred/guessed.
  // Grouped case-insensitively since Shopify/Amazon addresses arrive with
  // inconsistent capitalization ("Mumbai" vs "MUMBAI" vs "mumbai").
  const cityTotals = new Map();
  const stateTotals = new Map();
  for (const order of validOrders) {
    for (const item of order.lineItems || []) {
      const key = item.title || item.sku || "Unknown";
      const entry = productTotals.get(key) || { title: key, revenue: 0, quantity: 0 };
      entry.revenue += toNumber(item.price) * toNumber(item.quantity || 1);
      entry.quantity += toNumber(item.quantity || 1);
      productTotals.set(key, entry);
    }

    const channelKey = order.channelId ? String(order.channelId) : `provider:${order.provider}`;
    const channelEntry = channelTotals.get(channelKey) || {
      channelId: order.channelId ? String(order.channelId) : null,
      // channelBreakdown never carried a resolved name before — the frontend
      // had nothing to render but order counts, so "which channel" was
      // never actually visible. Same lookup+fallback pattern as
      // reports.repo.js's channelReport.
      channelName: (order.channelId && channelNameById.get(String(order.channelId))) || CHANNEL_PROVIDER_LABELS[order.provider] || "Unknown",
      revenue: 0,
      orders: 0,
    };
    channelEntry.revenue += toNumber(order.totalPrice);
    channelEntry.orders += 1;
    channelTotals.set(channelKey, channelEntry);

    const addr = order.shippingAddress || {};
    const rawCity = String(addr.city || "").trim();
    const rawState = String(addr.province || "").trim();
    if (rawCity) {
      const cityKey = rawCity.toLowerCase();
      const cityEntry = cityTotals.get(cityKey) || { city: rawCity, province: rawState, revenue: 0, orders: 0 };
      cityEntry.revenue += toNumber(order.totalPrice);
      cityEntry.orders += 1;
      cityTotals.set(cityKey, cityEntry);
    }
    if (rawState) {
      const stateKey = rawState.toLowerCase();
      const stateEntry = stateTotals.get(stateKey) || { province: rawState, revenue: 0, orders: 0 };
      stateEntry.revenue += toNumber(order.totalPrice);
      stateEntry.orders += 1;
      stateTotals.set(stateKey, stateEntry);
    }
  }

  const topProducts = [...productTotals.values()]
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, 10)
    .map((product) => ({ ...product, revenue: Math.round(product.revenue) }));

  const topCities = [...cityTotals.values()]
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, 10)
    .map((c) => ({ ...c, revenue: Math.round(c.revenue) }));

  const topStates = [...stateTotals.values()]
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, 10)
    .map((s) => ({ ...s, revenue: Math.round(s.revenue) }));

  const geoTaggedOrders = validOrders.filter((o) => o.shippingAddress?.city || o.shippingAddress?.province).length;

  return {
    range: { from: start.toISOString(), to: end.toISOString(), groupBy },
    totals: { currency, revenue: Math.round(revenue), orders: orderCount, aov: Math.round(aov) },
    trend,
    topProducts,
    topCities,
    topStates,
    // So the UI can be honest about coverage — e.g. historical-import orders
    // sometimes only captured a state, or neither, and that's not the same
    // as "zero orders from anywhere".
    geoTaggedOrders,
    // `key` is the Map's own grouping key (unique per row, unlike channelId
    // which is null for every provider-fallback row) — the frontend list
    // key needs it since two different providers can both have channelId:null.
    channelBreakdown: [...channelTotals.entries()].map(([key, channel]) => ({ ...channel, key, revenue: Math.round(channel.revenue) })),
  };
}

export async function getSalesTotal({ companyId, from, to }) {
  const { orders } = await getOrdersInRange({ companyId, from, to });
  const validOrders = orders.filter(isRevenueOrder);

  return {
    revenue: validOrders.reduce((sum, o) => sum + toNumber(o.totalPrice), 0),
    orders: validOrders.length,
  };
}

// Real per-order shipping cost only exists for Amazon (fixed at import, from
// what Amazon actually displayed for that order). Shopify shipments go
// through a prepaid courier wallet — the courier deducts per shipment from a
// balance we top up in bulk, so there is no clean per-order figure to trust
// or ask the user to enter one-by-one. Shopify's contribution to shipping
// cost instead comes entirely from Expense{category:"shipping"} rows (the
// wallet recharge amount, logged manually) — summed in finance.repo.js's
// getFinanceSummary alongside this Amazon-only total, never inside it (that
// would double count against expenseTotal, which already includes those
// same Expense rows once).
export async function getShippingCostTotal({ companyId, from, to }) {
  const { orders } = await getOrdersInRange({ companyId, from, to });
  return orders
    .filter((o) => o.provider === "amazon" && (!o.cancelledAt || o.channelFinance))
    .reduce((sum, o) => sum + orderShippingCost(o), 0);
}

// Commission, other marketplace fees and part refunds Amazon took per order.
// Cancelled and refunded orders count too: Amazon can still charge for those.
export async function getChannelFeesTotal({ companyId, from, to }) {
  const { orders } = await getOrdersInRange({ companyId, from, to });
  const charged = orders.filter((o) => o.channelFinance);
  const total = (pick) => charged.reduce((sum, o) => sum + toNumber(pick(o)), 0);
  return {
    fees:        total(orderChannelFees),
    withheld:    total((o) => o.channelFinance.withheld),
    orders:      charged.length,
    amazonOrders: orders.filter((o) => o.provider === "amazon" && !o.cancelledAt).length,
  };
}

// The order rows behind getShippingCostTotal — powers the Finance tab's
// "Shipping Cost" card drilling into an order-wise table. Amazon only (see
// getShippingCostTotal) — Shopify orders aren't listed here since there's no
// real per-order figure to show or correct; their shipping cost is tracked
// as a lump-sum "shipping" Expense (wallet recharge) instead.
export async function listOrdersWithShippingCost({ companyId, from, to }) {
  const { orders } = await getOrdersInRange({ companyId, from, to });
  return orders
    .filter((o) => o.provider === "amazon" && (!o.cancelledAt || o.channelFinance))
    .map(({ raw: _raw, ...o }) => {
      const fromAmazon = o.shippingCostSource !== "manual" && o.channelFinance?.shipping > 0;
      return { ...o, shippingCost: orderShippingCost(o), shippingCostSource: fromAmazon ? "auto" : o.shippingCostSource };
    })
    .sort((a, b) => new Date(b.shopifyCreatedAt) - new Date(a.shopifyCreatedAt));
}

// Manual override/entry for an order's real shipping cost — Amazon only (see
// getShippingCostTotal above for why Shopify orders don't get this).
export async function updateOrderShippingCost({ companyId, orderId, shippingCost }) {
  const order = await getOrderById({ companyId, orderId });
  if (!order) return null;
  if (order.provider !== "amazon") {
    return { error: "Shipping cost is only tracked per-order for Amazon. Log Shopify's courier-wallet recharge as a \"Shipping\" expense instead." };
  }
  return updateOrderOmsStatus({
    companyId,
    shopifyOrderId: order.externalId,
    update: { shippingCost: Math.max(0, toNumber(shippingCost)), shippingCostSource: "manual" },
  });
}

// Manual discount/extra-charge adjustment on any synced order (Shopify,
// Amazon, or manually-created) — unlike shipping cost above, this works for
// every provider, since it's the general "I want to give this customer an
// extra discount" / "add a packaging/handling charge" case, not tied to
// Amazon's per-order shipping fee specifically. Stored separately from
// totalPrice (see applyManualAdjustments) so it survives future re-syncs.
//
// isCOD is optional and edited in the same form — correcting the payment
// mode (a wrongly COD-tagged order, or one placed COD that later paid
// online) usually comes with a matching cost change, e.g. adding/removing
// a COD handling charge. It's our own OMS-owned annotation: for a
// Shopify-synced order this never touches Shopify's own financialStatus
// (that stays exactly what Shopify reports) — it only corrects what our
// own COD/Prepaid filters and codAmount read. codAmount is recomputed off
// the adjusted total (post discount/extra-charge), since that's what the
// customer actually owes on delivery.
export async function updateOrderManualAdjustments({ companyId, orderId, discount, extraCharge, note, isCOD }) {
  const order = await getOrderById({ companyId, orderId });
  if (!order) return null;

  const manualDiscount = Math.max(0, toNumber(discount));
  const manualExtraCharge = Math.max(0, toNumber(extraCharge));
  const update = {
    manualDiscount,
    manualExtraCharge,
    manualAdjustmentNote: String(note || "").slice(0, 500),
  };

  if (isCOD !== undefined) {
    const adjustedTotal = Math.max(0, toNumber(order.totalPrice) - manualDiscount + manualExtraCharge);
    update.isCOD = Boolean(isCOD);
    update.codAmount = update.isCOD ? adjustedTotal : 0;
  }

  const updated = await updateOrderOmsStatus({ companyId, shopifyOrderId: order.externalId, update });
  return updated ? finalizeOrder(updated) : null;
}

// Customer-confirmation gate — set from the order row's Confirm/Decline
// buttons after someone actually reaches the customer (WhatsApp/call) to
// verify the order before it goes to fulfillment. Purely a status flag:
// doesn't block shipOrder() itself, since some sellers ship COD orders
// without ever calling to confirm — it's a visible signal, not a hard gate.
export async function updateOrderConfirmation({ companyId, orderId, status }) {
  if (!["pending", "confirmed", "declined"].includes(status)) {
    return { error: "Invalid confirmation status" };
  }
  const order = await getOrderById({ companyId, orderId });
  if (!order) return null;

  const update = {
    confirmationStatus: status,
    confirmedAt: status === "confirmed" ? new Date() : null,
  };
  const updated = await updateOrderOmsStatus({ companyId, shopifyOrderId: order.externalId, update });
  return updated ? finalizeOrder(updated) : null;
}

// Ops marking an order as picked up for packing/label prep — a middle step
// between "customer confirmed" and "actually shipped", purely a panel-side
// flag the team sets by hand (reuses omsStatus's long-declared but
// previously-unused "processing" value). Never touches Shopify, and only
// applies before the order actually ships — once it's shipped/cancelled/etc
// the stage badge has already moved past this, so toggling it here is a
// no-op error rather than silently rewriting history.
export async function updateOrderFulfillmentAssignment({ companyId, orderId, assigned }) {
  const order = await getOrderById({ companyId, orderId });
  if (!order) return null;
  if (!["pending", "processing"].includes(order.omsStatus)) {
    return { error: "This order has already moved past fulfillment assignment" };
  }

  const update = { omsStatus: assigned ? "processing" : "pending" };
  const updated = await updateOrderOmsStatus({ companyId, shopifyOrderId: order.externalId, update });
  return updated ? finalizeOrder(updated) : null;
}

// Revenue that was refunded/cancelled/returned in this period — kept separate
// from the main revenue total so it can be shown as its own line item. RTO
// ("Return to Origin" — courier-tagged undelivered/bounced-back shipment) is
// included here too: functionally identical to a refund for sales purposes.
export async function getRefundedRevenueTotal({ companyId, from, to }) {
  const { orders } = await getOrdersInRange({ companyId, from, to });
  return orders
    .filter((o) => o.cancelledAt || o.financialStatus === "refunded" || o.financialStatus === "voided" || o.isRTO || isRefundedByChannel(o))
    .reduce((sum, o) => sum + toNumber(o.totalPrice), 0);
}

// The actual order rows behind getRefundedRevenueTotal — powers the
// Finance tab's "Refunded/Returned Revenue" card drilling down into a table
// instead of just showing a bare number.
export async function listRefundedOrders({ companyId, from, to }) {
  const { orders } = await getOrdersInRange({ companyId, from, to });
  return orders
    .filter((o) => o.cancelledAt || o.financialStatus === "refunded" || o.financialStatus === "voided" || o.isRTO || isRefundedByChannel(o))
    .map((o) => ({ ...o, returnReason: o.isRTO ? "rto" : (o.cancelledAt ? "cancelled" : isRefundedByChannel(o) ? "refunded" : o.financialStatus) }))
    .sort((a, b) => new Date(b.cancelledAt || b.shopifyCreatedAt) - new Date(a.cancelledAt || a.shopifyCreatedAt));
}

// Manufacturing/procurement cost of items actually sold in this period, using
// each SKU's buying price from Inventory & Costing. SKUs the user hasn't
// costed yet contribute ₹0 — this number gets more accurate as costs are
// filled in, it never guesses a cost that wasn't explicitly set.
export async function getMfgCostTotal({ companyId, from, to }) {
  const [{ orders }, skuCosts] = await Promise.all([
    getOrdersInRange({ companyId, from, to }),
    listSkuCosts(companyId),
  ]);
  const costBySku = new Map(skuCosts.map((c) => [c.sku, toNumber(c.buyingPrice)]));

  let total = 0;
  let costedUnits = 0;
  let uncostedUnits = 0;
  for (const order of orders) {
    if (order.cancelledAt) continue;
    for (const item of order.lineItems || []) {
      const qty = toNumber(item.quantity) || 1;
      const unitCost = item.sku ? costBySku.get(item.sku) : undefined;
      if (unitCost) {
        total += unitCost * qty;
        costedUnits += qty;
      } else {
        uncostedUnits += qty;
      }
    }
  }
  return { total, costedUnits, uncostedUnits };
}

// ─── Product Mappings ─────────────────────────────────────────────────────────

export async function listProductMappingOptions(companyId) {
  const { records: products } = await listCommerceRecords({ companyId, resource: "products", limit: 5000 });
  return (products || []).flatMap((product) =>
    (product.variants?.length ? product.variants : [{ sku: "", externalId: "", title: "" }]).map((variant) => ({
      provider:      product.provider,
      channelId:     product.channelId,
      channelName:   product.channelName,
      productId:     product.externalId,
      productTitle:  product.title,
      variantId:     variant.externalId,
      variantTitle:  variant.title,
      sku:           variant.sku || "",
      label:         `${product.channelName || product.provider} / ${variant.sku || "No SKU"} / ${product.title}`,
    })),
  );
}

export async function listProductMappings(companyId) {
  if (isMongoConnected()) return ProductMapping.find({ companyId }).sort({ updatedAt: -1 }).lean();
  return [...memory.productMappings.values()].filter((m) => String(m.companyId) === String(companyId)).map(clone);
}

export async function saveProductMapping({ companyId, masterName, mappings }) {
  const cleanedName = String(masterName || "").trim();
  const cleanedMappings = (mappings || [])
    .filter((m) => m?.provider && (m.productId || m.sku))
    .map((m) => ({ provider: m.provider, channelId: m.channelId, productId: m.productId, productTitle: m.productTitle, sku: m.sku }));

  if (!cleanedName) return { error: "Master product name is required" };
  if (cleanedMappings.length < 2) return { error: "Select at least two channel products or SKUs to map" };

  if (isMongoConnected()) {
    const mapping = await ProductMapping.findOneAndUpdate(
      { companyId, masterName: cleanedName },
      { $set: { companyId, masterName: cleanedName, mappings: cleanedMappings } },
      { returnDocument: "after", upsert: true },
    ).lean();
    return { mapping };
  }

  const existing = [...memory.productMappings.values()].find(
    (m) => String(m.companyId) === String(companyId) && m.masterName === cleanedName,
  );
  const mapping = { _id: existing?._id || id(), companyId, masterName: cleanedName, mappings: cleanedMappings, createdAt: existing?.createdAt || now(), updatedAt: now() };
  memory.productMappings.set(mapping._id, mapping);
  return { mapping: clone(mapping) };
}
