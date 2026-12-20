import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { app } from '../src/app.js';
import { prisma } from '../src/db.js';
import { sign } from '../src/middleware/auth.js';

let ownerToken;
let fanToken;
let draftSlug;

beforeAll(async () => {
  const owner = await prisma.owner.create({
    data: { email: `owner-ev-${Date.now()}@subcurrent.test`, name: 'Ev Owner', passwordHash: await bcrypt.hash('x', 4) },
  });
  ownerToken = sign({ sub: owner.id, kind: 'owner', role: 'admin' });
  fanToken = sign({ sub: 'nobody', kind: 'fan' });
  draftSlug = `draft-${Date.now()}`;
  await request(app)
    .post('/owner/events')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({
      title: 'Draft Show',
      slug: draftSlug,
      startAt: new Date(Date.now() + 86400000).toISOString(),
      doorsAt: new Date(Date.now() + 86400000).toISOString(),
      tiers: [{ name: 'GA', priceCents: 1000, capacity: 5 }],
    });
});

describe('GET /owner/events', () => {
  it('lists drafts the public feed hides', async () => {
    const pub = await request(app).get('/events');
    expect(pub.body.find((e) => e.slug === draftSlug)).toBeUndefined();

    const res = await request(app).get('/owner/events').set('Authorization', `Bearer ${ownerToken}`);
    expect(res.status).toBe(200);
    const draft = res.body.find((e) => e.slug === draftSlug);
    expect(draft.status).toBe('draft');
    expect(draft.tiers[0]).toMatchObject({ name: 'GA', sold: 0, capacity: 5 });
  });

  it('rejects fan tokens and missing tokens', async () => {
    expect((await request(app).get('/owner/events').set('Authorization', `Bearer ${fanToken}`)).status).toBe(403);
    expect((await request(app).get('/owner/events')).status).toBe(401);
  });
});

describe('a show published from a flyer', () => {
  // 1x1 transparent PNG
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  const slug = `flyer-${Date.now()}`;
  let id;

  it('saves the lineup, age, genres and flyer, and keeps the image out of JSON', async () => {
    const at = new Date(Date.now() + 3 * 86400000).toISOString();
    const res = await request(app)
      .post('/owner/events')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        title: 'Deep Current', slug, startAt: at, doorsAt: at, ageLimit: '21+', genres: 'Bass, halftime',
        flyerImage: `data:image/png;base64,${PNG}`, lineup: ['Kaya', 'Rho', 'Mira Vale'],
        tiers: [{ name: 'Early', priceCents: 1500, capacity: 100 }],
      });
    expect(res.status).toBe(201);
    expect(res.body.flyerImage).toBeUndefined();
    expect(res.body.hasFlyer).toBe(true);
    id = res.body.id;

    // Drafts stay hidden, flyer included.
    expect((await request(app).get(`/events/${slug}/flyer`)).status).toBe(404);

    const pub = await request(app).post(`/owner/events/${id}/publish`).set('Authorization', `Bearer ${ownerToken}`).send({});
    expect(pub.status).toBe(200);
    expect(pub.body.event.flyerImage).toBeUndefined();

    const list = await request(app).get('/events');
    const ev = list.body.find((e) => e.slug === slug);
    expect(ev).toMatchObject({ ageLimit: '21+', genres: 'Bass, halftime' });
    expect(ev.flyerImage).toBeUndefined();
    expect(ev.flyerUrl).toMatch(new RegExp(`^/events/${slug}/flyer\\?v=\\d+$`));
    expect(ev.lineup.map((l) => l.artist)).toEqual(['Kaya', 'Rho', 'Mira Vale']);

    const img = await request(app).get(ev.flyerUrl);
    expect(img.status).toBe(200);
    expect(img.headers['content-type']).toMatch(/^image\/png/);
    expect(Buffer.from(img.body).equals(Buffer.from(PNG, 'base64'))).toBe(true);
  });

  it('rejects a flyer that is not an image data URL', async () => {
    const at = new Date(Date.now() + 86400000).toISOString();
    const res = await request(app)
      .post('/owner/events')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ title: 'Bad', slug: `bad-${Date.now()}`, startAt: at, doorsAt: at, flyerImage: 'javascript:alert(1)', tiers: [{ name: 'GA', priceCents: 0, capacity: 1 }] });
    expect(res.status).toBe(400);
  });
});

describe('publishing the same show twice', () => {
  const slug = `again-${Date.now()}`;
  const at = new Date(Date.now() + 5 * 86400000).toISOString();
  const base = { title: 'Again', slug, startAt: at, doorsAt: at, tiers: [{ name: 'GA', priceCents: 2000, capacity: 200 }] };
  const post = (b) => request(app).post('/owner/events').set('Authorization', `Bearer ${ownerToken}`).send(b);

  it('updates the existing show, adding the flyer and lineup', async () => {
    const first = await post(base);
    expect(first.status).toBe(201);
    await request(app).post(`/owner/events/${first.body.id}/publish`).set('Authorization', `Bearer ${ownerToken}`).send({});

    const again = await post({ ...base, genres: 'Bass', lineup: ['Kaya', 'Rho'], flyerImage: 'data:image/png;base64,iVBORw0KGgo=',
      tiers: [{ name: 'Early', priceCents: 1500, capacity: 50 }, { name: 'Door', priceCents: 2500, capacity: 100 }] });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id: first.body.id, updated: true, tiersKept: false, hasFlyer: true, status: 'on_sale' });
    expect(again.body.tiers.map((t) => t.name)).toEqual(['Early', 'Door']);

    const ev = (await request(app).get(`/events/${slug}`)).body;
    expect(ev.lineup.map((l) => l.artist)).toEqual(['Kaya', 'Rho']);
    expect(ev.flyerUrl).toBeTruthy();

    // A third publish without a photo or lineup keeps both.
    await post({ ...base, tiers: again.body.tiers.map(({ name, priceCents, capacity }) => ({ name, priceCents, capacity })) });
    const ev2 = (await request(app).get(`/events/${slug}`)).body;
    expect(ev2.lineup).toHaveLength(2);
    expect(ev2.flyerUrl).toBeTruthy();
  });

  it('keeps ticket tiers once a ticket is sold', async () => {
    const ev = await prisma.event.findUnique({ where: { slug }, include: { tiers: true } });
    await prisma.tier.update({ where: { id: ev.tiers[0].id }, data: { soldCount: 1 } });
    const res = await post({ ...base, tiers: [{ name: 'Only', priceCents: 100, capacity: 1 }] });
    expect(res.body).toMatchObject({ updated: true, tiersKept: true });
    expect(res.body.tiers.map((t) => t.name)).toEqual(['Early', 'Door']);
  });
});

describe('taking a show down', () => {
  const at = new Date(Date.now() + 7 * 86400000).toISOString();
  const make = async (slug) => {
    const r = await request(app).post('/owner/events').set('Authorization', `Bearer ${ownerToken}`)
      .send({ title: 'Down', slug, startAt: at, doorsAt: at, tiers: [{ name: 'GA', priceCents: 1000, capacity: 10 }] });
    await request(app).post(`/owner/events/${r.body.id}/publish`).set('Authorization', `Bearer ${ownerToken}`).send({});
    return r.body;
  };

  it('hides a show with no tickets sold and keeps it as a draft', async () => {
    const slug = `down-${Date.now()}`;
    const ev = await make(slug);
    expect((await request(app).get('/events')).body.some((e) => e.slug === slug)).toBe(true);
    const res = await request(app).post(`/owner/events/${ev.id}/unpublish`).set('Authorization', `Bearer ${ownerToken}`);
    expect(res.status).toBe(200);
    expect(res.body.event.status).toBe('draft');
    expect((await request(app).get('/events')).body.some((e) => e.slug === slug)).toBe(false);
    expect((await request(app).get(`/events/${slug}/flyer`)).status).toBe(404);
    expect((await request(app).get(`/events/${slug}`)).status).toBe(404);
  });

  it('refuses once a ticket is sold, and needs an owner', async () => {
    const ev = await make(`sold-${Date.now()}`);
    await prisma.tier.update({ where: { id: ev.tiers[0].id }, data: { soldCount: 1 } });
    expect((await request(app).post(`/owner/events/${ev.id}/unpublish`).set('Authorization', `Bearer ${ownerToken}`)).status).toBe(409);
    expect((await request(app).post(`/owner/events/${ev.id}/unpublish`).set('Authorization', `Bearer ${fanToken}`)).status).toBe(403);
  });
});
