import { toNumber } from "../repositories/memory-store.js";

// Amazon's Finances API lists money movements per order as a tree of named
// amounts. The names are open-ended (Amazon publishes no full list), so only
// sales, shipping and withheld tax are recognised by name; whatever is left of
// the transaction total is a fee. Sales, costs and payout therefore always add up.

const WITHHELD = /TCS|TDS|withh/;
const SALE     = /^sales|product ?charge|promo|rebate|discount/i;
const FEE      = /fee|commission|expense|charge ?back|easy ?ship|postage|service/i;
const SHIPPING = /ship|fulfil|fba|weight|deliver|postage/i;
const REFUND   = /refund|return|charge ?back|guarantee/i;

const amountOf = (money) => toNumber(money?.currencyAmount);
const round    = (value) => Math.round(value * 100) / 100 || 0;
const related  = (transaction, name) => (transaction.relatedIdentifiers || []).find((entry) => entry.relatedIdentifierName === name)?.relatedIdentifierValue;

export const amazonTransactionOrderId = (transaction) => related(transaction, "ORDER_ID");

// Follows children only while they add up to their parent.
function leaves(nodes, path = "") {
  return (Array.isArray(nodes) ? nodes : []).flatMap((node) => {
    const name = path ? `${path} > ${node.breakdownType}` : String(node.breakdownType || "");
    const amount = amountOf(node.breakdownAmount);
    const inner = leaves(node.breakdowns, name);
    const matches = Math.abs(inner.reduce((sum, line) => sum + line.amount, 0) - amount) < 0.02;
    return inner.length && matches ? inner : [{ name, amount }];
  });
}

/** The compact copy of an Amazon transaction kept on the order. */
export function compactAmazonTransaction(transaction) {
  const total = amountOf(transaction.totalAmount);
  const type = String(transaction.transactionType || "");
  return {
    id:         transaction.transactionId || `${type}|${transaction.postedDate}|${total}`,
    type,
    description: transaction.description,
    status:     transaction.transactionStatus,
    postedAt:   transaction.postedDate,
    currency:   transaction.totalAmount?.currencyCode,
    total,
    releases:   related(transaction, "DEFERRED_TRANSACTION_ID"),
    releasedBy: related(transaction, "RELEASE_TRANSACTION_ID"),
    lines:      leaves(transaction.breakdowns),
  };
}

// A payment Amazon holds back can be listed twice, held and then released.
function withoutHeldCopies(transactions) {
  const ids = new Set(transactions.map((entry) => entry.id));
  const released = new Set(transactions.map((entry) => entry.releases).filter(Boolean));
  return transactions.filter((entry) => !released.has(entry.id) && !(entry.releasedBy && entry.releasedBy !== entry.id && ids.has(entry.releasedBy)));
}

/** Totals for one order from all its transactions. Costs are positive. */
export function summarizeAmazonFinance(transactions) {
  const sum = { shipping: 0, fees: 0, feeTax: 0, withheld: 0, refunded: 0, payout: 0 };

  for (const entry of withoutHeldCopies(transactions)) {
    const isRefund = REFUND.test(`${entry.type} ${entry.description || ""}`);
    const isSale = !isRefund && /shipment|order payment/i.test(`${entry.type} ${entry.description || ""}`);
    const lines = entry.lines.length ? entry.lines : [{ name: isRefund || isSale ? "Sales" : entry.description || entry.type, amount: entry.total }];
    let sales = 0;
    let shipping = 0;
    let withheld = 0;

    for (const { name, amount } of lines) {
      if (WITHHELD.test(name)) { withheld += amount; continue; }
      if ((isRefund || isSale) && (SALE.test(name) || !FEE.test(name))) { sales += amount; continue; }
      // On a separate charge the description may be the only thing naming it.
      if (SHIPPING.test(isRefund || isSale ? name : `${entry.type} ${entry.description || ""} ${name}`)) shipping += amount;
      if (/tax|gst/i.test(name)) sum.feeTax -= amount;
    }

    sum.shipping -= shipping;
    sum.withheld -= withheld;
    sum.fees     -= entry.total - sales - shipping - withheld;
    if (isRefund) sum.refunded -= sales;
    sum.payout   += entry.total;
  }

  return {
    ...Object.fromEntries(Object.entries(sum).map(([key, value]) => [key, round(value)])),
    currency: transactions.find((entry) => entry.currency)?.currency || "INR",
    held:     transactions.some((entry) => entry.status === "DEFERRED"),
  };
}

// ─── What an order cost us on the marketplace ────────────────────────────────

/** A figure typed in by hand wins, then Amazon's own, then the imported one. */
export function orderShippingCost(order) {
  const charged = toNumber(order.channelFinance?.shipping);
  return order.shippingCostSource !== "manual" && charged > 0 ? charged : toNumber(order.shippingCost);
}

/** Fully refunded on the marketplace, so no longer a sale. */
export function isRefundedByChannel(order) {
  const refunded = toNumber(order.channelFinance?.refunded);
  return refunded > 0 && refunded >= toNumber(order.originalTotalPrice ?? order.totalPrice) * 0.99;
}

/** Commission and other fees, plus part refunds (full ones leave revenue instead). */
export function orderChannelFees(order) {
  const finance = order.channelFinance;
  if (!finance) return 0;
  return toNumber(finance.fees) + (isRefundedByChannel(order) ? 0 : toNumber(finance.refunded));
}
