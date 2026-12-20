import { prisma } from '../db.js';
import { venueFee, estimateProcessing } from './fees.js';

// Worked minutes on a shift, net of breaks (an open break counts up to now).
export function shiftMinutes(s, now = new Date()) {
  const end = s.outAt || now;
  const onBreak = s.breakAt ? Math.round((end - s.breakAt) / 60000) : 0;
  return Math.max(0, Math.round((end - s.inAt) / 60000) - s.breakMins - onBreak);
}

// What one shift costs, given the roster. Crew are matched to the roster by
// name because invite-code crew have no account to link to.
export function shiftCost(s, member) {
  if (!member || !member.rateCents) return 0;
  if (member.basis === 'hour') return Math.round((shiftMinutes(s) / 60) * member.rateCents);
  return member.rateCents; // night or flat: one rate per shift worked
}

// Profit and loss from real rows: ticket sales by tier, the fan service fees
// Subcurrent keeps, the venue's fee (flat rent plus its share of ticket face
// value), card processing, logged purchases and bills, and crew hours at
// roster rates. With an event slug it covers that show only; without one it
// covers everything on the books.
export async function profitAndLoss(eventSlug) {
  const eventWhere = eventSlug ? { slug: eventSlug } : {};
  const [events, expenses, shifts, roster] = await Promise.all([
    prisma.event.findMany({ where: eventWhere, include: { tiers: true } }),
    prisma.expense.findMany({ where: eventSlug ? { eventSlug } : {}, orderBy: { spentAt: 'desc' } }),
    prisma.crewShift.findMany({ where: eventSlug ? { eventSlug } : {} }),
    prisma.teamMember.findMany({ where: { active: true } }),
  ]);
  const byName = new Map(roster.map((m) => [m.name.trim().toLowerCase(), m]));
  const orders = events.length
    ? await prisma.order.findMany({ where: { eventId: { in: events.map((e) => e.id) }, status: { in: ['paid', 'refunded'] } } })
    : [];

  const tickets = {};
  let face = 0;
  let sold = 0;
  const venue = { flat: 0, share: 0, total: 0, byShow: {} };
  for (const e of events) {
    let showFace = 0;
    for (const t of e.tiers) {
      tickets[t.name] = (tickets[t.name] || 0) + t.soldCount * t.priceCents;
      showFace += t.soldCount * t.priceCents;
      sold += t.soldCount;
    }
    face += showFace;
    // A cancelled show owes the venue nothing here; log a cancellation fee as an expense if there is one.
    const v = e.status === 'cancelled' ? { flat: 0, pct: 0, share: 0, total: 0 } : venueFee(e, showFace);
    venue.flat += v.flat;
    venue.share += v.share;
    venue.total += v.total;
    if (eventSlug) Object.assign(venue, { flatCents: e.venueFeeCents, pct: e.venueFeePct });
    venue.byShow[e.slug] = v.total;
  }

  // Fees the fan paid and kept them (a face-only refund keeps the fee).
  let fees = 0;
  let refunds = 0;
  let processing = 0;
  let processingEstimated = 0;
  for (const o of orders) {
    const feeRefunded = Math.max(0, o.refundedCents - o.subtotalCents);
    fees += Math.max(0, o.feeCents - feeRefunded);
    refunds += o.refundedCents;
    if (o.method === 'cash' || !o.totalCents) continue;
    // Stripe keeps its fee on a refund, so it stays a cost either way.
    if (o.processorFeeCents != null) processing += o.processorFeeCents;
    else {
      processing += estimateProcessing(o.totalCents);
      processingEstimated += 1;
    }
  }

  const spend = {};
  for (const x of expenses) spend[x.category] = (spend[x.category] || 0) + x.amountCents;
  const expenseTotal = expenses.reduce((n, x) => n + x.amountCents, 0);

  const labor = {};
  let laborTotal = 0;
  let laborMins = 0;
  const unrated = new Set();
  for (const s of shifts) {
    const m = byName.get(s.byName.trim().toLowerCase());
    if (!m || !m.rateCents) unrated.add(s.byName);
    const c = shiftCost(s, m);
    labor[s.byName] = (labor[s.byName] || 0) + c;
    laborTotal += c;
    laborMins += shiftMinutes(s);
  }

  const gross = face + fees;
  return {
    scope: eventSlug || 'all',
    revenue: { tickets, face, fees, gross, sold, refunds },
    venue,
    processing: { total: processing, estimatedOrders: processingEstimated },
    expenses: { byCategory: spend, total: expenseTotal, count: expenses.length },
    labor: { byPerson: labor, total: laborTotal, hours: Math.round(laborMins / 6) / 10, unrated: [...unrated] },
    net: gross - venue.total - processing - expenseTotal - laborTotal,
  };
}

// Company-wide cockpit: every number that runs through Subcurrent in one shape.
// Composes the all-events P&L, a per-event breakdown (also the trend series),
// and a cash position built from real Order rows. Read-only; no schema change.
// Payouts are not tracked yet (Story 2.4), so owed labor is shown as a
// liability rather than netted out of cash.
export async function companyCockpit() {
  const [company, events, orders] = await Promise.all([
    profitAndLoss(null),
    prisma.event.findMany({
      orderBy: { startAt: 'asc' },
      select: { slug: true, title: true, startAt: true, status: true, doorIn: true, capacity: true },
    }),
    prisma.order.findMany({ select: { status: true, totalCents: true } }),
  ]);

  // Per-event P&L, in date order — doubles as the trend series.
  const perEvent = [];
  for (const e of events) {
    const p = await profitAndLoss(e.slug);
    perEvent.push({
      slug: e.slug,
      title: e.title,
      startAt: e.startAt,
      status: e.status,
      doorIn: e.doorIn,
      capacity: e.capacity,
      gross: p.revenue.gross,
      face: p.revenue.face,
      fees: p.revenue.fees,
      sold: p.revenue.sold,
      venue: p.venue.total,
      processing: p.processing.total,
      expenses: p.expenses.total,
      labor: p.labor.total,
      net: p.net,
    });
  }

  // Cash position from actual orders (recognized P&L gross can differ from cash
  // collected: comps, multipass and unpaid holds never become paid orders).
  const cashBy = { paid: 0, pending: 0, refunded: 0, failed: 0 };
  const orderCount = { paid: 0, pending: 0, refunded: 0, failed: 0 };
  for (const o of orders) {
    if (o.status in cashBy) {
      cashBy[o.status] += o.totalCents;
      orderCount[o.status] += 1;
    }
  }
  // A refunded order was charged and then refunded: fulfillCheckout flips it
  // paid -> refunded, so it is no longer counted in `paid`. Charged money is
  // therefore paid + refunded, and what we keep is `paid` alone. (Subtracting
  // refunds from `paid` would count every refund twice.)
  const charged = cashBy.paid + cashBy.refunded;
  const netCollected = cashBy.paid;

  // Expenses and shifts not tied to a show count company-wide but in no show,
  // so the per-show rows don't add up to the company total on their own.
  // Surface the difference as overhead instead of leaving a silent gap.
  const sum = (k) => perEvent.reduce((n, e) => n + e[k], 0);
  const unassigned = {
    expenses: company.expenses.total - sum('expenses'),
    labor: company.labor.total - sum('labor'),
  };
  unassigned.net = -(unassigned.expenses + unassigned.labor);

  const eventCount = events.length;
  return {
    company: {
      gross: company.revenue.gross,
      face: company.revenue.face,
      fees: company.revenue.fees,
      sold: company.revenue.sold,
      venue: company.venue.total,
      processing: company.processing.total,
      expenses: company.expenses.total,
      labor: company.labor.total,
      net: company.net,
      events: eventCount,
      avgNetPerShow: eventCount ? Math.round(company.net / eventCount) : 0,
    },
    cash: {
      collected: charged,
      refunded: cashBy.refunded,
      pending: cashBy.pending,
      netCollected,
      spent: company.expenses.total,
      owedLabor: company.labor.total, // paid out from the app in Story 2.4
      position: netCollected - company.expenses.total,
      orders: orderCount,
    },
    perEvent,
    unassigned,
    // Shift names with no active roster match or no rate: their hours cost $0
    // here, so "owed to crew" is understated until they're added to the roster.
    laborUnrated: company.labor.unrated,
    trend: perEvent.map((e) => ({ slug: e.slug, title: e.title, startAt: e.startAt, gross: e.gross, net: e.net, sold: e.sold })),
    generatedAt: new Date().toISOString(),
  };
}
