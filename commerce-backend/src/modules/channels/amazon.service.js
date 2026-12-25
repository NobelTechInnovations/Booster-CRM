import { URL, URLSearchParams } from "node:url";
import { env } from "../../config/env.js";
import { getChannelForSync, updateChannelSyncState, upsertAmazonChannel } from "../../repositories/channel.repo.js";
import { getAmazonConfig as getSavedAmazonConfig } from "../../repositories/company.repo.js";
import { getAmazonChannelMetrics, saveSyncedAmazonData } from "../../repositories/order.repo.js";
import { fetchWithTimeout } from "../../utils/fetch-with-timeout.js";
import { HttpError } from "../../utils/http-error.js";
import { createOauthState, readOauthState } from "../../utils/oauth-state.js";

const LWA_TOKEN_URL = "https://api.amazon.com/auth/o2/token";
const INDIA = {
  marketplaceId: "A21TJRUUN4KGV",
  sellerCentralUrl: "https://sellercentral.amazon.in",
  spApiEndpoint: "https://sellingpartnerapi-eu.amazon.com",
};
// searchOrders allows a burst of 20 calls and then about one every 3 minutes.
const MAX_ORDER_PAGES = 15;
// How far back a new channel looks for orders (Amazon keeps two years).
const FIRST_SYNC_DAYS = 180;
const DAY_MS = 24 * 60 * 60 * 1000;
// searchListingsItems stops at 1,000 listings (20 per page).
const MAX_LISTING_PAGES = 50;

const amazonCallbackUrl = () => `${env.amazon.appUrl.replace(/\/$/, "")}/api/channels/amazon/callback`;

// A brand's own Amazon app wins; otherwise the shared app from the server env.
async function getAmazonConfig(companyId) {
  const saved = await getSavedAmazonConfig(companyId, { includeSecret: true });
  const app = saved?.clientId
    ? saved
    : {
        applicationId: env.amazon.applicationId,
        clientId: env.amazon.clientId,
        clientSecret: env.amazon.clientSecret,
        draftMode: env.amazon.draftMode,
      };
  return {
    applicationId: app.applicationId,
    clientId: app.clientId,
    clientSecret: app.clientSecret,
    draftMode: app.draftMode !== false,
    marketplaceId: app.marketplaceId || INDIA.marketplaceId,
    sellerCentralUrl: app.sellerCentralUrl || INDIA.sellerCentralUrl,
    spApiEndpoint: app.spApiEndpoint || INDIA.spApiEndpoint,
    syncDays: app.syncDays || 30,
    // A brand using its own app chooses its sync days; keep to that.
    historyDays: saved?.clientId ? app.syncDays || 30 : FIRST_SYNC_DAYS,
  };
}

/** What the connect form needs to know. Never includes the client secret. */
export async function getAmazonSetup(companyId) {
  const config = await getAmazonConfig(companyId);
  return {
    configured: Boolean(config.applicationId && config.clientId && config.clientSecret),
    applicationId: config.applicationId || "",
    draftMode: config.draftMode,
    callbackUrl: amazonCallbackUrl(),
  };
}

function normalizeAmazonApplicationId(value) {
  return String(value || "").trim();
}

function isSellerAppId(value) {
  return /^amzn1\.sellerapps\.app\.[a-z0-9-]+$/i.test(String(value || "").trim());
}

function isPrivateSolutionAppId(value) {
  return /^amzn1\.sp\.solution\.[a-z0-9-]+$/i.test(String(value || "").trim());
}

function requireAmazonConfig(config) {
  if (!config?.applicationId || !config?.clientId || !config?.clientSecret) {
    throw new HttpError(400, "Save Amazon app setup first: application ID, LWA client ID, and LWA client secret.");
  }

  if (!isSellerAppId(config.applicationId) && !isPrivateSolutionAppId(config.applicationId)) {
    throw new HttpError(
      400,
      "Amazon application ID must look like amzn1.sellerapps.app.xxxxx or amzn1.sp.solution.xxxxx. Do not paste the LWA client ID.",
    );
  }
}

export function createAmazonPendingState({ companyId, userId, marketplaceId, draftMode }) {
  return createOauthState({
    type: "amazon-connect",
    companyId,
    userId,
    marketplaceId,
    draftMode: draftMode !== false,
  });
}

export async function buildAmazonAuthorizeUrl({ companyId, userId }) {
  const config = await getAmazonConfig(companyId);
  requireAmazonConfig(config);

  // With state and redirect_uri in the link, Amazon returns straight to our
  // callback, so the state has to be the final signed one.
  const params = new URLSearchParams({
    application_id: normalizeAmazonApplicationId(config.applicationId),
    state: createOauthState({ provider: "amazon", companyId, userId, marketplaceId: config.marketplaceId }),
    redirect_uri: amazonCallbackUrl(),
  });

  if (config.draftMode) {
    params.set("version", "beta");
  }

  return `${config.sellerCentralUrl}/apps/authorize/consent?${params.toString()}`;
}

export async function connectAmazonPrivateApp({ companyId, userId, refreshToken, sellerId }) {
  const config = await getAmazonConfig(companyId);
  requireAmazonConfig(config);

  const cleanedRefreshToken = String(refreshToken || "").trim();
  if (!cleanedRefreshToken) {
    throw new HttpError(400, "Amazon refresh token is required for private app connect.");
  }
  // Products are read per seller, and the ID also identifies this channel.
  const cleanedSellerId = String(sellerId || "").trim().toUpperCase();
  if (!/^A[A-Z0-9]{9,20}$/.test(cleanedSellerId)) {
    throw new HttpError(400, "Enter your Amazon Seller ID (Merchant Token), from Seller Central > Settings > Account Info.");
  }

  const accessToken = await refreshAmazonAccessToken({ refreshToken: cleanedRefreshToken, config });

  return upsertAmazonChannel({
    companyId,
    userId,
    sellingPartnerId: cleanedSellerId,
    marketplaceId: config.marketplaceId,
    refreshToken: cleanedRefreshToken,
    accessToken,
  });
}

export function buildAmazonLoginRedirectUrl(query, pendingState) {
  const pending = readOauthState(pendingState);

  if (pending.type !== "amazon-connect") {
    throw new HttpError(400, "Amazon connect session is invalid. Start the Amazon connection again.");
  }

  const amazonCallbackUri = String(query.amazon_callback_uri || "").trim();
  const amazonState = String(query.amazon_state || "").trim();
  const sellingPartnerId = String(query.selling_partner_id || "").trim();

  if (!amazonCallbackUri || !amazonState || !sellingPartnerId) {
    throw new HttpError(400, "Amazon login handoff is missing amazon_callback_uri, amazon_state, or selling_partner_id.");
  }

  const state = createOauthState({
    provider: "amazon",
    companyId: pending.companyId,
    userId: pending.userId,
    marketplaceId: pending.marketplaceId,
    sellingPartnerId,
  });

  let redirectUrl;
  try {
    redirectUrl = new URL(amazonCallbackUri);
  } catch {
    throw new HttpError(400, "Amazon callback address is invalid.");
  }
  // This arrives in the query string: never send a signed state anywhere but Amazon.
  if (redirectUrl.protocol !== "https:" || !/(^|\.)amazon\.(com|in|ae|sa|co\.uk|de|fr|it|es|nl|ca|sg|co\.jp|com\.(au|br|mx|tr|be))$/.test(redirectUrl.hostname)) {
    throw new HttpError(400, "Amazon callback address is invalid.");
  }
  redirectUrl.searchParams.set("amazon_state", amazonState);
  redirectUrl.searchParams.set("state", state);
  redirectUrl.searchParams.set("redirect_uri", amazonCallbackUrl());

  if (pending.draftMode || query.version === "beta") {
    redirectUrl.searchParams.set("version", "beta");
  }

  return redirectUrl.toString();
}

async function exchangeAmazonCodeForToken({ code, redirectUri, config }) {
  const params = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: config.clientId,
    client_secret: config.clientSecret,
  });

  const response = await fetchWithTimeout(LWA_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
    body: params.toString(),
  });
  const body = await response.json().catch(() => ({}));

  if (!response.ok || !body.refresh_token) {
    throw new HttpError(400, `Amazon sign-in failed: ${body.error_description || body.error || response.status}`);
  }

  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
  };
}

async function refreshAmazonAccessToken({ refreshToken, config }) {
  const params = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: config.clientId,
    client_secret: config.clientSecret,
  });

  const response = await fetchWithTimeout(LWA_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
    body: params.toString(),
  });
  const body = await response.json().catch(() => ({}));

  if (!response.ok || !body.access_token) {
    // Amazon's own status is not passed on: a 401 here would sign the user out of the panel.
    throw new HttpError(
      400,
      body.error === "invalid_grant"
        ? "Amazon access has expired or was revoked. Reconnect Amazon."
        : `Amazon sign-in failed: ${body.error_description || body.error || response.status}`,
    );
  }

  return body.access_token;
}

async function spApiFetch({ config, accessToken, path, params = {} }, attempt = 0) {
  const requestUrl = new URL(path, config.spApiEndpoint);
  Object.entries(params).forEach(([key, value]) => {
    if (value === undefined || value === null || value === "") return;
    requestUrl.searchParams.set(key, String(value));
  });

  const response = await fetchWithTimeout(
    requestUrl,
    { headers: { accept: "application/json", "user-agent": "Wokbook/1.0 (Language=JavaScript; Platform=Node)", "x-amz-access-token": accessToken } },
    30_000,
  );

  if (response.status === 429 && attempt < 3) {
    await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
    return spApiFetch({ config, accessToken, path, params }, attempt + 1);
  }

  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const reason = body.errors?.[0]?.message || body.errors?.[0]?.code || response.status;
    const error = new HttpError(
      502,
      response.status === 403
        ? `Amazon refused access (${reason}). Check the app's roles, then reconnect Amazon.`
        : response.status === 429
          ? "Amazon is limiting requests. Try again in a few minutes."
          : `Amazon: ${reason}`,
    );
    error.amazonStatus = response.status;
    throw error;
  }

  return body;
}

// Orders API v2026-01-01 (v0 is switched off on 27 March 2027). Items come
// with each order, so there is no extra call per order.
async function fetchAmazonOrders({ config, accessToken, since, until, maxPages = MAX_ORDER_PAGES }) {
  const baseData = "PROCEEDS,FULFILLMENT,PAYMENT";
  let includedData = `BUYER,RECIPIENT,${baseData}`;
  const orders = [];
  let paginationToken = "";

  for (let page = 0; page < maxPages; page += 1) {
    const request = () =>
      spApiFetch({
        config,
        accessToken,
        path: "/orders/2026-01-01/orders",
        params: {
          marketplaceIds: config.marketplaceId,
          lastUpdatedAfter: since.toISOString(),
          lastUpdatedBefore: until?.toISOString(),
          maxResultsPerPage: 100,
          includedData,
          paginationToken,
        },
      });

    let body;
    try {
      body = await request();
    } catch (error) {
      // An app without the buyer-data role still gets everything else.
      if (page || error.amazonStatus !== 403) throw error;
      includedData = baseData;
      body = await request();
    }

    orders.push(...(body.orders || []));
    paginationToken = body.pagination?.nextToken || "";
    if (!paginationToken) return { orders, complete: true, pages: page + 1 };
  }

  return { orders, complete: false, pages: maxPages };
}

// A channel with no orders yet also gets its older ones, after the recent
// ones so a busy store never misses new orders.
async function fetchOlderAmazonOrders({ config, accessToken, recent, since, historyDays }) {
  const oldest = new Date(Date.now() - historyDays * DAY_MS);
  const maxPages = MAX_ORDER_PAGES - recent.pages;
  if (!recent.complete || oldest >= since) return recent;
  if (maxPages < 1) return { ...recent, olderComplete: false };

  let older;
  try {
    older = await fetchAmazonOrders({ config, accessToken, since: oldest, until: since, maxPages });
  } catch {
    // Keep the recent orders even when the older ones can't be read.
    return { ...recent, olderComplete: false };
  }
  // An order updated between the two calls can show up in both.
  const seen = new Set(recent.orders.map((order) => order.orderId));
  return {
    ...recent,
    orders: [...recent.orders, ...older.orders.filter((order) => !seen.has(order.orderId))],
    olderComplete: older.complete,
  };
}

async function fetchAmazonProducts({ config, accessToken, sellerId }) {
  const products = [];
  let pageToken = "";

  for (let page = 0; page < MAX_LISTING_PAGES; page += 1) {
    const body = await spApiFetch({
      config,
      accessToken,
      path: `/listings/2021-08-01/items/${encodeURIComponent(sellerId)}`,
      params: {
        marketplaceIds: config.marketplaceId,
        includedData: "summaries,offers,fulfillmentAvailability",
        pageSize: 20,
        pageToken,
      },
    });

    products.push(...(body.items || []));
    pageToken = body.pagination?.nextToken || "";
    if (!pageToken) break;
  }

  // Listings don't carry a quantity for stock held by Amazon (FBA).
  const isFba = (item) => (item.fulfillmentAvailability || []).some((entry) => /^AMAZON/i.test(entry.fulfillmentChannelCode || ""));
  if (products.some(isFba)) {
    const stock = await fetchFbaStock({ config, accessToken });
    for (const item of products) if (isFba(item)) item.fbaQuantity = stock.get(item.sku) ?? 0;
  }

  return products;
}

async function fetchFbaStock({ config, accessToken }) {
  const stock = new Map();
  let nextToken = "";

  for (let page = 0; page < MAX_LISTING_PAGES; page += 1) {
    const body = await spApiFetch({
      config,
      accessToken,
      path: "/fba/inventory/v1/summaries",
      params: {
        granularityType: "Marketplace",
        granularityId: config.marketplaceId,
        marketplaceIds: config.marketplaceId,
        details: true,
        nextToken,
      },
    });

    for (const row of body.payload?.inventorySummaries || []) {
      stock.set(row.sellerSku, Number(row.inventoryDetails?.fulfillableQuantity ?? row.totalQuantity ?? 0));
    }
    nextToken = body.pagination?.nextToken || "";
    if (!nextToken) break;
  }

  return stock;
}

export async function completeAmazonConnection(query) {
  const state = readOauthState(query.state);

  if (state.provider !== "amazon") {
    throw new HttpError(400, "Amazon state is invalid");
  }

  const sellingPartnerId = String(query.selling_partner_id || "").trim();
  const code = String(query.spapi_oauth_code || "").trim();

  if (!sellingPartnerId || !code) {
    throw new HttpError(400, "Amazon callback is missing selling_partner_id or spapi_oauth_code");
  }

  const config = await getAmazonConfig(state.companyId);
  requireAmazonConfig(config);

  const redirectUri = amazonCallbackUrl();
  const { accessToken, refreshToken } = await exchangeAmazonCodeForToken({ code, redirectUri, config });

  return upsertAmazonChannel({
    companyId: state.companyId,
    userId: state.userId,
    sellingPartnerId: state.sellingPartnerId || sellingPartnerId,
    marketplaceId: state.marketplaceId || config.marketplaceId,
    refreshToken,
    accessToken,
  });
}

function describeOrderSync({ result, saved, isNew, historyDays }) {
  const received = result.orders.length;
  const period = isNew ? `in the last ${historyDays} days` : "since the last sync";
  if (!received) {
    if (result.olderComplete === false) return "No recent Amazon orders. Older ones could not be read, so sync again later.";
    return `Amazon has no orders ${isNew ? period : "changed since the last sync"}.`;
  }
  const already = received - saved;
  return [
    `Amazon sent ${received} order${received === 1 ? "" : "s"} ${period}.`,
    already ? `${already} ${already === 1 ? "was" : "were"} already imported.` : "",
    result.olderComplete === false ? "Some older orders were not loaded." : "",
  ].filter(Boolean).join(" ");
}

export async function syncAmazonData({ channelId, companyId }) {
  const channel = await getChannelForSync({ channelId, companyId });

  if (!channel) {
    throw new HttpError(404, "Channel not found");
  }

  if (channel.provider !== "amazon") {
    throw new HttpError(400, "Only Amazon sync can use this endpoint");
  }

  const config = await getAmazonConfig(companyId);
  requireAmazonConfig(config);

  // The marketplace chosen when this seller connected.
  if (channel.external?.marketplaceId) config.marketplaceId = channel.external.marketplaceId;

  const refreshToken = channel.credentials?.refreshToken;
  if (!refreshToken) {
    throw new HttpError(400, "Amazon channel is missing refresh token. Reconnect Amazon seller login.");
  }

  // Until the first order is saved, look back over the history as well; after
  // that only ask for what changed since the last sync.
  const startedAt = Date.now();
  const ordersCursor = channel.sync?.ordersCursor ? new Date(channel.sync.ordersCursor) : undefined;
  const syncDays = Math.max(1, Math.min(90, Number(config.syncDays)));
  const isNew = !channel.metrics?.orderCount;
  const recentSince = new Date(startedAt - syncDays * DAY_MS);
  const since = isNew ? recentSince : ordersCursor || recentSince;

  await updateChannelSyncState({
    channelId,
    companyId,
    status: "syncing",
    sync: {
      products: "running",
      orders: "running",
      inventory: "running",
      customers: "running",
      lastSyncAt: new Date(),
      lastError: undefined,
      ordersCursor,
    },
  });

  try {
    const accessToken = await refreshAmazonAccessToken({ refreshToken, config });
    const sellerId = channel.external?.sellingPartnerId;
    const [ordersResult, productsResult] = await Promise.allSettled([
      fetchAmazonOrders({ config, accessToken, since }).then((recent) =>
        isNew ? fetchOlderAmazonOrders({ config, accessToken, recent, since, historyDays: config.historyDays }) : recent,
      ),
      fetchAmazonProducts({ config, accessToken, sellerId }),
    ]);

    const ordersOk = ordersResult.status === "fulfilled";
    const productsOk = productsResult.status === "fulfilled";
    const saved = await saveSyncedAmazonData({
      companyId,
      channelId,
      shop: channel.shop,
      orders: ordersOk ? ordersResult.value.orders : [],
      products: productsOk ? productsResult.value : [],
    });

    const errors = [ordersResult, productsResult]
      .filter((result) => result.status === "rejected")
      .map((result) => result.reason?.message || "Amazon sync failed");
    const complete = ordersOk && ordersResult.value.complete;
    if (ordersOk && !complete) errors.push("Too many orders for one sync. Lower the sync days and sync again.");

    return updateChannelSyncState({
      channelId,
      companyId,
      status: "connected",
      sync: {
        orders: ordersOk ? "idle" : "failed",
        customers: ordersOk ? "idle" : "failed",
        products: productsOk ? "idle" : "failed",
        inventory: productsOk ? "idle" : "failed",
        lastSyncAt: new Date(),
        lastError: errors.join("; "),
        note: ordersOk ? describeOrderSync({ result: ordersResult.value, saved: saved.orders.length, isNew, historyDays: Math.max(syncDays, config.historyDays) }) : "",
        // Overlap a little: Amazon lists changes with a short delay.
        ordersCursor: complete ? new Date(startedAt - 10 * 60 * 1000) : ordersCursor,
      },
      metrics: await getAmazonChannelMetrics({ companyId, channelId }),
    });
  } catch (error) {
    await updateChannelSyncState({
      channelId,
      companyId,
      status: "connected",
      sync: {
        products: "failed",
        orders: "failed",
        inventory: "failed",
        customers: "failed",
        lastSyncAt: new Date(),
        lastError: error.message,
        ordersCursor,
      },
    });

    throw error;
  }
}
