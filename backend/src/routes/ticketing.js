import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../db.js';
import { requireOwner } from '../middleware/auth.js';
import { asyncRoute } from '../middleware/errors.js';
import { quote, venueFee } from '../services/fees.js';
import { refundOrder, cancelShow } from '../services/refunds.js';
import { newQrSecret } from '../services/tickets.js';
import { notifyFan } from '../services/push.js';
import { moveDoor } from '../services/door.js';
import { normEmail, normPhone, upsertContact, refreshContact, touchFan, crmSafe } from '../services/crm.js';
import { paymentsLive } from '../services/payments.js';

// Subcurrent as its own ticket outlet: the deal with the venue, the fan fee,
// every order with who bought it, refunds, cancelling with refunds, walk-up
// sales at the box office, and comps.
export const ticketingRouter = Router();
ticketingRouter.use(requireOwner);

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}
const by = (req) => (req.auth.role === 'admin' ? 'Owner' : 'Team');

async function showOr404(id) {
  const e = await prisma.event.findFirst({ where: { OR: [{ id }, { slug: id }] }, include: { tiers: true } });
  if (!e) throw httpError(404, 'Show not found');
  return e;
}

function shapeOrder(o, fanName) {
  return {
    id: o.id, status: o.status, source: o.source, method: o.method, qty: o.qty || o.tickets?.length || 0,
    totalCents: o.totalCents, subtotalCents: o.subtotalCents, feeCents: o.feeCents, processorFeeCents: o.processorFeeCents,
    refundedCents: o.refundedCents, refundedAt: o.refundedAt, refundReason: o.refundReason,
    buyer: o.buyerName || fanName || null, email: o.buyerEmail, phone: o.buyerPhone, fanId: o.fanId,
    tier: o.tierName, tickets: o.tickets?.length ?? 0, checkedIn: o.tickets?.filter((t) => t.checkedInAt).length ?? 0,
    paymentRef: o.paymentRef ? (o.paymentRef.startsWith('mock_') ? 'mock' : o.paymentRef) : null,
    createdAt: o.createdAt,
  };
}

ticketingRouter.get(
  '/:id',
  asyncRoute(async (req, res) => {
    const e = await showOr404(req.params.id);
    const viaTickets = await prisma.ticket.findMany({ where: { eventId: e.id, orderId: { not: null } }, select: { orderId: true }, distinct: ['orderId'] });
    const orders = await prisma.order.findMany({
      where: { OR: [{ eventId: e.id }, { id: { in: viaTickets.map((t) => t.orderId) } }] },
      include: { tickets: true, fan: { select: { name: true, email: true, phone: true } } },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    const tierName = new Map(e.tiers.map((t) => [t.id, t.name]));
    const face = e.tiers.reduce((n, t) => n + t.soldCount * t.priceCents, 0);
    const sample = e.tiers.find((t) => t.priceCents > 0);
    res.json({
      event: { id: e.id, slug: e.slug, title: e.title, status: e.status, startAt: e.startAt, venueName: e.venueName, cancelledAt: e.cancelledAt, cancelReason: e.cancelReason, reconciledAt: e.reconciledAt },
      deal: { venueFeeCents: e.venueFeeCents, venueFeePct: e.venueFeePct, fanFeeBps: e.fanFeeBps, fanFeeCents: e.fanFeeCents, venueOwes: venueFee(e, face), example: sample ? { tier: sample.name, ...quote(sample.priceCents, 1, e) } : null },
      tiers: e.tiers.map((t) => ({ id: t.id, name: t.name, priceCents: t.priceCents, capacity: t.capacity, sold: t.soldCount, salesOpen: t.salesOpen, feeEachCents: quote(t.priceCents, 1, e).feeEachCents })),
      orders: orders.map((o) => shapeOrder({ ...o, tierName: tierName.get(o.tierId) || o.tickets[0]?.tierName, buyerEmail: o.buyerEmail || o.fan?.email, buyerPhone: o.buyerPhone || o.fan?.phone }, o.fan?.name)),
      cardsLive: paymentsLive,
    });
  })
);

const dealSchema = z.object({
  venueFeeCents: z.number().int().min(0).max(100_000_000).optional(),
  venueFeePct: z.number().int().min(0).max(100).optional(),
  fanFeeBps: z.number().int().min(0).max(3000).optional(),
  fanFeeCents: z.number().int().min(0).max(5000).optional(),
});

ticketingRouter.patch(
  '/:id/deal',
  asyncRoute(async (req, res) => {
    const body = dealSchema.parse(req.body || {});
    const e = await showOr404(req.params.id);
    const u = await prisma.event.update({ where: { id: e.id }, data: body, include: { tiers: true } });
    const face = u.tiers.reduce((n, t) => n + t.soldCount * t.priceCents, 0);
    res.json({ venueFeeCents: u.venueFeeCents, venueFeePct: u.venueFeePct, fanFeeBps: u.fanFeeBps, fanFeeCents: u.fanFeeCents, venueOwes: venueFee(u, face) });
  })
);

const refundSchema = z.object({ keepFee: z.boolean().optional(), reason: z.string().trim().max(200).optional() });

ticketingRouter.post(
  '/orders/:orderId/refund',
  asyncRoute(async (req, res) => {
    const body = refundSchema.parse(req.body || {});
    res.json(await refundOrder(req.params.orderId, { keepFee: body.keepFee, reason: body.reason || 'Refunded by the team' }));
  })
);

ticketingRouter.post(
  '/:id/cancel',
  asyncRoute(async (req, res) => {
    const { reason } = z.object({ reason: z.string().trim().max(200).optional() }).parse(req.body || {});
    const e = await showOr404(req.params.id);
    res.json(await cancelShow(e.id, { reason, by: by(req) }));
  })
);

// Walk-up sale at the door. Face value only (no fan fee in person); counts
// toward the tier and, by default, admits them at the door right away.
const boxSchema = z.object({
  tierId: z.string(),
  qty: z.number().int().min(1).max(20),
  method: z.enum(['cash', 'card']).default('cash'),
  name: z.string().trim().max(80).optional(),
  email: z.string().trim().max(120).optional(),
  phone: z.string().trim().max(30).optional(),
  smsOptIn: z.boolean().optional(),
  admit: z.boolean().default(true),
});

ticketingRouter.post(
  '/:id/box-office',
  asyncRoute(async (req, res) => {
    const body = boxSchema.parse(req.body);
    const e = await showOr404(req.params.id);
    if (e.status === 'cancelled') throw httpError(409, 'This show was cancelled');
    const tier = e.tiers.find((t) => t.id === body.tierId);
    if (!tier) throw httpError(404, 'Tier not found for this show');
    if (tier.soldCount + body.qty > tier.capacity) throw httpError(409, `Only ${tier.capacity - tier.soldCount} left in ${tier.name}`);
    const email = normEmail(body.email);
    const phone = normPhone(body.phone);
    const fan = email ? await prisma.fan.findUnique({ where: { email } }) : phone ? await prisma.fan.findUnique({ where: { phone } }) : null;
    const total = tier.priceCents * body.qty;
    const order = await prisma.$transaction(async (tx) => {
      const t = await tx.tier.findUnique({ where: { id: tier.id } });
      if (t.soldCount + body.qty > t.capacity) throw httpError(409, `Only ${t.capacity - t.soldCount} left in ${t.name}`);
      await tx.tier.update({ where: { id: t.id }, data: { soldCount: { increment: body.qty } } });
      return tx.order.create({
        data: {
          fanId: fan?.id || null, totalCents: total, subtotalCents: total, feeCents: 0, status: 'paid', paymentRef: `box_${Date.now()}`,
          eventId: e.id, tierId: t.id, qty: body.qty, source: 'box_office', method: body.method,
          buyerName: body.name || fan?.name || null, buyerEmail: email, buyerPhone: phone,
        },
      });
    });
    let door = null;
    if (body.admit) door = await moveDoor(e.id, body.qty, { key: 'owner:' + req.auth.sub, name: 'Box office' });
    await crmSafe(async () => {
      if (fan) return touchFan(fan.id, { phone, smsOptIn: body.smsOptIn });
      const c = await upsertContact({ email, phone, name: body.name, source: 'box_office', sourceDetail: e.title, smsOptIn: body.smsOptIn });
      if (c) await refreshContact(c.id);
    });
    res.status(201).json({ order: shapeOrder({ ...order, tierName: tier.name }), door: door?.state || null, held: Boolean(door?.refused) });
  })
);

// A free ticket into a fan's account, by @handle or email. Comps don't count
// as sales (no money, no seat taken from a tier's count) but do scan.
const compSchema = z.object({
  to: z.string().trim().min(2).max(120),
  tierId: z.string(),
  qty: z.number().int().min(1).max(10).default(1),
  note: z.string().trim().max(120).optional(),
});

ticketingRouter.post(
  '/:id/comp',
  asyncRoute(async (req, res) => {
    const body = compSchema.parse(req.body);
    const e = await showOr404(req.params.id);
    if (e.status === 'cancelled') throw httpError(409, 'This show was cancelled');
    const tier = e.tiers.find((t) => t.id === body.tierId);
    if (!tier) throw httpError(404, 'Tier not found for this show');
    const key = body.to.replace(/^@/, '').toLowerCase();
    const fan = key.includes('@') ? await prisma.fan.findUnique({ where: { email: key } }) : await prisma.fan.findUnique({ where: { handle: key } });
    if (!fan) throw httpError(404, 'No fan with that @handle or email. They need the app first.');
    const order = await prisma.order.create({
      data: {
        fanId: fan.id, totalCents: 0, subtotalCents: 0, feeCents: 0, status: 'paid', paymentRef: `comp_${Date.now()}`,
        eventId: e.id, tierId: tier.id, qty: body.qty, source: 'comp', buyerName: fan.name, refundReason: body.note || null,
      },
    });
    for (let i = 0; i < body.qty; i++) {
      await prisma.ticket.create({ data: { eventId: e.id, fanId: fan.id, orderId: order.id, tierName: `${tier.name} (comp)`, holderName: fan.name, qrSecret: newQrSecret() } });
    }
    await touchFan(fan.id);
    const push = await notifyFan(fan.id, { title: 'You’re on the list', body: `${body.qty > 1 ? body.qty + ' tickets' : 'A ticket'} to ${e.title}, on us. It’s in your tickets.`, url: './' }).catch(() => null);
    res.status(201).json({ order: shapeOrder({ ...order, tierName: tier.name + ' (comp)' }), to: { name: fan.name, handle: fan.handle }, push });
  })
);
