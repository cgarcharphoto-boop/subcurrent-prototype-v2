import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { app } from '../src/app.js';
import { prisma } from '../src/db.js';
import { sign } from '../src/middleware/auth.js';

// Story 2.1 — company-wide cockpit. The endpoint is company-wide, so other test
// files' events and orders also land in the totals; assertions therefore use
// this event's scoped per-event entry (deterministic) and before/after deltas
// for the shared cash figures.
let ownerToken, fanToken, fan, event;
const stamp = Date.now();
const slug = `cockpit-show-${stamp}`;

const own = (r) => r.set('Authorization', `Bearer ${ownerToken}`);
const GROSS = 20 * 3000 + 3 * 8000; // 84000

beforeAll(async () => {
  const owner = await prisma.owner.create({
    data: { email: `owner-ck-${stamp}@subcurrent.test`, name: 'CK Owner', role: 'admin', passwordHash: await bcrypt.hash('x', 4) },
  });
  ownerToken = sign({ sub: owner.id, kind: 'owner', role: 'admin' });
  event = await prisma.event.create({
    data: {
      title: 'Cockpit Night', slug, status: 'on_sale', revealMode: 'timed', dropAt: new Date(Date.now() + 86400_000),
      startAt: new Date(Date.now() + 3600_000), doorsAt: new Date(Date.now() + 1800_000),
      tiers: { create: [{ name: 'GA', priceCents: 3000, capacity: 100, soldCount: 20 }, { name: 'VIP', priceCents: 8000, capacity: 10, soldCount: 3 }] },
    },
  });
  fan = await prisma.fan.create({
    data: { email: `ck-fan-${stamp}@subcurrent.test`, name: 'CK Fan', handle: `ckfan${stamp}`.slice(0, 24), passwordHash: await bcrypt.hash('x', 4) },
  });
  fanToken = sign({ sub: fan.id, kind: 'fan' });
});

describe('owner cockpit (Story 2.1)', () => {
  it('is owner-only', async () => {
    expect((await request(app).get('/owner/books/cockpit')).status).toBe(401);
    expect((await request(app).get('/owner/books/cockpit').set('Authorization', `Bearer ${fanToken}`)).status).toBe(403);
  });

  it('breaks the company down per event, and the trend carries each show', async () => {
    await own(request(app).post('/owner/books/expenses')).send({ vendor: 'Sound Co', category: 'production', amountCents: 12000, eventSlug: slug });
    const r = await own(request(app).get('/owner/books/cockpit'));
    expect(r.status).toBe(200);

    const mine = r.body.perEvent.find((e) => e.slug === slug);
    expect(mine).toBeTruthy();
    expect(mine.gross).toBe(GROSS);
    expect(mine.sold).toBe(23);
    expect(mine.expenses).toBe(12000);
    // net is gross minus this event's expenses and costed labor, by construction.
    expect(mine.net).toBe(mine.gross - mine.expenses - mine.labor);

    expect(r.body.trend.some((t) => t.slug === slug && t.gross === GROSS)).toBe(true);
    expect(r.body.company.gross).toBeGreaterThanOrEqual(GROSS);
    expect(r.body.company.events).toBeGreaterThanOrEqual(1);
    expect(r.body.company.avgNetPerShow).toBe(Math.round(r.body.company.net / r.body.company.events));
  });

  it('per-show rows plus overhead add up to the company total, and unrated crew are named', async () => {
    const before = (await own(request(app).get('/owner/books/cockpit'))).body;
    await own(request(app).post('/owner/books/expenses')).send({ vendor: 'Storage unit', category: 'other', amountCents: 7000 });
    const unratedName = `Nobody ${stamp}`;
    await prisma.crewShift.create({ data: { byKey: `k-${stamp}`, byName: unratedName, eventSlug: slug, inAt: new Date(Date.now() - 3600_000), outAt: new Date() } });
    const r = (await own(request(app).get('/owner/books/cockpit'))).body;

    expect(r.unassigned.expenses - before.unassigned.expenses).toBe(7000);
    const sum = (k) => r.perEvent.reduce((n, e) => n + e[k], 0);
    expect(sum('expenses') + r.unassigned.expenses).toBe(r.company.expenses);
    expect(sum('labor') + r.unassigned.labor).toBe(r.company.labor);
    expect(sum('net') + r.unassigned.net).toBe(r.company.net);
    expect(r.laborUnrated).toContain(unratedName);
  });

  it('counts paid orders into the cash position', async () => {
    const before = (await own(request(app).get('/owner/books/cockpit'))).body.cash;
    await prisma.order.create({ data: { fanId: fan.id, totalCents: 15000, status: 'paid' } });
    await prisma.order.create({ data: { fanId: fan.id, totalCents: 5000, status: 'refunded' } });
    await prisma.order.create({ data: { fanId: fan.id, totalCents: 9900, status: 'pending' } });
    const after = (await own(request(app).get('/owner/books/cockpit'))).body.cash;

    // Collected = everything charged (paid + refunded); a refund is subtracted once.
    expect(after.collected - before.collected).toBe(15000 + 5000);
    expect(after.refunded - before.refunded).toBe(5000);
    expect(after.pending - before.pending).toBe(9900);
    expect(after.netCollected - before.netCollected).toBe(15000);
    expect(after.netCollected).toBe(after.collected - after.refunded);
    expect(after.position).toBe(after.netCollected - after.spent);
    expect(Number.isInteger(after.owedLabor)).toBe(true);
  });

  it('a sold-out refund (paid -> refunded) does not reduce kept cash', async () => {
    const before = (await own(request(app).get('/owner/books/cockpit'))).body.cash;
    // fulfillCheckout's sold-out path: the order is charged, then flipped to refunded.
    const o = await prisma.order.create({ data: { fanId: fan.id, totalCents: 4200, status: 'paid' } });
    await prisma.order.update({ where: { id: o.id }, data: { status: 'refunded' } });
    const after = (await own(request(app).get('/owner/books/cockpit'))).body.cash;
    expect(after.netCollected - before.netCollected).toBe(0);
    expect(after.refunded - before.refunded).toBe(4200);
    expect(after.collected - before.collected).toBe(4200);
  });
});
