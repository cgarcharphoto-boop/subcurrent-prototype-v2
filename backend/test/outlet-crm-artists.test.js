import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { app } from '../src/app.js';
import { prisma } from '../src/db.js';
import { sign } from '../src/middleware/auth.js';
import { currentCode } from '../src/services/tickets.js';
import { feePerTicket } from '../src/services/fees.js';

let ownerToken, event, ga, vip, fanA, fanB, fanC;
const stamp = Date.now();
const slug = `outlet-${stamp}`;

async function makeFan(tag) {
  const fan = await prisma.fan.create({
    data: { email: `${tag}-${stamp}@subcurrent.test`, name: tag.toUpperCase(), handle: `${tag}${stamp}`.slice(0, 24), passwordHash: await bcrypt.hash('x', 4) },
  });
  return { ...fan, token: sign({ sub: fan.id, kind: 'fan' }) };
}
const own = (r) => r.set('Authorization', `Bearer ${ownerToken}`);
const as = (f, r) => r.set('Authorization', `Bearer ${f.token}`);

beforeAll(async () => {
  const owner = await prisma.owner.create({ data: { email: `owner-outlet-${stamp}@subcurrent.test`, name: 'Outlet Owner', role: 'admin', passwordHash: await bcrypt.hash('x', 4) } });
  ownerToken = sign({ sub: owner.id, kind: 'owner', role: 'admin' });
  const kaya = await prisma.artist.create({ data: { name: `Kaya ${stamp}` } });
  const rho = await prisma.artist.create({ data: { name: `Rho ${stamp}` } });
  const doors = new Date(Date.now() - 60 * 60_000);
  event = await prisma.event.create({
    data: {
      title: 'Outlet Night', slug, status: 'on_sale', startAt: new Date(Date.now() - 30 * 60_000), doorsAt: doors,
      tiers: { create: [{ name: 'GA', priceCents: 2000, capacity: 100 }, { name: 'VIP', priceCents: 5000, capacity: 10 }] },
      lineup: { create: [
        { artistId: rho.id, startTime: doors, sortOrder: 1 },
        { artistId: kaya.id, startTime: new Date(Date.now() - 20 * 60_000), sortOrder: 0 },
      ] },
    },
    include: { tiers: true },
  });
  ga = event.tiers.find((t) => t.name === 'GA');
  vip = event.tiers.find((t) => t.name === 'VIP');
  event.kaya = kaya;
  event.rho = rho;
  [fanA, fanB, fanC] = await Promise.all([makeFan('ana'), makeFan('bo'), makeFan('cy')]);
});

const buy = (f, tier, qty, extra = {}) => as(f, request(app).post('/tickets/purchase')).send({ eventId: event.id, tierId: tier.id, qty, holderName: f.name, ...extra });

describe('own ticket outlet: fan fee', () => {
  it('quotes face plus the service fee, and charges it', async () => {
    const q = await request(app).get(`/tickets/quote?tierId=${ga.id}&qty=2`);
    expect(q.status).toBe(200);
    const each = feePerTicket(2000, event); // 8% + $1 = $2.60
    expect(each).toBe(260);
    expect(q.body).toMatchObject({ subtotalCents: 4000, feeCents: 520, totalCents: 4520 });
    const r = await buy(fanA, ga, 2, { phone: '(720) 555-0199', smsOptIn: true });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ totalCents: 4520, feeCents: 520 });
    const o = await prisma.order.findUnique({ where: { id: r.body.orderId } });
    expect(o).toMatchObject({ eventId: event.id, tierId: ga.id, qty: 2, subtotalCents: 4000, feeCents: 520, buyerPhone: '+17205550199' });
  });

  it('puts the venue fee and the fees in the show P&L', async () => {
    await own(request(app).patch(`/owner/shows/${event.id}/deal`)).send({ venueFeeCents: 50000, venueFeePct: 10 }).expect(200);
    await buy(fanB, vip, 1);
    const p = (await own(request(app).get(`/owner/books/pnl?event=${slug}`))).body;
    expect(p.revenue.face).toBe(4000 + 5000);
    expect(p.revenue.fees).toBe(520 + feePerTicket(5000, event));
    expect(p.venue.total).toBe(50000 + 900); // flat + 10% of face
    expect(p.processing.total).toBeGreaterThan(0); // estimated on mock payments
    expect(p.net).toBe(p.revenue.gross - p.venue.total - p.processing.total - p.expenses.total - p.labor.total);
    const ck = (await own(request(app).get('/owner/books/cockpit'))).body;
    const row = ck.perEvent.find((e) => e.slug === slug);
    expect(row.venue).toBe(50900);
  });
});

describe('refunds and cancelling', () => {
  it('refunds an order: tickets void, seats go back, the door refuses them', async () => {
    const r = await buy(fanC, ga, 1);
    const tickets = await prisma.ticket.findMany({ where: { orderId: r.body.orderId } });
    const before = (await prisma.tier.findUnique({ where: { id: ga.id } })).soldCount;
    const ref = await own(request(app).post(`/owner/shows/orders/${r.body.orderId}/refund`)).send({ keepFee: true, reason: 'Can’t make it' });
    expect(ref.status).toBe(200);
    expect(ref.body).toMatchObject({ refundedCents: 2000, voided: 1, seats: 1 });
    expect((await prisma.tier.findUnique({ where: { id: ga.id } })).soldCount).toBe(before - 1);
    const scan = await own(request(app).post('/owner/scan')).send({ ticketId: tickets[0].id, code: currentCode(tickets[0].qrSecret), eventId: event.id });
    expect(scan.body.result).toBe('voided');
    // Face-only refund: the fee stays in the P&L.
    const p = (await own(request(app).get(`/owner/books/pnl?event=${slug}`))).body;
    expect(p.revenue.refunds).toBe(2000);
    expect((await own(request(app).post(`/owner/shows/orders/${r.body.orderId}/refund`)).send({})).status).toBe(409);
  });

  it('cancels a show with refunds for everyone', async () => {
    const show = await prisma.event.create({
      data: { title: 'Doomed Night', slug: `doomed-${stamp}`, status: 'on_sale', startAt: new Date(Date.now() + 86400_000), doorsAt: new Date(Date.now() + 86000_000), tiers: { create: [{ name: 'GA', priceCents: 1500, capacity: 50 }] } },
      include: { tiers: true },
    });
    await as(fanA, request(app).post('/tickets/purchase')).send({ eventId: show.id, tierId: show.tiers[0].id, qty: 2, holderName: 'A' }).expect(201);
    await as(fanB, request(app).post('/tickets/purchase')).send({ eventId: show.id, tierId: show.tiers[0].id, qty: 1, holderName: 'B' }).expect(201);
    const c = await own(request(app).post(`/owner/shows/${show.id}/cancel`)).send({ reason: 'Venue flooded' });
    expect(c.status).toBe(200);
    expect(c.body).toMatchObject({ refunded: 2, holders: 2, failed: [] });
    expect(c.body.refundedCents).toBe(3 * (1500 + feePerTicket(1500, show)));
    expect(await prisma.ticket.count({ where: { eventId: show.id, voidedAt: null } })).toBe(0);
    expect((await request(app).get('/events')).body.some((e) => e.slug === show.slug)).toBe(false);
    expect((await request(app).get(`/events/${show.slug}`)).body.status).toBe('cancelled');
    const sale = await as(fanC, request(app).post('/tickets/purchase')).send({ eventId: show.id, tierId: show.tiers[0].id, qty: 1, holderName: 'C' });
    expect(sale.status).toBe(409);
    expect((await own(request(app).post(`/owner/shows/${show.id}/cancel`)).send({})).status).toBe(409);
  });
});

describe('box office and comps', () => {
  it('sells at the door with no fee and puts the buyer in the CRM', async () => {
    const r = await own(request(app).post(`/owner/shows/${event.id}/box-office`)).send({ tierId: ga.id, qty: 2, method: 'cash', name: 'Walk Up', phone: '303-555-0142', smsOptIn: true });
    expect(r.status).toBe(201);
    expect(r.body.order).toMatchObject({ totalCents: 4000, feeCents: 0, source: 'box_office', method: 'cash' });
    const c = await prisma.contact.findFirst({ where: { phone: '+13035550142' } });
    expect(c).toMatchObject({ source: 'box_office', smsOptIn: true, ticketsCount: 2 });
  });

  it('comps a ticket to a fan by handle without counting it as a sale', async () => {
    const before = (await prisma.tier.findUnique({ where: { id: vip.id } })).soldCount;
    const r = await own(request(app).post(`/owner/shows/${event.id}/comp`)).send({ to: '@' + fanC.handle, tierId: vip.id });
    expect(r.status).toBe(201);
    expect((await prisma.tier.findUnique({ where: { id: vip.id } })).soldCount).toBe(before);
    expect(await prisma.ticket.count({ where: { fanId: fanC.id, tierName: 'VIP (comp)' } })).toBe(1);
    expect((await own(request(app).post(`/owner/shows/${event.id}/comp`)).send({ to: '@nobody-here', tierId: vip.id })).status).toBe(404);
  });

  it('lists every order with the buyer', async () => {
    const r = await own(request(app).get(`/owner/shows/${slug}`));
    expect(r.status).toBe(200);
    expect(r.body.deal).toMatchObject({ venueFeeCents: 50000, venueFeePct: 10 });
    expect(r.body.orders.some((o) => o.source === 'box_office' && o.buyer === 'Walk Up')).toBe(true);
    expect(r.body.orders.some((o) => o.status === 'refunded')).toBe(true);
  });
});

describe('show reconciliation', () => {
  it('finds a count that drifted from the tickets, and fixes it on request', async () => {
    await prisma.tier.update({ where: { id: vip.id }, data: { soldCount: { increment: 3 } } });
    const r = await own(request(app).get(`/owner/reconcile/${event.id}`));
    expect(r.status).toBe(200);
    const drift = r.body.issues.find((i) => i.code === 'tier_count' && /VIP/.test(i.title));
    expect(drift).toBeTruthy();
    expect(drift.fix.safe).toBe(false); // lowering revenue waits for a person
    expect(r.body.totals.venue).toBeGreaterThan(50000);
    const f = await own(request(app).post(`/owner/reconcile/${event.id}/fix`)).send(drift.fix);
    expect(f.status).toBe(200);
    expect(f.body.issues.some((i) => i.code === 'tier_count' && /VIP/.test(i.title))).toBe(false);
  });

  it('runs on its own and applies safe fixes: stale checkouts and open shifts', async () => {
    const past = await prisma.event.create({ data: { title: 'Last Week', slug: `lastweek-${stamp}`, status: 'on_sale', startAt: new Date(Date.now() - 3 * 86400_000), doorsAt: new Date(Date.now() - 3 * 86400_000), tiers: { create: [{ name: 'GA', priceCents: 1000, capacity: 10 }] } } });
    const stale = await prisma.order.create({ data: { fanId: fanA.id, eventId: past.id, totalCents: 1000, status: 'pending', createdAt: new Date(Date.now() - 2 * 3600_000) } });
    await prisma.crewShift.create({ data: { eventSlug: past.slug, byKey: 'k', byName: 'Night Owl', inAt: new Date(Date.now() - 3 * 86400_000) } });
    const run = await own(request(app).post(`/owner/reconcile/${past.id}/run`));
    expect(run.status).toBe(200);
    expect(run.body.fixed.map((f) => f.code).sort()).toEqual(['open_shifts', 'stale_pending']);
    expect((await prisma.order.findUnique({ where: { id: stale.id } })).status).toBe('failed');
    expect(await prisma.crewShift.count({ where: { eventSlug: past.slug, outAt: null } })).toBe(0);
    expect(run.body.issues.some((i) => i.code === 'venue_fee_missing')).toBe(true);
    const list = await own(request(app).get('/owner/reconcile'));
    expect(list.body.shows.find((s) => s.slug === past.slug).last.status).toBe('needs_review');
  });

  it('signs off, and wants a note while errors are open', async () => {
    const t = await prisma.ticket.findFirst({ where: { eventId: event.id, voidedAt: { not: null } } });
    await prisma.ticket.update({ where: { id: t.id }, data: { voidedAt: null } }); // a refunded ticket that scans again
    const blocked = await own(request(app).post(`/owner/reconcile/${event.id}/signoff`)).send({});
    expect(blocked.status).toBe(409);
    const ok = await own(request(app).post(`/owner/reconcile/${event.id}/signoff`)).send({ note: 'Checked with the door' });
    expect(ok.status).toBe(200);
    expect(ok.body.event.reconciledAt).toBeTruthy();
    const csv = await own(request(app).get(`/owner/reconcile/${event.id}/settlement.csv`));
    expect(csv.text).toMatch(/Venue fee/);
    expect((await request(app).get('/cron/reconcile')).status).toBe(503); // no CRON_SECRET in tests
  });
});

describe('CRM', () => {
  it('fills itself from sign-ups and checkout', async () => {
    const s = await request(app).post('/auth/fan/signup').send({ email: `newbie-${stamp}@subcurrent.test`, password: 'longenough1', name: 'Newbie', phone: '7205550123' });
    expect(s.status).toBe(201);
    const c = await prisma.contact.findUnique({ where: { fanId: s.body.fan.id } });
    expect(c).toMatchObject({ source: 'app', phone: '+17205550123' });
    const a = await prisma.contact.findUnique({ where: { fanId: fanA.id } });
    expect(a).toMatchObject({ phone: '+17205550199', smsOptIn: true, ordersCount: 1 }); // the other was refunded when its show was cancelled
    expect(a.spendCents).toBeGreaterThan(4000);
  });

  it('lists, segments, searches and exports', async () => {
    const r = await own(request(app).get('/owner/crm/contacts?sync=1&q=ana'));
    expect(r.status).toBe(200);
    expect(r.body.contacts.some((c) => c.fanId === fanA.id)).toBe(true);
    expect(r.body.contacts[0].rfm.score).toBeGreaterThan(0);
    expect(r.body.segments.sms).toBeGreaterThan(0);
    const w = await own(request(app).get('/owner/crm/contacts?segment=walkups'));
    expect(w.body.contacts.every((c) => c.source === 'box_office')).toBe(true);
    const csv = await own(request(app).get('/owner/crm/export.csv?segment=sms'));
    expect(csv.text.split('\n')[0]).toMatch(/^Name,Email,Phone/);
    expect((await request(app).get('/owner/crm/contacts')).status).toBe(401);
  });

  it('keeps notes, tasks, tags and a timeline', async () => {
    const c = await prisma.contact.findUnique({ where: { fanId: fanA.id } });
    await own(request(app).patch(`/owner/crm/contacts/${c.id}`)).send({ tags: ['street team', 'bass'] }).expect(200);
    await own(request(app).post(`/owner/crm/contacts/${c.id}/activity`)).send({ kind: 'note', text: 'Brought six friends' }).expect(201);
    const task = await own(request(app).post(`/owner/crm/contacts/${c.id}/activity`)).send({ kind: 'task', text: 'Offer street-team code', dueAt: new Date(Date.now() + 86400_000).toISOString() });
    const d = await own(request(app).get(`/owner/crm/contacts/${c.id}`));
    expect(d.body.contact.tags).toEqual(['street team', 'bass']);
    expect(d.body.timeline.some((t) => t.kind === 'purchase')).toBe(true);
    expect(d.body.timeline.some((t) => t.text === 'Brought six friends')).toBe(true);
    expect((await own(request(app).get('/owner/crm/tasks'))).body.some((t) => t.id === task.body.id)).toBe(true);
    await own(request(app).post(`/owner/crm/tasks/${task.body.id}/done`)).expect(200);
    expect((await own(request(app).patch(`/owner/crm/contacts/${c.id}`)).send({ phone: '12' })).status).toBe(400);
  });

  it('imports a partner export and messages a segment', async () => {
    const imp = await own(request(app).post('/owner/crm/import')).send({ source: 'Partner export', rows: [{ name: 'Imported One', email: `imp1-${stamp}@x.test`, smsOptIn: true, phone: '7205550777' }, { name: 'No contact info' }, { email: `ana-${stamp}@subcurrent.test` }] });
    expect(imp.body).toMatchObject({ added: 1, updated: 1, skipped: 1 });
    const dry = await own(request(app).post('/owner/crm/send')).send({ channel: 'sms', text: 'Doors at 9', segment: 'sms', dryRun: true });
    expect(dry.body.reachable).toBeGreaterThan(0);
    expect(dry.body.live).toBe(false);
    const sent = await own(request(app).post('/owner/crm/send')).send({ channel: 'sms', text: 'Doors at 9', segment: 'sms' });
    expect(sent.body.sent).toBe(dry.body.reachable);
    expect(sent.body.simulated).toBe(true);
    const c = await prisma.contact.findUnique({ where: { email: `imp1-${stamp}@x.test` } });
    expect(await prisma.crmActivity.count({ where: { contactId: c.id, kind: 'sms' } })).toBe(1);
  });
});

describe('fans and artists', () => {
  it('Track ID: taps become one moment, routed to whoever was playing, answered once for all', async () => {
    const a = await as(fanA, request(app).post(`/artists/track-ids/${slug}`)).send({ note: 'the one with the vocal chop' });
    expect(a.status).toBe(201);
    expect(a.body.playing).toBe(event.kaya.name); // Kaya's set started 20 minutes ago
    await as(fanB, request(app).post(`/artists/track-ids/${slug}`)).send({}).expect(201);
    const again = await as(fanA, request(app).post(`/artists/track-ids/${slug}`)).send({});
    expect(again.body.already).toBe(true);
    const board = (await request(app).get(`/artists/track-ids/${slug}`)).body;
    expect(board.window.live).toBe(true);
    expect(board.moments).toHaveLength(1);
    expect(board.moments[0]).toMatchObject({ asks: 2, artist: event.kaya.name });

    const code = (await own(request(app).post(`/owner/artists/${event.kaya.id}/code`))).body.code;
    expect(code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    const login = await request(app).post('/artist/login').send({ code: code.toLowerCase() });
    expect(login.status).toBe(200);
    const art = (r) => r.set('Authorization', `Bearer ${login.body.token}`);
    const me = await art(request(app).get('/artist/me'));
    expect(me.body.shows[0].moments[0].asks).toBe(2);
    const ans = await art(request(app).post(`/artist/track-ids/${slug}`)).send({ title: 'Undertow (VIP)', byArtist: 'Kaya', requestIds: board.moments[0].ids });
    expect(ans.status).toBe(201);
    expect(ans.body.told).toBe(2);
    const after = (await as(fanA, request(app).get(`/artists/track-ids/${slug}`))).body;
    expect(after.moments[0].answer).toMatchObject({ title: 'Undertow (VIP)', fromArtist: true });
    expect(after.moments[0].mine).toBe(true);
    // A late tap on an answered moment gets the answer at once.
    const late = await as(fanC, request(app).post(`/artists/track-ids/${slug}`)).send({});
    expect(late.body.answer.title).toBe('Undertow (VIP)');
    // Rotating the code signs the old session out.
    await own(request(app).post(`/owner/artists/${event.kaya.id}/code`)).expect(200);
    expect((await art(request(app).get('/artist/me'))).status).toBe(401);
  });

  it('Ask the artist: fans ask and upvote, the artist answers in public', async () => {
    const q1 = await as(fanA, request(app).post(`/artists/${event.rho.id}/questions`)).send({ text: 'What synth is that lead on?' });
    const q2 = await as(fanB, request(app).post(`/artists/${event.rho.id}/questions`)).send({ text: 'Will you play Denver again?' });
    expect(q1.status).toBe(201);
    await as(fanC, request(app).post(`/artists/questions/${q2.body.id}/vote`)).expect(200);
    const v = await as(fanA, request(app).post(`/artists/questions/${q2.body.id}/vote`));
    expect(v.body).toMatchObject({ votes: 2, voted: true });
    const page = await as(fanA, request(app).get(`/artists/${event.rho.id}`));
    expect(page.body.questions[0].id).toBe(q2.body.id); // most votes first
    expect(page.body.questions[0].voted).toBe(true);
    const code = (await own(request(app).post(`/owner/artists/${event.rho.id}/code`))).body.code;
    const tok = (await request(app).post('/artist/login').send({ code })).body.token;
    const a = await request(app).post(`/artist/questions/${q1.body.id}/answer`).set('Authorization', `Bearer ${tok}`).send({ answer: 'A Peak, through a lot of distortion.' });
    expect(a.status).toBe(200);
    expect((await request(app).get(`/artists/${event.rho.id}`)).body.questions.find((q) => q.id === q1.body.id).answer).toMatch(/Peak/);
    // Another artist can't answer Rho's questions.
    const kayaCode = (await own(request(app).post(`/owner/artists/${event.kaya.id}/code`))).body.code;
    const kTok = (await request(app).post('/artist/login').send({ code: kayaCode })).body.token;
    expect((await request(app).post(`/artist/questions/${q2.body.id}/answer`).set('Authorization', `Bearer ${kTok}`).send({ answer: 'x' })).status).toBe(404);
    const list = await as(fanA, request(app).get('/artists'));
    expect(list.body.some((x) => x.id === event.rho.id)).toBe(true);
  });

  it('attended-only artist posts reach only fans who were scanned in', async () => {
    const t = await prisma.ticket.findFirst({ where: { fanId: fanB.id, eventId: event.id, voidedAt: null } });
    await prisma.ticket.update({ where: { id: t.id }, data: { checkedInAt: new Date() } });
    const code = (await own(request(app).post(`/owner/artists/${event.kaya.id}/code`))).body.code;
    const tok = (await request(app).post('/artist/login').send({ code })).body.token;
    const p = await request(app).post('/artist/posts').set('Authorization', `Bearer ${tok}`).send({ text: `Unreleased ID from last night ${stamp}`, eventSlug: slug, audience: 'attended' });
    expect(p.status).toBe(201);
    expect(p.body.reach).toBe(1);
    const has = async (f) => (await (f ? as(f, request(app).get('/feed')) : request(app).get('/feed'))).body.posts.some((x) => x.id === p.body.id);
    expect(await has(fanB)).toBe(true);
    expect(await has(fanA)).toBe(false);
    expect(await has(null)).toBe(false);
    const post = (await as(fanB, request(app).get('/feed'))).body.posts.find((x) => x.id === p.body.id);
    expect(post).toMatchObject({ fromArtist: true, audience: 'attended', author: event.kaya.name });
  });
});
