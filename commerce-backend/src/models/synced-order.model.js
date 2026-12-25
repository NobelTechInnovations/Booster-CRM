import mongoose from "mongoose";

const syncedOrderSchema = new mongoose.Schema(
  {
    companyId: { type: mongoose.Schema.Types.Mixed, ref: "Company", required: true, index: true },
    // Optional: historical/manually-imported orders (see "historical" provider values
    // below) aren't tied to a live-connected Channel document, so this can be blank.
    channelId: { type: mongoose.Schema.Types.Mixed, ref: "Channel", index: true },
    provider: {
      type: String,
      enum: ["shopify", "amazon", "oyklane", "local", "website", "flipkart", "shopdeck"],
      required: true,
      index: true,
    },
    shop:      { type: String, required: true, index: true },

    // Shopify identifiers
    externalId:  { type: String, required: true },
    name:        String,    // e.g. "#1234"
    orderNumber: Number,

    // Customer
    email:              String,
    phone:              String,
    customerExternalId: String,
    customerName:       String,

    // Status
    financialStatus:   String,
    fulfillmentStatus: String,

    // Notes & meta
    note: String,
    tags: [String],

    // Financials
    currency:            String,
    totalPrice:          { type: Number, default: 0 },
    subtotalPrice:       { type: Number, default: 0 },
    totalTax:            { type: Number, default: 0 },
    totalDiscounts:      { type: Number, default: 0 },
    // What the CUSTOMER paid for shipping at checkout (Shopify's
    // total_shipping_price_set / shipping_lines) — distinct from
    // shippingCost below, which is what WE pay the courier. Left
    // unset (undefined) rather than defaulted to 0 so order.repo.js's
    // publicSyncedRecord() knows to derive it from `raw` for orders
    // synced before this field existed, instead of treating a real ₹0
    // the same as "never captured".
    totalShipping:       Number,
    paymentGatewayNames: [String],

    // Manual post-sync adjustments (extra discount given, or an extra
    // shipping/handling/packaging charge added after the order already
    // synced from Shopify/Amazon) — deliberately kept SEPARATE from
    // totalPrice rather than overwriting it: totalPrice stays exactly what
    // the channel reported so re-syncs never silently wipe an adjustment
    // (Shopify's own sync re-writes totalPrice from the live order on every
    // poll/webhook), and every revenue read applies these on top via
    // applyManualAdjustments() in order.repo.js instead. manualNote records
    // why, for the order's own audit trail.
    manualDiscount:      { type: Number, default: 0 },
    manualExtraCharge:   { type: Number, default: 0 },
    manualAdjustmentNote: { type: String, default: "" },

    // Did the customer actually confirm this order (usually via a
    // follow-up WhatsApp/call) before it's picked up for fulfillment?
    // Distinct from omsStatus/fulfillmentStatus — those track shipping
    // progress, this tracks whether the order should even be trusted to
    // start that process. "pending" until someone acts on it.
    confirmationStatus: { type: String, enum: ["pending", "confirmed", "declined"], default: "pending", index: true },
    confirmedAt:         Date,

    // A draft is created entirely in-panel (provider "local") and is never
    // pushed to Shopify — freely editable scratch space for an order that
    // isn't final yet. "Finalize" (finalizeDraftOrder in shopify.service.js)
    // is the only thing that turns it into a real order: it creates the
    // actual order on Shopify and this draft row is deleted once that
    // succeeds, so isDraft:true rows never linger as duplicates of a real
    // synced order. Never true for provider !== "local".
    isDraft: { type: Boolean, default: false, index: true },

    // Store-to-store migration (migration.service.js) — a one-time copy of
    // an order onto a different (newer) Shopify channel for the same
    // company, e.g. replacing an old store with a new one while keeping
    // continuous history. Dual pointer: migratedFromOrderId lives on the
    // COPY and points back at the original; migratedToOrderId lives on the
    // ORIGINAL and points at its copy, set only once the copy actually
    // exists — this is what makes the copy idempotent (an order with
    // migratedToOrderId already set is skipped on a re-run) and is also
    // what isRevenueOrder() checks to stop counting the original's revenue
    // once its copy exists, so the same sale is never counted twice.
    migratedFromOrderId: { type: mongoose.Schema.Types.ObjectId, ref: "SyncedOrder", index: true, sparse: true },
    migratedToOrderId:   { type: mongoose.Schema.Types.ObjectId, ref: "SyncedOrder", sparse: true },
    migratedAt: Date,

    // COD detection
    isCOD:     { type: Boolean, default: false },
    codAmount:  { type: Number, default: 0 },

    // Shopify's own test-order flag (Bogus Gateway / "This is a test order"
    // checkbox) or a manual "test"/"test-order" tag — never real revenue, so
    // every sales/expense total (Dashboard, Finance) excludes these outright.
    isTestOrder: { type: Boolean, default: false, index: true },
    // "Return to Origin" — shipment bounced back to us undelivered. Set two
    // ways: a Shopify order tag containing "rto" (isRtoPayload, re-checked
    // on every webhook resync), or live courier tracking actually reporting
    // an RTO status (tracking-update.job.js's RTO_STATUS_PATTERN, via
    // syncShipmentRtoElsewhere) — the tag alone used to be the only path,
    // so a real RTO the courier reported but nobody tagged in Shopify kept
    // counting as full revenue indefinitely. Treated as a return either
    // way: excluded from revenue (see isRevenueOrder) and GST (see
    // reports.repo.js), and appears in the Refunds/Returns drill-down
    // exactly like a financial-status refund.
    isRTO: { type: Boolean, default: false, index: true },

    // Full shipping address (all fields needed for shipment creation)
    shippingAddress: {
      name:         String,
      address1:     String,
      address2:     String,
      city:         String,
      province:     String,
      provinceCode: String,
      country:      String,
      countryCode:  String,
      zip:          String,
      phone:        String,
    },

    // Line items with full data needed for shipment
    lineItems: [
      {
        externalId:        String,
        productExternalId: String,
        variantExternalId: String,
        title:             String,
        variantTitle:      String,
        sku:               String,
        quantity:          Number,
        price:             Number,
        grams:             Number,   // weight in grams from Shopify
        vendor:            String,
        requiresShipping:  Boolean,
      },
    ],

    // Fulfillment tracking (OMS side)
    omsStatus: {
      type: String,
      enum: ["pending", "awaiting_shipment", "processing", "shipped", "delivered", "cancelled", "returned"],
      default: "pending",
      index: true,
    },
    shippingProvider: String,    // which provider handled this — "manual" for a
                                  // courier booked outside this panel (see
                                  // markOrderShippedManually in fulfillment.service.js)
    shipmentId:       { type: mongoose.Schema.Types.ObjectId, ref: "Shipment" },
    awbCode:          String,
    labelUrl:         String,
    markedFulfilledAt: Date,
    // Set manually (updateOrderDeliveryStatus) when the seller confirms a
    // shipment actually reached the customer — there's no courier
    // integration that tells us this automatically for every provider, so
    // it's a plain manual record, not derived from anything else.
    deliveredAt: Date,
    // Freight cost quoted/selected at ship time (courier rate the user picked in the
    // Ship Order modal) — captured here since it varies per order by destination and
    // weight, so it can't be a fixed per-SKU cost. Used to compute true net margin.
    // Only ever set for orders actually shipped through this panel — orders fulfilled
    // directly on Shopify/another app, or historical imports, have no auto-captured
    // value at all (stays 0) until someone fills it in via shippingCostSource:"manual".
    shippingCost: { type: Number, default: 0 },
    // "auto" = captured from the real courier rate at ship time (shipOrder()).
    // "manual" = typed in directly by the user (finance.repo.js
    // updateOrderShippingCost) — for orders that skipped this panel's ship
    // flow, or to correct an auto-captured value. Shopify's own order-level
    // "shipping charge" (what the CUSTOMER paid) is a different number
    // entirely from what we actually paid the courier, so it's never used
    // here — undefined means nobody has ever set a real figure for this order.
    shippingCostSource: { type: String, enum: ["auto", "manual"] },

    // Amazon's own order number on an order that was imported by hand, set when
    // a sync recognises it.
    channelOrderId: String,
    // What the marketplace charged and paid out for this order (Amazon
    // Finances API). Costs are positive. See utils/amazon-finance.js.
    channelFinance: mongoose.Schema.Types.Mixed,

    // Set once this order's packaging assets (jars/stickers/etc) have been
    // deducted from stock, so shipping the same order twice (a retry, a
    // re-sync) never double-counts the consumption. Never set for orders
    // that existed before this feature shipped — see deductAssetsForOrder().
    assetsDeducted: { type: Boolean, default: false },

    // Tracking pulled from Shopify's fulfillments (admin-side or another channel/app)
    trackingNumber:  String,
    trackingUrl:     String,
    trackingCompany: String,
    fulfillments: [
      {
        status:          String,
        shipmentStatus:  String,
        trackingNumber:  String,
        trackingUrl:     String,
        trackingCompany: String,
        createdAt:       Date,
        updatedAt:       Date,
      },
    ],

    // Timestamps from source
    shopifyCreatedAt: Date,
    processedAt:      Date,
    cancelledAt:      Date,

    // Full raw payload from Shopify (kept for debugging/re-mapping)
    raw: mongoose.Schema.Types.Mixed,

    // A record of every time this order's computed *stage* (see
    // utils/order-stage.js's computeOrderStage — the one plain-English
    // "where is this order right now" value the whole UI already shows)
    // actually changed, not a log of every field write. Appended by the
    // two real choke points every status-relevant update goes through —
    // updateOrderOmsStatus (our own app actions: ship, deliver, cancel,
    // RTO-via-tracking, refund/cancel webhooks) and upsertSingleOrder (a
    // raw Shopify/Amazon webhook resync, e.g. a merchant cancelling
    // directly in Shopify or an RTO tag showing up) — so this stays
    // accurate regardless of which path actually caused the change.
    statusHistory: [
      {
        stage: { type: String, required: true }, // one of ORDER_STAGES' keys
        label: { type: String, required: true }, // human label at the time, so a later ORDER_STAGES rename doesn't rewrite history
        note:  { type: String, trim: true },
        at:    { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true },
);

syncedOrderSchema.index({ companyId: 1, channelId: 1, externalId: 1 }, { unique: true });
syncedOrderSchema.index({ companyId: 1, shopifyCreatedAt: -1 });
syncedOrderSchema.index({ companyId: 1, omsStatus: 1 });
syncedOrderSchema.index({ companyId: 1, fulfillmentStatus: 1 });
syncedOrderSchema.index({ companyId: 1, financialStatus: 1 });

export const SyncedOrder = mongoose.model("SyncedOrder", syncedOrderSchema);
