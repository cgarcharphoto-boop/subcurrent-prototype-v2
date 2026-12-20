import { prisma } from '../db.js';
import { refund as stripeRefund } from './payments.js';
import { notifyFan } from './push.js';
import { touchFan, crmSafe, upsertContact, refreshContact } from './crm.js';

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

const dollars = (c) => '$' + (c / 100).toFixed(2);

// Refund one order: money back through Stripe (or noted for cash), its tickets
// voided so they no longer scan, and the seats go back on sale.
// keepFee refunds the face value only; the service fee stays with Subcurrent.
export async function refundOrder(orderId, { keepFee = false, reason = 'Refunded by the team', notify = true } = {}) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { tickets: true } });
  if (!order) throw httpError(404, 'Order not found');
  if (order.status !== 'paid') throw httpError(409, order.status === 'refunded' ? 'This order was already refunded' : 'Only paid orders can be refunded');
  const amount = keepFee ? order.subtotalCents || order.totalCents : order.totalCents;
  let stripe = null;
  if (amount > 0 && order.method !== 'cash') {
    // Whole-order refunds leave the amount off, so legacy orders without a split still refund in full.
    stripe = await stripeRefund(order.paymentRef, amount === order.totalCents ? undefined : amount, `refund-${order.id}`);
  }
  const now = new Date();
  const live = order.tickets.filter((t) => !t.voidedAt);
  // Comp tickets never counted toward a tier's sales, so they don't give seats back.
  const seats = order.source === 'comp' ? 0 : order.source === 'box_office' ? order.qty : live.length;
  await prisma.$transaction(async (tx) => {
    const won = await tx.order.updateMany({
      where: { id: order.id, status: 'paid' },
      data: { status: 'refunded', refundedCents: amount, refundedAt: now, refundReason: reason },
    });
    if (won.count === 0) throw httpError(409, 'This order was already refunded');
    if (live.length) await tx.ticket.updateMany({ where: { id: { in: live.map((t) => t.id) } }, data: { voidedAt: now } });
    const tierId = order.tierId || (await tierFor(tx, order, live));
    if (seats && tierId) {
      const tier = await tx.tier.findUnique({ where: { id: tierId } });
      if (tier) await tx.tier.update({ where: { id: tierId }, data: { soldCount: Math.max(0, tier.soldCount - seats) } });
    }
  });
  if (order.fanId) {
    await touchFan(order.fanId);
    await crmSafe(async () => {
      const c = await prisma.contact.findUnique({ where: { fanId: order.fanId } });
      if (c) await prisma.crmActivity.create({ data: { contactId: c.id, kind: 'refund', text: `Refunded ${dollars(amount)}: ${reason}`, byName: 'Subcurrent' } });
    });
    if (notify && amount > 0) await notifyFan(order.fanId, { title: 'Refund on its way', body: `${dollars(amount)} back to your card. ${reason}`, url: './' }).catch(() => null);
  } else if (order.buyerEmail || order.buyerPhone) {
    await crmSafe(async () => {
      const c = await upsertContact({ email: order.buyerEmail, phone: order.buyerPhone, name: order.buyerName, source: 'box_office' });
      if (c) await refreshContact(c.id);
    });
  }
  return { orderId: order.id, refundedCents: amount, voided: live.length, seats, stripe: stripe ? (stripe.mock ? 'mock' : stripe.id) : 'none' };
}

// Older orders don't record their tier; find it from the ticket name.
async function tierFor(tx, order, tickets) {
  const name = tickets[0]?.tierName;
  const eventId = order.eventId || tickets[0]?.eventId;
  if (!name || !eventId) return null;
  const t = await tx.tier.findFirst({ where: { eventId, name } });
  return t?.id || null;
}

// Cancel a show: refund every paid order in full, void every ticket, tell
// every holder. Stripe failures are reported per order, not thrown, so one
// bad refund never stops the rest.
export async function cancelShow(eventId, { reason, by }) {
  const event = await prisma.event.findUnique({ where: { id: eventId } });
  if (!event) throw httpError(404, 'Show not found');
  if (event.status === 'cancelled') throw httpError(409, 'This show is already cancelled');
  await prisma.event.update({ where: { id: event.id }, data: { status: 'cancelled', cancelledAt: new Date(), cancelReason: reason || null, reconciledBy: null } });

  // Orders from before orders recorded their show are found through their tickets.
  const viaTickets = await prisma.ticket.findMany({ where: { eventId: event.id, orderId: { not: null } }, select: { orderId: true }, distinct: ['orderId'] });
  const orders = await prisma.order.findMany({
    where: { status: 'paid', OR: [{ eventId: event.id }, { id: { in: viaTickets.map((t) => t.orderId) } }] },
  });
  const why = `${event.title} was cancelled${reason ? ': ' + reason : ''}.`;
  const done = [];
  const failed = [];
  for (const o of orders) {
    try {
      done.push(await refundOrder(o.id, { reason: why, notify: false }));
    } catch (e) {
      failed.push({ orderId: o.id, error: e.message });
    }
  }
  // Tickets without an order (transfers in from elsewhere, seeded data) are voided too.
  const loose = await prisma.ticket.updateMany({ where: { eventId: event.id, voidedAt: null }, data: { voidedAt: new Date() } });

  const holders = await prisma.ticket.findMany({ where: { eventId: event.id }, select: { fanId: true }, distinct: ['fanId'] });
  const refundedBy = new Map();
  for (const d of done) {
    const o = orders.find((x) => x.id === d.orderId);
    if (o?.fanId) refundedBy.set(o.fanId, (refundedBy.get(o.fanId) || 0) + d.refundedCents);
  }
  let pushed = 0;
  for (const h of holders) {
    const amt = refundedBy.get(h.fanId);
    const r = await notifyFan(h.fanId, { title: 'Show cancelled', body: why + (amt ? ` ${dollars(amt)} is on its way back to your card.` : ''), url: './' }).catch(() => null);
    pushed += r?.sent || 0;
  }
  return {
    event: { id: event.id, slug: event.slug, title: event.title, status: 'cancelled' },
    refunded: done.length,
    refundedCents: done.reduce((n, d) => n + d.refundedCents, 0),
    failed,
    voidedLoose: loose.count,
    holders: holders.length,
    pushed,
    by,
  };
}
