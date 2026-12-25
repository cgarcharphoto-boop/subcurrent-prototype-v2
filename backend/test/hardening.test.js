import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { app } from '../src/app.js';
import { env } from '../src/env.js';
import { prisma } from '../src/db.js';
import { sign } from '../src/middleware/auth.js';
import { takeSeats, giveBackSeats } from '../src/services/seats.js';
import { csvCell } from '../src/services/csv.js';
import { errorHandler } from '../src/middleware/errors.js';

const as = (r, t) => r.set('Authorization', `Bearer ${t}`);
const guest = async () => (await request(app).post('/auth/fan/guest')).body;
let ev, tier, owner;

beforeAll(async () => {
  const o = await prisma.owner.create({ data: { email: `h-${Date.now()}@t.test`, name: 'O', passwordHash: await bcrypt.hash('x', 4) } });
  owner = sign({ sub: o.id, kind: 'owner', role: 'admin' });
  ev = await prisma.event.create({
    data: { title: 'Hard Night', slug: `hard-${Date.now()}`, status: 'on_sale', startAt: new Date(Date.now() + 864e5), doorsAt: new Date(Date.now() + 864e5), tiers: { create: [{ name: 'GA', priceCents: 1000, capacity: 5 }] } },
    include: { tiers: true },
  });
  tier = ev.tiers[0];
});
const buy = (t, qty = 1) => as(request(app).post('/tickets/purchase'), t).send({ eventId: ev.id, tierId: tier.id, qty, holderName: 'Guest' });

describe('guest accounts', () => {
  it('gives every visitor a private account', async () => {
    const [a, b] = [await guest(), await guest()];
    expect(a.fan.id).not.toBe(b.fan.id);
    expect((await buy(a.token)).status).toBe(201);
    expect((await as(request(app).get('/tickets/mine'), a.token)).body).toHaveLength(1);
    expect((await as(request(app).get('/tickets/mine'), b.token)).body).toHaveLength(0);
  });

  it('keeps tickets when a guest signs up, and never puts a guest address in the CRM', async () => {
    const g = await guest();
    await buy(g.token);
    expect((await prisma.contact.findUnique({ where: { fanId: g.fan.id } })).email).toBeNull();
    const email = `Kept-${Date.now()}@Example.com`;
    const up = await as(request(app).post('/auth/fan/signup'), g.token).send({ email, password: 'correcthorse', name: 'Kept' });
    expect(up.status).toBe(201);
    const mine = (await as(request(app).get('/tickets/mine'), up.body.token)).body;
    expect(mine).toHaveLength(1);
    expect(mine[0].holderName).toBe('Kept');
    // Any capitalization signs in, and a second sign-up is refused.
    expect((await request(app).post('/auth/fan/login').send({ email: email.toUpperCase(), password: 'correcthorse' })).status).toBe(200);
    expect((await request(app).post('/auth/fan/signup').send({ email: email.toLowerCase(), password: 'correcthorse', name: 'x' })).status).toBe(409);
    // Signing in from another guest phone brings its tickets over.
    const g2 = await guest();
    await buy(g2.token);
    const back = await as(request(app).post('/auth/fan/login'), g2.token).send({ email, password: 'correcthorse' });
    expect((await as(request(app).get('/tickets/mine'), back.body.token)).body).toHaveLength(2);
  });

  it('won\'t hand over a signed-up account to someone signing up with its token', async () => {
    const a = await request(app).post('/auth/fan/signup').send({ email: `own-${Date.now()}@example.com`, password: 'correcthorse', name: 'Own' });
    const b = await as(request(app).post('/auth/fan/signup'), a.body.token).send({ email: `new-${Date.now()}@example.com`, password: 'correcthorse', name: 'New' });
    expect(b.body.fan.id).not.toBe(a.body.fan.id);
  });

  it('turns shared demo sign-ins off when they are not allowed', async () => {
    env.demoLogins = false;
    try {
      expect((await request(app).post('/auth/fan/demo')).status).toBe(403);
      expect((await request(app).post('/crew/demo')).status).toBe(403);
    } finally {
      env.demoLogins = true;
    }
  });
});

describe('seats', () => {
  it('never sells past capacity, even from a stale read', async () => {
    const t = await prisma.tier.create({ data: { eventId: ev.id, name: 'Last', priceCents: 100, capacity: 1 } });
    expect(await takeSeats(prisma, t, 1)).toBe(true);
    expect(await takeSeats(prisma, t, 1)).toBe(false); // t still says 0 sold
    await giveBackSeats(prisma, t.id, 5);
    expect((await prisma.tier.findUnique({ where: { id: t.id } })).soldCount).toBe(0);
  });
});

describe('an on-sale rush', () => {
  it('sells exactly what exists when 12 fans race for 3 tickets', async () => {
    const t = await prisma.tier.create({ data: { eventId: ev.id, name: 'Rush', priceCents: 100, capacity: 3 } });
    const fans = [];
    for (let i = 0; i < 12; i++) fans.push((await guest()).token);
    await Promise.all(fans.map((tok) => as(request(app).post('/tickets/purchase'), tok).send({ eventId: ev.id, tierId: t.id, qty: 1, holderName: 'Guest' })));
    const sold = (await prisma.tier.findUnique({ where: { id: t.id } })).soldCount;
    expect(sold).toBe(3);
    expect(await prisma.ticket.count({ where: { eventId: ev.id, tierName: 'Rush' } })).toBe(3);
  });
});

describe('untrusted input', () => {
  it('refuses javascript: links from artists and hides any already saved', async () => {
    const a = await prisma.artist.create({ data: { name: 'Linky ' + Date.now(), accessCode: 'LINKY' + Date.now(), soundcloudUrl: 'javascript:alert(1)' } });
    const login = await request(app).post('/artist/login').send({ code: a.accessCode });
    expect(login.body.artist.soundcloudUrl).toBeNull();
    const save = (soundcloudUrl) => as(request(app).patch('/artist/me'), login.body.token).send({ soundcloudUrl });
    expect((await save('javascript:alert(1)')).status).toBe(400);
    expect((await save('https://soundcloud.com/x')).status).toBe(200);
  });

  it('only accepts real browser push services', async () => {
    const g = await guest();
    const sub = (endpoint) => as(request(app).post('/push/subscribe'), g.token).send({ endpoint, keys: { p256dh: 'a', auth: 'b' } });
    for (const bad of ['http://169.254.169.254/x', 'https://evil.example/x', 'https://fcm.googleapis.com.evil.example/x']) expect((await sub(bad)).status).toBe(400);
    for (const ok of ['https://fcm.googleapis.com/fcm/send/1', 'https://web.push.apple.com/1', 'https://updates.push.services.mozilla.com/1']) expect((await sub(ok)).status).toBe(201);
  });

  it('defuses spreadsheet formulas but leaves numbers alone', () => {
    expect(csvCell('=HYPERLINK("http://x")')).toBe(`"'=HYPERLINK(""http://x"")"`);
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('-12.50')).toBe('-12.50');
    expect(csvCell('+13035550100')).toBe('+13035550100');
  });

  it('keeps database errors out of responses', () => {
    let out;
    const res = { status: (s) => ({ json: (b) => (out = { s, ...b }) }) };
    errorHandler(new Error('Invalid `prisma.fan.create()` at db.internal'), {}, res);
    expect(out).toEqual({ s: 500, error: 'Something went wrong. Try again.' });
  });
});

describe('rate limits', () => {
  it('locks one account after repeated wrong passwords, from any address', async () => {
    const email = `target-${Date.now()}@example.com`;
    let last;
    for (let i = 0; i < 11; i++) last = await request(app).post('/auth/owner/login').set('X-Forwarded-For', `10.0.0.${i}`).send({ email, password: 'no' });
    expect(last.status).toBe(429);
    expect((await request(app).post('/auth/owner/login').set('X-Forwarded-For', '10.0.0.1').send({ email: 'other@example.com', password: 'no' })).status).toBe(401);
  });

  it('counts visitors separately', async () => {
    const left = async (ip) => Number((await request(app).get('/health').set('X-Forwarded-For', ip)).headers['x-ratelimit-remaining']);
    await left('10.1.1.1');
    expect(await left('10.1.1.1')).toBe(298);
    expect(await left('10.1.1.2')).toBe(299);
  });
});
