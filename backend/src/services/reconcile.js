import { prisma } from '../db.js';
import { profitAndLoss, shiftMinutes } from './books.js';
import { paymentStatus, paymentsLive } from './payments.js';
import { estimateProcessing } from './fees.js';

// Show reconciliation: every number about a show checked against every other.
// Tickets against tier counts, orders against Stripe, the door against the
// scans, and the books against what a show like this needs. Each problem
// says what's wrong, what it costs, and how to fix it. Safe fixes (nothing
// that moves money or changes revenue) run on their own; the rest wait for
// a person.

const STALE_PENDING_MS = 45 * 60_000; // Checkout sessions expire after 30 minutes
const HOUR = 3_600_000;

function issue(code, severity, title, detail, extra = {}) {
  return { code, severity, title, detail, ...extra };
}

export async function reconcileShow(eventId, { stripeCheck = true } = {}) {
  const event = await prisma.event.findUnique({ where: { id: eventId }, include: { tiers: true, lineup: { include: { artist: true } } } });
  if (!event) throw Object.assign(new Error('Show not found'), { status: 404 });
  const now = Date.now();
  const past = event.startAt.getTime() + 6 * HOUR < now;

  const viaTickets = await prisma.ticket.findMany({ where: { eventId: event.id, orderId: { not: null } }, select: { orderId: true }, distinct: ['orderId'] });
  const [orders, tickets, scans, expenses, shifts, pnl] = await Promise.all([
    prisma.order.findMany({ where: { OR: [{ eventId: event.id }, { id: { in: viaTickets.map((t) => t.orderId) } }] }, include: { tickets: true } }),
    prisma.ticket.findMany({ where: { eventId: event.id } }),
    prisma.scanLog.findMany({ where: { ticket: { eventId: event.id } } }),
    prisma.expense.findMany({ where: { eventSlug: event.slug } }),
    prisma.crewShift.findMany({ where: { eventSlug: event.slug } }),
    profitAndLoss(event.slug),
  ]);

  const issues = [];
  const liveTickets = tickets.filter((t) => !t.voidedAt);

  // 1. Each tier's sold count against the tickets and walk-up sales behind it.
  for (const t of event.tiers) {
    const issued = liveTickets.filter((x) => x.tierName === t.name).length;
    const walkups = orders.filter((o) => o.status === 'paid' && o.source === 'box_office' && o.tierId === t.id).reduce((n, o) => n + o.qty, 0);
    const backed = issued + walkups;
    if (t.soldCount !== backed) {
      const diff = t.soldCount - backed;
      issues.push(
        issue('tier_count', diff > 0 ? 'warn' : 'error',
          `${t.name}: ${t.soldCount} counted as sold, ${backed} backed by tickets`,
          diff > 0
            ? `${diff} sale${diff === 1 ? '' : 's'} with no ticket or box-office order behind ${diff === 1 ? 'it' : 'them'} (${money(diff * t.priceCents)} of revenue). Usually sales recorded outside Subcurrent, such as a partner or an import. If not, set the count to match.`
            : `${-diff} ticket${diff === -1 ? '' : 's'} issued past the count, so the tier could oversell. Setting the count to ${backed} closes the gap.`,
          { fix: { action: 'set_sold', tierId: t.id, to: backed, label: `Set ${t.name} to ${backed} sold`, safe: diff < 0 } })
      );
    }
  }

  // 2. Orders: paid with no tickets, ticket counts off, refunds that left tickets live, stale checkouts.
  for (const o of orders) {
    const live = o.tickets.filter((t) => !t.voidedAt);
    if (o.status === 'paid' && o.source === 'app' && o.qty && live.length !== o.qty) {
      issues.push(issue('order_tickets', 'error', `Order ${short(o.id)} paid for ${o.qty}, holds ${live.length}`,
        live.length < o.qty ? 'The fan paid for tickets they don’t have. Refund the difference or issue the missing tickets.' : 'More tickets than were paid for.', { orderId: o.id }));
    }
    if (o.status === 'refunded' && live.length) {
      issues.push(issue('refund_live_tickets', 'error', `Order ${short(o.id)} refunded but ${live.length} ticket${live.length === 1 ? '' : 's'} still scan`,
        'Voiding them stops a refunded ticket getting in.', { orderId: o.id, fix: { action: 'void_tickets', orderId: o.id, label: 'Void the tickets', safe: true } }));
    }
    if (o.status === 'pending' && o.refundReason) {
      issues.push(issue('refund_owed', 'error', `Order ${short(o.id)} was paid but its refund hasn’t gone through`,
        `${o.refundReason}. Stripe retries by itself for a few days; if this stays here, refund the payment in the Stripe dashboard.`, { orderId: o.id }));
    } else if (o.status === 'pending' && now - o.createdAt.getTime() > STALE_PENDING_MS) {
      issues.push(issue('stale_pending', 'info', `Checkout ${short(o.id)} never finished`,
        'The fan left Stripe without paying. Marking it failed keeps the order list clean; no money moved.', { orderId: o.id, fix: { action: 'expire_order', orderId: o.id, label: 'Mark failed', safe: true } }));
    }
  }

  // 3. Stripe: what was actually charged and refunded, order by order.
  let stripe = { checked: 0, mismatched: 0, live: paymentsLive };
  if (stripeCheck && paymentsLive) {
    for (const o of orders.filter((x) => /^pi_/.test(x.paymentRef || '')).slice(0, 100)) {
      const s = await paymentStatus(o.paymentRef).catch(() => null);
      if (!s) continue;
      stripe.checked += 1;
      if (o.status === 'paid' && s.amountReceived !== o.totalCents) {
        stripe.mismatched += 1;
        issues.push(issue('stripe_amount', 'error', `Order ${short(o.id)}: Stripe took ${money(s.amountReceived)}, the order says ${money(o.totalCents)}`, 'Check the payment in Stripe before refunding or settling.', { orderId: o.id }));
      }
      if (o.status === 'paid' && s.refunded > 0) {
        stripe.mismatched += 1;
        issues.push(issue('stripe_refunded', 'error', `Order ${short(o.id)} was refunded in Stripe (${money(s.refunded)}) but is still paid here`,
          'Someone refunded it from the Stripe dashboard. Marking it refunded voids its tickets and puts the seats back.', { orderId: o.id, fix: { action: 'mark_refunded', orderId: o.id, cents: s.refunded, label: 'Mark refunded', safe: true } }));
      }
    }
  }

  // 4. The door: scans against check-ins against the headcount.
  const checkedIn = liveTickets.filter((t) => t.checkedInAt).length;
  const validScans = scans.filter((s) => s.result === 'valid').length;
  const walkupAdmits = orders.filter((o) => o.status === 'paid' && o.source === 'box_office').reduce((n, o) => n + o.qty, 0);
  const manualAdmits = Math.max(0, event.doorIn - validScans - walkupAdmits);
  const noShows = past ? liveTickets.length - checkedIn : 0;
  if (validScans !== checkedIn && checkedIn > validScans) {
    issues.push(issue('door_scans', 'warn', `${checkedIn} tickets checked in, ${validScans} valid scans logged`, 'Some check-ins have no scan behind them.'));
  }
  if (past && manualAdmits > 0) {
    issues.push(issue('door_manual', 'info', `${manualAdmits} let in by the door counter without a scan`, 'Normal for guest list and re-entry. Large numbers are worth asking the door about.'));
  }
  const badScans = scans.filter((s) => ['invalid_code', 'wrong_event', 'voided'].includes(s.result)).length;
  if (badScans >= 5) issues.push(issue('door_bad_scans', 'info', `${badScans} scans refused at the door`, 'Screenshots, wrong-night tickets or refunded tickets. Worth a look for fakes.'));

  // 5. The books: what a show like this always has.
  const cats = new Set(expenses.map((x) => x.category.toLowerCase()));
  if (!event.venueFeeCents && !event.venueFeePct && event.status !== 'cancelled') {
    issues.push(issue('venue_fee_missing', 'warn', 'No venue fee set', 'Every P&L for this show counts the venue at $0. Set the venue deal (flat, a share of tickets, or both).', { fix: { action: 'open_deal', label: 'Set the venue deal' } }));
  }
  if (past && event.status !== 'cancelled' && !expenses.length) {
    issues.push(issue('no_costs', 'warn', 'No costs logged for this show', 'A show with no costs makes the net look better than it was.'));
  }
  if (past && event.lineup.length && event.status !== 'cancelled' && ![...cats].some((c) => /talent|artist|booking|dj/.test(c))) {
    issues.push(issue('no_talent', 'warn', `No artist payment logged for ${event.lineup.map((l) => l.artist.name).slice(0, 3).join(', ')}`, 'Log the talent costs so the net is right.'));
  }
  const open = shifts.filter((s) => !s.outAt);
  if (past && open.length) {
    const closeAt = new Date(Math.min(now, event.startAt.getTime() + 6 * HOUR));
    issues.push(issue('open_shifts', 'warn', `${open.length} crew shift${open.length === 1 ? '' : 's'} never clocked out`,
      `${open.map((s) => s.byName).join(', ')}. Open shifts keep adding hours. Closing them at ${closeAt.toISOString().slice(11, 16)} UTC (six hours after start) caps the labor.`,
      { fix: { action: 'close_shifts', at: closeAt.toISOString(), label: 'Clock them out', safe: true } }));
  }
  if (pnl.labor.unrated.length) {
    issues.push(issue('unrated_crew', 'warn', `No pay rate for ${pnl.labor.unrated.join(', ')}`, 'Their hours cost $0 in the P&L until they’re on the roster with a rate.'));
  }
  if (pnl.processing.estimatedOrders) {
    issues.push(issue('processing_estimated', 'info', `Card fees estimated on ${pnl.processing.estimatedOrders} order${pnl.processing.estimatedOrders === 1 ? '' : 's'}`, 'Worked out at 2.9% + 30¢ until Stripe reports the real fee.'));
  }

  // Settlement: where every dollar went.
  const paid = orders.filter((o) => o.status === 'paid' || o.status === 'refunded');
  const charged = paid.filter((o) => o.method !== 'cash').reduce((n, o) => n + o.totalCents, 0);
  const cash = paid.filter((o) => o.method === 'cash').reduce((n, o) => n + o.totalCents - o.refundedCents, 0);
  const refunded = paid.reduce((n, o) => n + o.refundedCents, 0);
  const processing = pnl.processing.total;
  const totals = {
    ticketsIssued: liveTickets.length,
    ticketsVoided: tickets.length - liveTickets.length,
    sold: pnl.revenue.sold,
    checkedIn,
    walkups: walkupAdmits,
    noShows,
    showRate: liveTickets.length && past ? Math.round((checkedIn / liveTickets.length) * 100) : null,
    face: pnl.revenue.face,
    fees: pnl.revenue.fees,
    gross: pnl.revenue.gross,
    refunded,
    charged,
    cash,
    processing,
    stripeNet: charged - refunded - processing,
    venue: pnl.venue.total,
    venueFlat: event.venueFeeCents,
    venuePct: event.venueFeePct,
    expenses: pnl.expenses.total,
    expensesByCategory: pnl.expenses.byCategory,
    labor: pnl.labor.total,
    laborHours: pnl.labor.hours,
    net: pnl.net,
    // What the venue is owed and what it holds: settle the difference with them.
    venueSettlement: { owed: pnl.venue.total, cashHeldAtDoor: cash, due: pnl.venue.total - cash },
  };
  const serious = issues.filter((i) => i.severity !== 'info').length;
  return {
    event: { id: event.id, slug: event.slug, title: event.title, startAt: event.startAt, status: event.status, reconciledAt: event.reconciledAt, reconciledBy: event.reconciledBy, past },
    status: serious ? 'needs_review' : 'balanced',
    issues: issues.sort((a, b) => rank(a.severity) - rank(b.severity)),
    totals,
    stripe,
    checkedAt: new Date().toISOString(),
  };
}

function rank(s) {
  return { error: 0, warn: 1, info: 2 }[s] ?? 3;
}
function money(c) {
  return (c < 0 ? '−$' : '$') + (Math.abs(c) / 100).toFixed(2);
}
function short(id) {
  return id.slice(-6);
}

// Apply one fix from a reconciliation issue. Revenue-changing fixes (setting
// a higher-than-backed count down) only run when a person asks.
export async function applyFix(eventId, fix) {
  const event = await prisma.event.findUnique({ where: { id: eventId } });
  if (!event) throw Object.assign(new Error('Show not found'), { status: 404 });
  switch (fix.action) {
    case 'set_sold': {
      const tier = await prisma.tier.findFirst({ where: { id: fix.tierId, eventId } });
      if (!tier) throw Object.assign(new Error('Tier not found'), { status: 404 });
      const to = Math.max(0, Math.min(tier.capacity, Number(fix.to) || 0));
      await prisma.tier.update({ where: { id: tier.id }, data: { soldCount: to } });
      return `${tier.name} set to ${to} sold`;
    }
    case 'void_tickets': {
      const r = await prisma.ticket.updateMany({ where: { orderId: fix.orderId, eventId, voidedAt: null }, data: { voidedAt: new Date() } });
      return `Voided ${r.count} ticket${r.count === 1 ? '' : 's'}`;
    }
    case 'expire_order': {
      const r = await prisma.order.updateMany({ where: { id: fix.orderId, status: 'pending', refundReason: null }, data: { status: 'failed' } });
      return r.count ? 'Marked the checkout failed' : 'Already settled';
    }
    case 'mark_refunded': {
      const o = await prisma.order.findUnique({ where: { id: fix.orderId }, include: { tickets: true } });
      if (!o || o.status !== 'paid') return 'Already settled';
      const live = o.tickets.filter((t) => !t.voidedAt);
      await prisma.$transaction(async (tx) => {
        await tx.order.update({ where: { id: o.id }, data: { status: 'refunded', refundedCents: Number(fix.cents) || o.totalCents, refundedAt: new Date(), refundReason: 'Refunded in Stripe' } });
        if (live.length) await tx.ticket.updateMany({ where: { id: { in: live.map((t) => t.id) } }, data: { voidedAt: new Date() } });
        const tierId = o.tierId || (await tx.tier.findFirst({ where: { eventId, name: live[0]?.tierName || '' } }))?.id;
        if (tierId && live.length) {
          const t = await tx.tier.findUnique({ where: { id: tierId } });
          await tx.tier.update({ where: { id: tierId }, data: { soldCount: Math.max(0, t.soldCount - live.length) } });
        }
      });
      return 'Marked refunded and voided its tickets';
    }
    case 'close_shifts': {
      const at = new Date(fix.at || Date.now());
      const open = await prisma.crewShift.findMany({ where: { eventSlug: event.slug, outAt: null } });
      for (const s of open) {
        const out = at > s.inAt ? at : new Date();
        const breakMins = s.breakAt ? s.breakMins + Math.max(0, Math.round((out - s.breakAt) / 60000)) : s.breakMins;
        await prisma.crewShift.update({ where: { id: s.id }, data: { outAt: out, breakAt: null, breakMins } });
      }
      return `Clocked out ${open.length} shift${open.length === 1 ? '' : 's'}`;
    }
    default:
      throw Object.assign(new Error('That fix can’t run on its own'), { status: 400 });
  }
}

// One run: check, apply the safe fixes, check again, save a snapshot.
export async function runReconciliation(eventId, { auto = false, byName = 'Subcurrent', applySafe = true, stripeCheck = true } = {}) {
  let result = await reconcileShow(eventId, { stripeCheck });
  const fixed = [];
  if (applySafe) {
    for (const i of result.issues) {
      if (i.fix?.safe) {
        try {
          fixed.push({ code: i.code, done: await applyFix(eventId, i.fix) });
        } catch (e) {
          fixed.push({ code: i.code, error: e.message });
        }
      }
    }
    if (fixed.length) result = await reconcileShow(eventId, { stripeCheck: false });
  }
  const snap = await prisma.reconciliation.create({
    data: { eventId, status: result.status, issuesJson: JSON.stringify(result.issues), totalsJson: JSON.stringify(result.totals), fixedJson: JSON.stringify(fixed), auto, byName },
  });
  return { ...result, fixed, runId: snap.id };
}

// Every show that has happened (or been cancelled) and hasn't been signed
// off, re-checked if its last run is older than maxAgeMs.
export async function autoReconcile({ maxAgeMs = 6 * HOUR, limit = 5, stripeCheck = true } = {}) {
  const cutoff = new Date(Date.now() - 6 * HOUR);
  const shows = await prisma.event.findMany({
    where: { reconciledAt: null, status: { not: 'draft' }, OR: [{ startAt: { lt: cutoff } }, { status: 'cancelled' }] },
    select: { id: true, slug: true },
  });
  const ran = [];
  for (const s of shows) {
    const last = await prisma.reconciliation.findFirst({ where: { eventId: s.id }, orderBy: { createdAt: 'desc' } });
    if (last && Date.now() - last.createdAt.getTime() < maxAgeMs) continue;
    if (ran.length >= limit) break; // the rest get picked up next time
    const r = await runReconciliation(s.id, { auto: true, byName: 'Auto', stripeCheck });
    ran.push({ slug: s.slug, status: r.status, issues: r.issues.length, fixed: r.fixed.length });
  }
  return { checked: shows.length, ran };
}

export { estimateProcessing, shiftMinutes };
