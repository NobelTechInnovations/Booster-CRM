import { URL, URLSearchParams } from "node:url";
import { env } from "../../config/env.js";
import { getChannelForSync, updateChannelSyncState, upsertAmazonChannel } from "../../repositories/channel.repo.js";
import { getAmazonConfig as getSavedAmazonConfig } from "../../repositories/company.repo.js";
import { getAmazonChannelMetrics, getOldestChannelOrderDate, saveAmazonFinances, saveSyncedAmazonData } from "../../repositories/order.repo.js";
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
// How far back order history goes (Amazon shows two years), read in steps.
const HISTORY_DAYS = 725;
const HISTORY_STEP_DAYS = 90;
// listTransactions allows a burst of 10 calls and then one every 2 seconds.
// It returns nothing at all for a period over 180 days.
const MAX_FINANCE_PAGES = 9;
const FINANCE_STEP_DAYS = 90;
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
    historyDays: saved?.clientId ? app.syncDays || 30 : HISTORY_DAYS,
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

// Reads a long period in steps, from its end backwards or from its start
// forwards, and says how far it got so the next sync can carry on from there.
async function readInSteps({ from, to, backwards = false, stepDays, maxPages, fetchStep }) {
  const items = [];
  let cursor = backwards ? to : from;
  let pagesLeft = maxPages;

  while (pagesLeft > 0 && (backwards ? cursor > from : cursor < to)) {
    const step = stepDays * DAY_MS;
    const since = backwards ? new Date(Math.max(from, cursor - step)) : cursor;
    const until = backwards ? cursor : new Date(Math.min(to, cursor.getTime() + step));
    let result;
    try {
      result = await fetchStep({ since, until, maxPages: pagesLeft });
    } catch (error) {
      return { items, cursor, stepDays, done: false, error };
    }
    items.push(...result.items);
    if (!result.complete) {
      // Too much for a whole sync: take smaller steps from now on.
      if (pagesLeft === maxPages) stepDays = Math.max(1, Math.floor(stepDays / 2));
      return { items, cursor, stepDays, done: false };
    }
    pagesLeft -= result.pages;
    cursor = backwards ? since : until;
  }

  return { items, cursor, stepDays, done: backwards ? cursor <= from : cursor >= to };
}

// Orders API v2026-01-01 (v0 is switched off on 27 March 2027). Items come
// with each order, so there is no extra call per order.
async function fetchAmazonOrders({ config, accessToken, dates, maxPages }) {
  const baseData = "PROCEEDS,FULFILLMENT,PAYMENT";
  const items = [];
  let paginationToken = "";

  for (let page = 0; page < maxPages; page += 1) {
    const request = () =>
      spApiFetch({
        config,
        accessToken,
        path: "/orders/2026-01-01/orders",
        params: {
          marketplaceIds: config.marketplaceId,
          ...dates,
          maxResultsPerPage: 100,
          includedData: config.noBuyerData ? baseData : `BUYER,RECIPIENT,${baseData}`,
          paginationToken,
        },
      });

    let body;
    try {
      body = await request();
    } catch (error) {
      // An app without the buyer-data role still gets everything else.
      if (config.noBuyerData || error.amazonStatus !== 403) throw error;
      config.noBuyerData = true;
      body = await request();
    }

    items.push(...(body.orders || []));
    paginationToken = body.pagination?.nextToken || "";
    if (!paginationToken) return { items, complete: true, pages: page + 1 };
  }

  return { items, complete: false, pages: maxPages };
}

// What changed since the last sync, then as much older history as fits.
async function fetchOrdersAndHistory({ config, accessToken, since, sync }) {
  const recent = await fetchAmazonOrders({ config, accessToken, dates: { lastUpdatedAfter: since.toISOString() }, maxPages: MAX_ORDER_PAGES });
  const oldest = new Date(Date.now() - config.historyDays * DAY_MS);
  const history = await readInSteps({
    from: oldest,
    to: sync.historyCursor || new Date(Date.now() - 10 * 60 * 1000),
    backwards: true,
    stepDays: sync.historyStepDays || HISTORY_STEP_DAYS,
    maxPages: recent.complete ? MAX_ORDER_PAGES - recent.pages : 0,
    fetchStep: ({ since: createdAfter, until, maxPages }) =>
      fetchAmazonOrders({ config, accessToken, dates: { createdAfter: createdAfter.toISOString(), createdBefore: until.toISOString() }, maxPages }),
  });

  // The recent copy of an order is the newer one, so it goes last.
  const orders = new Map([...history.items, ...recent.items].map((order) => [order.orderId, order]));
  return { orders: [...orders.values()], complete: recent.complete, history };
}

// Fees, shipping charges, tax withheld and refunds, as Amazon posted them.
async function fetchAmazonTransactions({ config, accessToken, since, until, maxPages }) {
  const items = [];
  let nextToken = "";

  for (let page = 0; page < maxPages; page += 1) {
    const body = await spApiFetch({
      config,
      accessToken,
      path: "/finances/2024-06-19/transactions",
      params: { postedAfter: since.toISOString(), postedBefore: until.toISOString(), marketplaceId: config.marketplaceId, nextToken },
    });
    const payload = body.payload || body;
    items.push(...(payload.transactions || []));
    nextToken = payload.nextToken || "";
    if (!nextToken) return { items, complete: true, pages: page + 1 };
  }

  return { items, complete: false, pages: maxPages };
}

async function syncAmazonFinances({ config, accessToken, companyId, channelId, sync }) {
  const firstOrder = await getOldestChannelOrderDate({ companyId, channelId });
  if (!firstOrder) return { orders: 0, done: true };

  // Amazon can post up to two days late, so the last few days are read again.
  const from = sync.financeCursor ? new Date(new Date(sync.financeCursor).getTime() - 3 * DAY_MS) : new Date(firstOrder);
  const result = await readInSteps({
    from,
    to: new Date(Date.now() - 5 * 60 * 1000),
    stepDays: sync.financeStepDays || FINANCE_STEP_DAYS,
    maxPages: MAX_FINANCE_PAGES,
    fetchStep: (range) => fetchAmazonTransactions({ config, accessToken, ...range }),
  });
  const orders = await saveAmazonFinances({ companyId, channelId, transactions: result.items });
  // Nothing read yet: keep the old place instead of the few days before it.
  return { ...result, cursor: result.cursor > from ? result.cursor : sync.financeCursor, orders };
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

function describeOrderSync({ received, linked, history, finance }) {
  const count = (number) => `${number.toLocaleString("en-IN")} order${number === 1 ? "" : "s"}`;
  return [
    received ? `Amazon sent ${count(received)}.` : "No Amazon orders changed since the last sync.",
    linked ? `${linked.toLocaleString("en-IN")} matched orders you already had.` : "",
    finance?.orders ? `Fees updated on ${count(finance.orders)}.` : "",
    !history.done ? "Older orders are still loading, sync again in a few minutes." : "",
    history.done && finance && !finance.done && !finance.error ? "More fees are still loading, sync again in a few minutes." : "",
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

  const startedAt = Date.now();
  const ordersCursor = channel.sync?.ordersCursor ? new Date(channel.sync.ordersCursor) : undefined;
  const syncDays = Math.max(1, Math.min(90, Number(config.syncDays)));
  const since = ordersCursor || new Date(startedAt - syncDays * DAY_MS);
  // How far history and fees have been read; a failed sync keeps its place.
  const progress = {
    historyCursor: channel.sync?.historyCursor ? new Date(channel.sync.historyCursor) : undefined,
    historyStepDays: channel.sync?.historyStepDays,
    financeCursor: channel.sync?.financeCursor,
    financeStepDays: channel.sync?.financeStepDays,
  };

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
      ...progress,
    },
  });

  try {
    const accessToken = await refreshAmazonAccessToken({ refreshToken, config });
    const sellerId = channel.external?.sellingPartnerId;
    const [ordersResult, productsResult] = await Promise.allSettled([
      fetchOrdersAndHistory({ config, accessToken, since, sync: progress }),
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

    let finance = null;
    if (ordersOk) {
      const { history } = ordersResult.value;
      Object.assign(progress, { historyCursor: history.cursor, historyStepDays: history.stepDays });
      // Fees can only be saved on orders that are here, so history comes first.
      if (history.done) {
        finance = await syncAmazonFinances({ config, accessToken, companyId, channelId, sync: progress }).catch((error) => ({ orders: 0, error }));
        if (finance.cursor) Object.assign(progress, { financeCursor: finance.cursor, financeStepDays: finance.stepDays });
        if (finance.error) {
          errors.push(
            finance.error.amazonStatus === 403
              ? "Amazon did not share fees and shipping charges. Add the Finance and Accounting role to the Amazon app, then connect Amazon again."
              : `Amazon fees could not be read: ${finance.error.message}`,
          );
        }
      }
    }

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
        note: ordersOk ? describeOrderSync({ received: ordersResult.value.orders.length, linked: saved.linked, history: ordersResult.value.history, finance }) : "",
        // Overlap a little: Amazon lists changes with a short delay.
        ordersCursor: complete ? new Date(startedAt - 10 * 60 * 1000) : ordersCursor,
        ...progress,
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
        ...progress,
      },
    });

    throw error;
  }
}
