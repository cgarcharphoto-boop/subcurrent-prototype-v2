import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../db.js';
import { requireOwner } from '../middleware/auth.js';
import { asyncRoute } from '../middleware/errors.js';
import { verifyCode } from '../services/tickets.js';
import { readFlyer } from '../services/flyerAI.js';
import { notifyAllFans, notifyFan } from '../services/push.js';
import { moveDoor, currentEvent } from '../services/door.js';
import { checkBroadcast, postTo, socialLive, label } from '../services/social.js';
import { nightReport } from '../services/recap.js';
import { env } from '../env.js';
import { touchFan } from '../services/crm.js';

export const ownerRouter = Router();

// ---- scan a ticket at the door ----
const scanSchema = z.object({ ticketId: z.string(), code: z.string().length(8), eventId: z.string() });

ownerRouter.post(
  '/scan',
  requireOwner,
  asyncRoute(async (req, res) => {
    const body = scanSchema.parse(req.body);
    const ticket = await prisma.ticket.findUnique({ where: { id: body.ticketId } });

    const log = async (result) => {
      await prisma.scanLog.create({
        data: { ticketId: body.ticketId, result, scannedBy: req.auth.sub },
      });
      return result;
    };

    if (!ticket) return res.status(404).json({ result: 'invalid_code' });
    if (ticket.eventId !== body.eventId) return res.json({ result: await log('wrong_event') });
    if (!verifyCode(ticket.qrSecret, body.code)) return res.json({ result: await log('invalid_code') });
    if (ticket.voidedAt) return res.json({ result: await log('voided'), voidedAt: ticket.voidedAt });
    if (ticket.checkedInAt) return res.json({ result: await log('already_used'), checkedInAt: ticket.checkedInAt });

    // Capacity first: a full room means the ticket waits, unscanned.
    const door = await moveDoor(ticket.eventId, 1, { key: 'owner:' + req.auth.sub, name: 'Door scanner' });
    if (door.refused) return res.json({ result: 'hold', door: door.state });
    await prisma.ticket.update({ where: { id: ticket.id }, data: { checkedInAt: new Date() } });
    await touchFan(ticket.fanId);
    res.json({ result: await log('valid'), holderName: ticket.holderName, tierName: ticket.tierName, door: door.state });
  })
);

// ---- AI flyer read ----
const flyerSchema = z.object({ imageBase64: z.string(), mediaType: z.string().optional() });

ownerRouter.post(
  '/flyer-read',
  requireOwner,
  asyncRoute(async (req, res) => {
    const body = flyerSchema.parse(req.body);
    const result = await readFlyer(body);
    res.status(result.ok === false ? 415 : 200).json(result);
  })
);

// ---- create + publish a show ----
const createEventSchema = z.object({
  title: z.string().min(1),
  slug: z.string().min(1),
  startAt: z.coerce.date(),
  doorsAt: z.coerce.date(),
  venueName: z.string().optional(),
  venueAddr: z.string().optional(),
  revealMode: z.enum(['checkout', 'timed']).default('checkout'),
  dropAt: z.coerce.date().optional(),
  tiers: z.array(z.object({ name: z.string(), priceCents: z.number().int().min(0), capacity: z.number().int().min(1) })),
  ageLimit: z.string().trim().max(20).optional(),
  genres: z.string().trim().max(120).optional(),
  // The browser shrinks the photo first (1568px JPEG, usually 100-400 KB); 3 MB of base64 is a generous ceiling.
  flyerImage: z.string().max(3_000_000).regex(/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/, 'Flyer must be a JPEG, PNG or WebP image').optional(),
  // Headliner first, as read from the flyer.
  lineup: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
});

// Reuse an artist with the same name so their profile and SoundCloud link carry over.
async function artistIds(names) {
  const ids = [];
  for (const name of names) {
    const found = await prisma.artist.findFirst({ where: { name } });
    ids.push((found || (await prisma.artist.create({ data: { name } }))).id);
  }
  return ids;
}

// Publishing the same show again (same title and date, so the same slug) updates
// it instead of failing: that is how an owner adds a flyer or fixes the lineup.
// Ticket tiers are replaced only while nobody holds a ticket.
ownerRouter.post(
  '/events',
  requireOwner,
  asyncRoute(async (req, res) => {
    const body = createEventSchema.parse(req.body);
    const details = {
      title: body.title,
      startAt: body.startAt,
      doorsAt: body.doorsAt,
      venueName: body.venueName,
      venueAddr: body.venueAddr,
      revealMode: body.revealMode,
      dropAt: body.dropAt ?? null,
      ageLimit: body.ageLimit || null,
      genres: body.genres || null,
    };
    const existing = await prisma.event.findUnique({ where: { slug: body.slug }, include: { tiers: true, _count: { select: { tickets: true } } } });
    let event;
    let tiersKept = false;
    if (existing) {
      tiersKept = existing._count.tickets > 0 || existing.tiers.some((t) => t.soldCount > 0);
      event = await prisma.$transaction(async (tx) => {
        if (!tiersKept) await tx.tier.deleteMany({ where: { eventId: existing.id } });
        if (body.lineup?.length) await tx.lineupSlot.deleteMany({ where: { eventId: existing.id } });
        return tx.event.update({
          where: { id: existing.id },
          data: {
            ...details,
            // A re-publish without a new photo keeps the flyer already saved.
            ...(body.flyerImage ? { flyerImage: body.flyerImage } : {}),
            ...(tiersKept ? {} : { tiers: { create: body.tiers } }),
          },
          include: { tiers: true },
        });
      });
    } else {
      event = await prisma.event.create({
        data: { ...details, slug: body.slug, flyerImage: body.flyerImage || null, status: 'draft', tiers: { create: body.tiers } },
        include: { tiers: true },
      });
    }
    const ids = body.lineup?.length ? await artistIds(body.lineup) : [];
    if (ids.length) {
      await prisma.lineupSlot.createMany({
        data: ids.map((artistId, i) => ({ eventId: event.id, artistId, startTime: body.doorsAt, sortOrder: i })),
      });
    }
    const { flyerImage, ...rest } = event;
    res.status(existing ? 200 : 201).json({
      ...rest,
      hasFlyer: Boolean(flyerImage),
      lineup: body.lineup || [],
      updated: Boolean(existing),
      tiersKept,
    });
  })
);

ownerRouter.post(
  '/events/:id/publish',
  requireOwner,
  asyncRoute(async (req, res) => {
    const { message } = z.object({ message: z.string().trim().max(240).optional() }).parse(req.body || {});
    const event = await prisma.event.update({ where: { id: req.params.id }, data: { status: 'on_sale' } });
    const push = await notifyAllFans({
      title: 'New show announced',
      body: message || `${event.title} just went on sale.`,
      // Opens the show's page in the fan app.
      url: `./?show=${encodeURIComponent(event.slug)}`,
    });
    const { flyerImage, ...shown } = event;
    res.json({ event: { ...shown, hasFlyer: Boolean(flyerImage) }, push });
  })
);

// Take a show down: back to draft, so fans no longer see it and it can be
// published again. Only while nobody holds a ticket; a show with sales needs
// a cancel with refunds instead.
ownerRouter.post(
  '/events/:id/unpublish',
  requireOwner,
  asyncRoute(async (req, res) => {
    const ev = await prisma.event.findUnique({ where: { id: req.params.id }, include: { tiers: true, _count: { select: { tickets: true } } } });
    if (!ev) return res.status(404).json({ error: 'Show not found' });
    if (ev._count.tickets > 0 || ev.tiers.some((t) => t.soldCount > 0)) {
      return res.status(409).json({ error: 'Tickets are already sold for this show, so it can\u2019t be taken down. It needs a cancel with refunds.' });
    }
    const event = await prisma.event.update({ where: { id: ev.id }, data: { status: 'draft' }, select: { id: true, slug: true, title: true, status: true } });
    res.json({ event });
  })
);

// ---- all events, drafts included (public /events hides drafts) ----
ownerRouter.get(
  '/events',
  requireOwner,
  asyncRoute(async (req, res) => {
    const events = await prisma.event.findMany({
      orderBy: { startAt: 'asc' },
      include: { tiers: true },
    });
    res.json(
      events.map((e) => ({
        id: e.id,
        slug: e.slug,
        title: e.title,
        status: e.status,
        startAt: e.startAt,
        tiers: e.tiers.map((t) => ({ id: t.id, name: t.name, priceCents: t.priceCents, sold: t.soldCount, capacity: t.capacity })),
      }))
    );
  })
);

// ---- dashboard ----
ownerRouter.get(
  '/dashboard',
  requireOwner,
  asyncRoute(async (req, res) => {
    const [fanCount, upcoming, checkIns] = await Promise.all([
      prisma.fan.count({ where: { passwordHash: { not: 'guest' } } }), // sign-ups, not visitors
      prisma.event.count({ where: { status: { in: ['announced', 'on_sale'] } } }),
      prisma.ticket.count({ where: { checkedInAt: { not: null } } }),
    ]);
    res.json({ fanCount, upcomingEvents: upcoming, totalCheckIns: checkIns });
  })
);

// ---- Broadcast: one post to the app, Facebook, Instagram and X ----
const PLATFORMS = ['app', 'facebook', 'instagram', 'x'];
const IMAGE_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
const broadcastSchema = z.object({
  text: z.string().trim().min(1).max(5000),
  platforms: z.array(z.enum(PLATFORMS)).min(1),
  eventSlug: z.string().max(80).optional(),
  image: z.string().max(700_000).regex(IMAGE_RE).optional(),
  pin: z.boolean().optional(),
  push: z.boolean().optional(),
  dryRun: z.boolean().optional(),
});

ownerRouter.get('/broadcast/status', requireOwner, (req, res) => res.json({ app: true, ...socialLive }));

ownerRouter.post(
  '/broadcast',
  requireOwner,
  asyncRoute(async (req, res) => {
    const body = broadcastSchema.parse(req.body);
    const platforms = [...new Set(body.platforms)];
    const issues = checkBroadcast({ text: body.text, platforms, hasImage: Boolean(body.image) });
    if (body.dryRun || issues.length) {
      return res.status(issues.length && !body.dryRun ? 422 : 200).json({ error: issues.join('; ') || undefined, issues, live: { app: true, ...socialLive } });
    }

    const results = {};
    let post = null;
    if (platforms.includes('app') || platforms.includes('facebook') || platforms.includes('instagram')) {
      // The app post doubles as the public home of the image for Meta to fetch.
      post = await prisma.post.create({
        data: {
          ownerId: req.auth.sub, authorName: 'Subcurrent', fromTeam: true, text: body.text, eventSlug: body.eventSlug || null,
          // Not posting to the app: keep the row out of every feed (lists only show
          // 'visible'/'held') but still serve its image, so Meta can fetch it.
          // 'removed' would 404 the image and fail the Instagram post.
          pinned: Boolean(body.pin), imageData: body.image || null, status: platforms.includes('app') ? 'visible' : 'broadcast_only',
        },
      });
    }
    if (platforms.includes('app')) {
      const push = body.push ? await notifyAllFans({ title: 'Subcurrent', body: body.text.slice(0, 180), url: '/' }) : null;
      results.app = { status: 'posted', ref: post.id, push };
    }
    const imageUrl = post && body.image && env.publicBaseUrl ? `${env.publicBaseUrl}/feed/${post.id}/image` : null;
    await Promise.all(
      platforms.filter((p) => p !== 'app').map(async (p) => { results[p] = await postTo(p, { text: body.text, imageUrl }); })
    );
    const b = await prisma.broadcast.create({
      data: { text: body.text, eventSlug: body.eventSlug, platforms: JSON.stringify(platforms), resultsJson: JSON.stringify(results), postId: post?.id, byName: req.auth.role === 'admin' ? 'Owner' : 'Team' },
    });
    res.status(201).json({ id: b.id, results, summary: platforms.map((p) => `${label(p)}: ${results[p].status.replace('_', ' ')}`).join(' · ') });
  })
);

ownerRouter.get(
  '/broadcasts',
  requireOwner,
  asyncRoute(async (req, res) => {
    const list = await prisma.broadcast.findMany({ orderBy: { createdAt: 'desc' }, take: 50 });
    res.json(list.map((b) => ({ id: b.id, text: b.text, eventSlug: b.eventSlug, platforms: JSON.parse(b.platforms), results: JSON.parse(b.resultsJson), at: b.createdAt })));
  })
);

// ---- night recap ----
ownerRouter.get(
  '/night-report',
  requireOwner,
  asyncRoute(async (req, res) => {
    const event = await currentEvent(req.query.event ? String(req.query.event) : null);
    if (!event) return res.status(404).json({ error: 'Show not found' });
    res.json(await nightReport(event));
  })
);

// ---- location drop: reveal the address now and tell every ticket holder ----
const dropSchema = z.object({ venueName: z.string().trim().min(1).max(120).optional(), venueAddr: z.string().trim().min(1).max(200).optional() });

ownerRouter.post(
  '/events/:slug/drop',
  requireOwner,
  asyncRoute(async (req, res) => {
    const body = dropSchema.parse(req.body || {});
    const ev = await currentEvent(req.params.slug);
    if (!ev) return res.status(404).json({ error: 'Show not found' });
    const venueName = body.venueName || ev.venueName;
    const venueAddr = body.venueAddr || ev.venueAddr;
    if (!venueAddr) return res.status(422).json({ error: 'Add the venue address before dropping it' });
    const now = new Date();
    const event = await prisma.event.update({ where: { id: ev.id }, data: { venueName, venueAddr, revealMode: 'timed', dropAt: now } });
    await prisma.locationDrop.create({ data: { eventId: ev.id, venueName: venueName || 'Venue', address: venueAddr, revealAt: now, revealed: true } });
    const holders = await prisma.ticket.findMany({ where: { eventId: ev.id }, select: { fanId: true }, distinct: ['fanId'] });
    const results = await Promise.all(
      holders.map((h) => notifyFan(h.fanId, { title: 'Location drop', body: `${event.title}: ${venueName ? venueName + ', ' : ''}${venueAddr}`, url: './' }))
    );
    res.json({
      slug: event.slug, venueName, venueAddr, droppedAt: now, holders: holders.length,
      push: { sent: results.reduce((n, r) => n + (r.sent || 0), 0), configured: results.every((r) => r.ok !== false) },
    });
  })
);

// ---- giveaway: draw winners and message them in the team inbox ----
const drawSchema = z.object({ winners: z.number().int().min(1).max(50).default(1), prize: z.string().trim().max(120).default('a pair of tickets') });

ownerRouter.get(
  '/events/:slug/giveaway',
  requireOwner,
  asyncRoute(async (req, res) => {
    const ev = await currentEvent(req.params.slug);
    if (!ev) return res.status(404).json({ error: 'Show not found' });
    const entries = await prisma.giveawayEntry.findMany({ where: { eventSlug: ev.slug }, include: { fan: { select: { name: true, handle: true } } }, orderBy: { createdAt: 'asc' } });
    res.json({ slug: ev.slug, title: ev.title, entries: entries.length, winners: entries.filter((e) => e.won).map((e) => ({ name: e.fan.name, handle: e.fan.handle, at: e.createdAt })) });
  })
);

ownerRouter.post(
  '/events/:slug/giveaway/draw',
  requireOwner,
  asyncRoute(async (req, res) => {
    const body = drawSchema.parse(req.body || {});
    const ev = await currentEvent(req.params.slug);
    if (!ev) return res.status(404).json({ error: 'Show not found' });
    const pool = await prisma.giveawayEntry.findMany({ where: { eventSlug: ev.slug, won: false }, include: { fan: { select: { id: true, name: true, handle: true } } } });
    if (!pool.length) return res.status(409).json({ error: 'No entries left to draw from' });
    // Fisher-Yates with crypto randomness so draws are fair and unguessable.
    for (let i = pool.length - 1; i > 0; i--) {
      const j = crypto.randomInt(i + 1);
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const picked = pool.slice(0, body.winners);
    const text = `You won the ${ev.title} giveaway: ${body.prize}. Reply here and we’ll get you sorted.`;
    for (const w of picked) {
      await prisma.giveawayEntry.update({ where: { eventSlug_fanId: { eventSlug: ev.slug, fanId: w.fanId } }, data: { won: true } });
      const thread = await prisma.thread.upsert({ where: { fanId: w.fanId }, create: { fanId: w.fanId }, update: {} });
      await prisma.$transaction([
        prisma.message.create({ data: { threadId: thread.id, fromTeam: true, authorName: 'Subcurrent', text } }),
        prisma.thread.update({ where: { id: thread.id }, data: { fanUnread: { increment: 1 } } }),
      ]);
      await notifyFan(w.fanId, { title: 'You won!', body: text.slice(0, 140), url: './' });
    }
    res.json({ winners: picked.map((w) => ({ name: w.fan.name, handle: w.fan.handle })), remaining: pool.length - picked.length });
  })
);
