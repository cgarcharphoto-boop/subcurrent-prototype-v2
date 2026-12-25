import crypto from 'node:crypto';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import jwt from 'jsonwebtoken';
import { prisma } from '../db.js';
import { env } from '../env.js';
import { sign, requireFan, requireOwner, requireAny } from '../middleware/auth.js';
import { httpUrl, isHttpUrl } from '../services/links.js';
import { asyncRoute } from '../middleware/errors.js';
import { notifyFan } from '../services/push.js';
import { holdReason } from '../services/moderation.js';

// Fans and artists, directly:
//   Track ID: a fan taps "what's this track?" during a set. Taps a few
//     minutes apart are one moment; the set times say who was playing, and
//     that artist (or the team) answers once for everyone who asked.
//   Ask the artist: fans ask, upvote each other's questions, and the artist
//     answers the top ones in public. The asker gets a push.
//   Artist posts: a verified artist posts to the feed, to everyone or only
//     to the fans who were at a show ("you had to be there" drops).
// Artists sign in with a code the owner issues; no password to manage.

export const artistsRouter = Router(); // public + fan
export const artistAuthRouter = Router(); // artist sign-in and artist actions
export const artistAdminRouter = Router(); // owner: codes, answering on an artist's behalf

const writeLimit = rateLimit({ windowMs: 60_000, max: 30, standardHeaders: true, legacyHeaders: false });
const MOMENT_MS = 4 * 60_000; // taps within 4 minutes of each other are the same track

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function requireArtist(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Missing bearer token' });
  try {
    const p = jwt.verify(token, env.jwtSecret);
    if (p.kind !== 'artist') return res.status(403).json({ error: 'Wrong token type' });
    req.auth = p;
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
  // A rotated code ends every session that came from the old one.
  prisma.artist.findUnique({ where: { id: req.auth.sub }, select: { accessCode: true } })
    .then((a) => (a && a.accessCode && hash(a.accessCode) === req.auth.c ? next() : res.status(401).json({ error: 'Session ended. Sign in with your new code.' })))
    .catch(next);
}
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);

function shapeArtist(a, extra = {}) {
  return { id: a.id, name: a.name, genre: a.genre, bio: a.bio, soundcloudUrl: isHttpUrl(a.soundcloudUrl) ? a.soundcloudUrl : null, verified: a.verified, ...extra };
}

// Who was on at a moment: the last set that started at or before it.
async function playingAt(eventSlug, at) {
  const ev = await prisma.event.findUnique({ where: { slug: eventSlug }, include: { lineup: { include: { artist: true }, orderBy: { startTime: 'asc' } } } });
  if (!ev) return { ev: null, artist: null };
  const started = ev.lineup.filter((l) => l.startTime <= at);
  // All sets on the same start time (flyer imports) give no signal; take the headliner.
  const distinct = new Set(ev.lineup.map((l) => +l.startTime)).size > 1;
  const slot = distinct ? started[started.length - 1] : ev.lineup.find((l) => l.sortOrder === 0) || ev.lineup[0];
  return { ev, artist: slot?.artist || null };
}

// Group requests into moments: sorted by time, a gap over MOMENT_MS starts a new one.
function moments(requests, answers, viewerFanId) {
  const sorted = [...requests].sort((a, b) => a.heardAt - b.heardAt);
  const out = [];
  for (const r of sorted) {
    const m = out[out.length - 1];
    if (m && r.heardAt - m.last <= MOMENT_MS && (!m.answerId || m.answerId === r.answerId)) {
      m.reqs.push(r);
      m.last = r.heardAt;
    } else out.push({ first: r.heardAt, last: r.heardAt, reqs: [r], answerId: r.answerId });
  }
  const byId = new Map(answers.map((a) => [a.id, a]));
  return out.map((m) => {
    const ans = m.answerId ? byId.get(m.answerId) : null;
    const notes = m.reqs.map((r) => r.note).filter(Boolean).slice(0, 5);
    return {
      at: new Date((+m.first + +m.last) / 2),
      from: m.first,
      to: m.last,
      asks: m.reqs.length,
      ids: m.reqs.map((r) => r.id),
      artistId: m.reqs.find((r) => r.artistId)?.artistId || null,
      notes,
      mine: Boolean(viewerFanId && m.reqs.some((r) => r.fanId === viewerFanId)),
      answer: ans ? { id: ans.id, title: ans.title, byArtist: ans.byArtist, link: ans.link, answeredBy: ans.answeredBy, fromArtist: ans.fromArtist, at: ans.createdAt } : null,
    };
  });
}

async function trackBoard(eventSlug, viewerFanId) {
  const [reqs, answers] = await Promise.all([
    prisma.trackIdRequest.findMany({ where: { eventSlug } }),
    prisma.trackIdAnswer.findMany({ where: { eventSlug }, orderBy: { playedAt: 'asc' } }),
  ]);
  const ms = moments(reqs, answers, viewerFanId);
  // Answers given with no requests (the artist posting their own set list) still show.
  const used = new Set(ms.map((m) => m.answer?.id).filter(Boolean));
  for (const a of answers) if (!used.has(a.id)) ms.push({ at: a.playedAt, asks: 0, ids: [], artistId: a.artistId, notes: [], mine: false, answer: { id: a.id, title: a.title, byArtist: a.byArtist, link: a.link, answeredBy: a.answeredBy, fromArtist: a.fromArtist, at: a.createdAt } });
  const artistIds = [...new Set(ms.map((m) => m.artistId).filter(Boolean))];
  const names = new Map((await prisma.artist.findMany({ where: { id: { in: artistIds } }, select: { id: true, name: true } })).map((a) => [a.id, a.name]));
  return ms.map((m) => ({ ...m, artist: names.get(m.artistId) || null })).sort((a, b) => b.at - a.at);
}

// Track ID opens at doors and stays open through the night after.
function trackWindow(ev) {
  const open = ev.doorsAt.getTime() - 30 * 60_000;
  const close = ev.startAt.getTime() + 12 * 3_600_000;
  return { open: new Date(open), close: new Date(close), live: Date.now() >= open && Date.now() <= close };
}

// ---------- public + fan ----------

artistsRouter.get(
  '/track-ids/:slug',
  requireAny({ optional: true }),
  asyncRoute(async (req, res) => {
    const ev = await prisma.event.findUnique({ where: { slug: req.params.slug } });
    if (!ev || ev.status === 'draft') throw httpError(404, 'Show not found');
    const viewer = req.auth?.kind === 'fan' ? req.auth.sub : null;
    res.json({ slug: ev.slug, window: trackWindow(ev), moments: await trackBoard(ev.slug, viewer) });
  })
);

const askTrackSchema = z.object({ note: z.string().trim().max(140).optional(), heardAt: z.coerce.date().optional() });

artistsRouter.post(
  '/track-ids/:slug',
  requireFan,
  writeLimit,
  asyncRoute(async (req, res) => {
    const body = askTrackSchema.parse(req.body || {});
    const [ev, fan] = await Promise.all([prisma.event.findUnique({ where: { slug: req.params.slug } }), prisma.fan.findUnique({ where: { id: req.auth.sub } })]);
    if (!fan) throw httpError(401, 'Account not found. Sign in again.');
    if (!ev || ev.status === 'draft' || ev.status === 'cancelled') throw httpError(404, 'Show not found');
    const w = trackWindow(ev);
    // "Heard it a minute ago" is fine; anything outside the night is not.
    const heardAt = body.heardAt && Math.abs(body.heardAt - Date.now()) < 30 * 60_000 ? body.heardAt : new Date();
    if (heardAt < w.open || heardAt > w.close) throw httpError(409, 'Track ID opens when doors open.');
    const recent = await prisma.trackIdRequest.findFirst({ where: { eventSlug: ev.slug, fanId: fan.id, heardAt: { gte: new Date(+heardAt - MOMENT_MS) } } });
    if (recent) return res.status(200).json({ already: true, moments: await trackBoard(ev.slug, fan.id) });
    const { artist } = await playingAt(ev.slug, heardAt);
    // If this moment is already answered, the fan gets the answer straight away.
    const answered = await prisma.trackIdAnswer.findFirst({ where: { eventSlug: ev.slug, playedAt: { gte: new Date(+heardAt - MOMENT_MS), lte: new Date(+heardAt + MOMENT_MS) } } });
    await prisma.trackIdRequest.create({ data: { eventSlug: ev.slug, fanId: fan.id, fanName: fan.name, heardAt, note: body.note || null, artistId: artist?.id || null, answerId: answered?.id || null } });
    res.status(201).json({ playing: artist ? artist.name : null, answer: answered ? { title: answered.title, byArtist: answered.byArtist, link: answered.link } : null, moments: await trackBoard(ev.slug, fan.id) });
  })
);

artistsRouter.get(
  '/:id',
  requireAny({ optional: true }),
  asyncRoute(async (req, res) => {
    const a = await prisma.artist.findUnique({ where: { id: req.params.id } });
    if (!a) throw httpError(404, 'Artist not found');
    const viewer = req.auth?.kind === 'fan' ? req.auth.sub : null;
    const [followers, following, questions, ids, posts, shows] = await Promise.all([
      prisma.follow.count({ where: { target: 'artist:' + a.id } }),
      viewer ? prisma.follow.findUnique({ where: { fanId_target: { fanId: viewer, target: 'artist:' + a.id } } }) : null,
      prisma.artistQuestion.findMany({ where: { artistId: a.id, hidden: false }, orderBy: [{ votes: 'desc' }, { createdAt: 'desc' }], take: 50, include: viewer ? { upvotes: { where: { fanId: viewer } } } : undefined }),
      prisma.trackIdAnswer.findMany({ where: { artistId: a.id }, orderBy: { createdAt: 'desc' }, take: 20 }),
      prisma.post.findMany({ where: { artistId: a.id, status: 'visible', audience: 'all' }, orderBy: { createdAt: 'desc' }, take: 10, select: { id: true, text: true, createdAt: true, eventSlug: true } }),
      prisma.lineupSlot.findMany({ where: { artistId: a.id, event: { status: { in: ['announced', 'on_sale', 'sold_out'] } } }, include: { event: { select: { slug: true, title: true, startAt: true } } } }),
    ]);
    res.json({
      artist: shapeArtist(a, { followers, following: Boolean(following) }),
      questions: questions.map((q) => ({ id: q.id, text: q.text, by: q.fanName, votes: q.votes, answer: q.answer, answeredAt: q.answeredAt, at: q.createdAt, voted: Boolean(q.upvotes?.length), mine: viewer === q.fanId })),
      trackIds: ids.map((t) => ({ title: t.title, byArtist: t.byArtist, link: t.link, eventSlug: t.eventSlug, playedAt: t.playedAt })),
      posts,
      shows: shows.map((s) => s.event).sort((x, y) => x.startAt - y.startAt),
    });
  })
);

const questionSchema = z.object({ text: z.string().trim().min(3).max(280) });

artistsRouter.post(
  '/:id/questions',
  requireFan,
  writeLimit,
  asyncRoute(async (req, res) => {
    const { text } = questionSchema.parse(req.body);
    const [a, fan] = await Promise.all([prisma.artist.findUnique({ where: { id: req.params.id } }), prisma.fan.findUnique({ where: { id: req.auth.sub } })]);
    if (!a) throw httpError(404, 'Artist not found');
    if (!fan) throw httpError(401, 'Account not found. Sign in again.');
    if (fan.bannedUntil && fan.bannedUntil > new Date()) throw httpError(403, 'You can’t post right now');
    const held = holdReason(text);
    const q = await prisma.artistQuestion.create({ data: { artistId: a.id, fanId: fan.id, fanName: fan.name, text, hidden: Boolean(held) } });
    res.status(201).json({ id: q.id, text: q.text, by: q.fanName, votes: 0, at: q.createdAt, mine: true, held: held || null });
  })
);

artistsRouter.post(
  '/questions/:qid/vote',
  requireFan,
  asyncRoute(async (req, res) => {
    const q = await prisma.artistQuestion.findUnique({ where: { id: req.params.qid } });
    if (!q || q.hidden) throw httpError(404, 'Question not found');
    const key = { questionId_fanId: { questionId: q.id, fanId: req.auth.sub } };
    const had = await prisma.questionVote.findUnique({ where: key });
    if (had) {
      await prisma.$transaction([prisma.questionVote.delete({ where: key }), prisma.artistQuestion.update({ where: { id: q.id }, data: { votes: { decrement: 1 } } })]);
    } else {
      await prisma.$transaction([prisma.questionVote.create({ data: { questionId: q.id, fanId: req.auth.sub } }), prisma.artistQuestion.update({ where: { id: q.id }, data: { votes: { increment: 1 } } })]);
    }
    const now = await prisma.artistQuestion.findUnique({ where: { id: q.id } });
    res.json({ id: q.id, votes: now.votes, voted: !had });
  })
);

// Artists a fan can reach: the ones they follow, and the lineups of shows they hold tickets to.
artistsRouter.get(
  '/',
  requireAny({ optional: true }),
  asyncRoute(async (req, res) => {
    const viewer = req.auth?.kind === 'fan' ? req.auth.sub : null;
    const [follows, tickets] = viewer
      ? await Promise.all([prisma.follow.findMany({ where: { fanId: viewer, target: { startsWith: 'artist:' } } }), prisma.ticket.findMany({ where: { fanId: viewer, voidedAt: null }, select: { eventId: true }, distinct: ['eventId'] })])
      : [[], []];
    const followed = new Set(follows.map((f) => f.target.slice(7)));
    const slots = await prisma.lineupSlot.findMany({
      where: { OR: [{ event: { status: { in: ['announced', 'on_sale', 'sold_out'] } } }, { eventId: { in: tickets.map((t) => t.eventId) } }] },
      include: { artist: true },
    });
    const seen = new Map();
    for (const s of slots) seen.set(s.artist.id, s.artist);
    if (followed.size) for (const a of await prisma.artist.findMany({ where: { id: { in: [...followed] } } })) seen.set(a.id, a);
    const ids = [...seen.keys()];
    const [open, answered] = await Promise.all([
      prisma.artistQuestion.groupBy({ by: ['artistId'], where: { artistId: { in: ids }, hidden: false, answer: null }, _count: { _all: true } }),
      prisma.artistQuestion.groupBy({ by: ['artistId'], where: { artistId: { in: ids }, hidden: false, answer: { not: null } }, _count: { _all: true } }),
    ]);
    const n = (arr, id) => arr.find((x) => x.artistId === id)?._count._all || 0;
    res.json([...seen.values()].map((a) => shapeArtist(a, { following: followed.has(a.id), openQuestions: n(open, a.id), answered: n(answered, a.id) })).sort((x, y) => Number(y.following) - Number(x.following) || x.name.localeCompare(y.name)));
  })
);

// ---------- artist sign-in and artist actions ----------

const codeLimit = rateLimit({ windowMs: 60_000, max: 10 });
artistAuthRouter.post(
  '/login',
  codeLimit,
  asyncRoute(async (req, res) => {
    const { code } = z.object({ code: z.string().trim().min(6).max(40) }).parse(req.body);
    const a = await prisma.artist.findFirst({ where: { accessCode: code.toUpperCase() } });
    if (!a) return res.status(401).json({ error: 'That code doesn’t match an artist. Ask the Subcurrent team for yours.' });
    const token = sign({ sub: a.id, kind: 'artist', c: hash(a.accessCode) });
    res.json({ token, artist: shapeArtist(a) });
  })
);

async function inbox(artistId) {
  const slots = await prisma.lineupSlot.findMany({ where: { artistId }, include: { event: true } });
  const slugs = slots.map((s) => s.event.slug);
  const [questions, boards] = await Promise.all([
    prisma.artistQuestion.findMany({ where: { artistId, hidden: false }, orderBy: [{ votes: 'desc' }, { createdAt: 'desc' }], take: 100 }).then((l) => l.sort((x, y) => Number(Boolean(x.answer)) - Number(Boolean(y.answer)))),
    Promise.all(slots.map(async (s) => ({ slug: s.event.slug, title: s.event.title, startAt: s.event.startAt, moments: (await trackBoard(s.event.slug)).filter((m) => !m.artistId || m.artistId === artistId) }))),
  ]);
  return {
    questions: questions.map((q) => ({ id: q.id, text: q.text, by: q.fanName, votes: q.votes, answer: q.answer, answeredAt: q.answeredAt, at: q.createdAt })),
    shows: boards.filter((b) => slugs.includes(b.slug)).sort((a, b) => b.startAt - a.startAt),
  };
}

artistAuthRouter.get(
  '/me',
  requireArtist,
  asyncRoute(async (req, res) => {
    const a = await prisma.artist.findUnique({ where: { id: req.auth.sub } });
    const followers = await prisma.follow.count({ where: { target: 'artist:' + a.id } });
    res.json({ artist: shapeArtist(a, { followers }), ...(await inbox(a.id)) });
  })
);

artistAuthRouter.patch(
  '/me',
  requireArtist,
  asyncRoute(async (req, res) => {
    const body = z.object({ bio: z.string().trim().max(500).optional(), soundcloudUrl: httpUrl(200).optional().or(z.literal('')), genre: z.string().trim().max(60).optional() }).parse(req.body || {});
    const a = await prisma.artist.update({ where: { id: req.auth.sub }, data: { ...body, soundcloudUrl: body.soundcloudUrl === '' ? null : body.soundcloudUrl } });
    res.json({ artist: shapeArtist(a) });
  })
);

const answerSchema = z.object({ answer: z.string().trim().min(1).max(1000) });

async function answerQuestion(qid, answer, artistId) {
  const q = await prisma.artistQuestion.findUnique({ where: { id: qid } });
  if (!q || (artistId && q.artistId !== artistId)) throw httpError(404, 'Question not found');
  const a = await prisma.artist.findUnique({ where: { id: q.artistId } });
  const u = await prisma.artistQuestion.update({ where: { id: q.id }, data: { answer, answeredAt: new Date() } });
  const push = await notifyFan(q.fanId, { title: `${a.name} answered you`, body: answer.slice(0, 160), url: './' }).catch(() => null);
  return { id: u.id, answer: u.answer, answeredAt: u.answeredAt, push };
}

artistAuthRouter.post(
  '/questions/:qid/answer',
  requireArtist,
  asyncRoute(async (req, res) => {
    const { answer } = answerSchema.parse(req.body);
    res.json(await answerQuestion(req.params.qid, answer, req.auth.sub));
  })
);

const trackAnswerSchema = z.object({
  title: z.string().trim().min(1).max(120),
  byArtist: z.string().trim().min(1).max(120),
  link: httpUrl(300).optional().or(z.literal('')),
  // Either the moment fans asked about (its request ids), or a time for a track nobody asked about yet.
  requestIds: z.array(z.string()).max(500).optional(),
  playedAt: z.coerce.date().optional(),
});

async function answerTrack(slug, body, { artistId, answeredBy, fromArtist }) {
  const ev = await prisma.event.findUnique({ where: { slug } });
  if (!ev) throw httpError(404, 'Show not found');
  const reqs = body.requestIds?.length ? await prisma.trackIdRequest.findMany({ where: { id: { in: body.requestIds }, eventSlug: slug } }) : [];
  const playedAt = reqs.length ? new Date(reqs.reduce((n, r) => n + +r.heardAt, 0) / reqs.length) : body.playedAt || new Date();
  const ans = await prisma.trackIdAnswer.create({
    data: { eventSlug: slug, artistId: artistId || reqs.find((r) => r.artistId)?.artistId || null, playedAt, title: body.title, byArtist: body.byArtist, link: body.link || null, answeredBy, fromArtist },
  });
  // Everyone who asked about this moment, plus anyone within a few minutes who hasn't got an answer.
  const near = await prisma.trackIdRequest.findMany({ where: { eventSlug: slug, answerId: null, OR: [{ id: { in: reqs.map((r) => r.id) } }, { heardAt: { gte: new Date(+playedAt - MOMENT_MS), lte: new Date(+playedAt + MOMENT_MS) } }] } });
  await prisma.trackIdRequest.updateMany({ where: { id: { in: near.map((r) => r.id) } }, data: { answerId: ans.id } });
  let sent = 0;
  for (const fanId of new Set(near.map((r) => r.fanId))) {
    const r = await notifyFan(fanId, { title: 'Track ID', body: `${body.title} by ${body.byArtist}${fromArtist ? ` (from ${answeredBy})` : ''}`, url: `./?show=${encodeURIComponent(slug)}` }).catch(() => null);
    sent += r?.sent || 0;
  }
  return { id: ans.id, told: new Set(near.map((r) => r.fanId)).size, pushed: sent };
}

artistAuthRouter.post(
  '/track-ids/:slug',
  requireArtist,
  asyncRoute(async (req, res) => {
    const body = trackAnswerSchema.parse(req.body);
    const a = await prisma.artist.findUnique({ where: { id: req.auth.sub } });
    const onLineup = await prisma.lineupSlot.findFirst({ where: { artistId: a.id, event: { slug: req.params.slug } } });
    if (!onLineup) throw httpError(403, 'You’re not on this show’s lineup');
    res.status(201).json(await answerTrack(req.params.slug, body, { artistId: a.id, answeredBy: a.name, fromArtist: true }));
  })
);

const artistPostSchema = z.object({
  text: z.string().trim().min(1).max(2000),
  eventSlug: z.string().max(80).optional(),
  audience: z.enum(['all', 'attended']).default('all'),
  notify: z.boolean().default(true),
});

// "You had to be there": an attended-only post reaches only fans whose ticket
// was scanned at that show (the feed hides it from everyone else).
artistAuthRouter.post(
  '/posts',
  requireArtist,
  asyncRoute(async (req, res) => {
    const body = artistPostSchema.parse(req.body);
    const a = await prisma.artist.findUnique({ where: { id: req.auth.sub } });
    if (body.audience === 'attended' && !body.eventSlug) throw httpError(400, 'Pick the show whose crowd should see it');
    const post = await prisma.post.create({ data: { artistId: a.id, authorName: a.name, fromTeam: false, text: body.text, eventSlug: body.eventSlug || null, audience: body.audience } });
    let audience = [];
    if (body.audience === 'attended') {
      const ev = await prisma.event.findUnique({ where: { slug: body.eventSlug } });
      if (ev) audience = (await prisma.ticket.findMany({ where: { eventId: ev.id, checkedInAt: { not: null } }, select: { fanId: true }, distinct: ['fanId'] })).map((t) => t.fanId);
    } else {
      audience = (await prisma.follow.findMany({ where: { target: 'artist:' + a.id }, select: { fanId: true } })).map((f) => f.fanId);
    }
    let pushed = 0;
    if (body.notify) {
      for (const fanId of audience) {
        const r = await notifyFan(fanId, { title: a.name, body: body.text.slice(0, 160), url: './' }).catch(() => null);
        pushed += r?.sent || 0;
      }
    }
    res.status(201).json({ id: post.id, audience: body.audience, reach: audience.length, pushed });
  })
);

// ---------- owner: artist codes and answering for an artist ----------
artistAdminRouter.use(requireOwner);

function newCode() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 8; i++) s += abc[crypto.randomInt(abc.length)];
  return s.slice(0, 4) + '-' + s.slice(4);
}

artistAdminRouter.get(
  '/',
  asyncRoute(async (req, res) => {
    const list = await prisma.artist.findMany({ include: { slots: { include: { event: { select: { slug: true, title: true, startAt: true, status: true } } } } }, orderBy: { name: 'asc' } });
    const [open, follows] = await Promise.all([
      prisma.artistQuestion.groupBy({ by: ['artistId'], where: { hidden: false, answer: null }, _count: { _all: true } }),
      prisma.follow.groupBy({ by: ['target'], where: { target: { startsWith: 'artist:' } }, _count: { _all: true } }),
    ]);
    const pending = await prisma.trackIdRequest.groupBy({ by: ['artistId'], where: { answerId: null }, _count: { _all: true } });
    res.json(list.map((a) => shapeArtist(a, {
      hasCode: Boolean(a.accessCode),
      shows: a.slots.map((s) => s.event).sort((x, y) => y.startAt - x.startAt),
      openQuestions: open.find((x) => x.artistId === a.id)?._count._all || 0,
      pendingTrackIds: pending.find((x) => x.artistId === a.id)?._count._all || 0,
      followers: follows.find((x) => x.target === 'artist:' + a.id)?._count._all || 0,
    })));
  })
);

// Issue (or rotate) an artist's sign-in code. Shown once; rotating signs out the old one.
artistAdminRouter.post(
  '/:id/code',
  asyncRoute(async (req, res) => {
    // About a trillion possible codes, but never hand out one that's already in use.
    let code = newCode();
    for (let i = 0; i < 5 && (await prisma.artist.findFirst({ where: { accessCode: code }, select: { id: true } })); i++) code = newCode();
    const a = await prisma.artist.update({ where: { id: req.params.id }, data: { accessCode: code, verified: true } }).catch(() => null);
    if (!a) throw httpError(404, 'Artist not found');
    res.json({ artist: shapeArtist(a), code });
  })
);

artistAdminRouter.patch(
  '/:id',
  asyncRoute(async (req, res) => {
    const body = z.object({ bio: z.string().trim().max(500).optional(), genre: z.string().trim().max(60).optional(), soundcloudUrl: z.string().trim().max(200).optional(), verified: z.boolean().optional() }).parse(req.body || {});
    const a = await prisma.artist.update({ where: { id: req.params.id }, data: body }).catch(() => null);
    if (!a) throw httpError(404, 'Artist not found');
    res.json(shapeArtist(a));
  })
);

// Set times, so Track ID knows who was playing.
artistAdminRouter.put(
  '/set-times/:slug',
  asyncRoute(async (req, res) => {
    const { sets } = z.object({ sets: z.array(z.object({ artistId: z.string(), startTime: z.coerce.date() })).max(30) }).parse(req.body);
    const ev = await prisma.event.findUnique({ where: { slug: req.params.slug } });
    if (!ev) throw httpError(404, 'Show not found');
    for (const s of sets) await prisma.lineupSlot.updateMany({ where: { eventId: ev.id, artistId: s.artistId }, data: { startTime: s.startTime } });
    const lineup = await prisma.lineupSlot.findMany({ where: { eventId: ev.id }, include: { artist: true }, orderBy: { startTime: 'asc' } });
    res.json(lineup.map((l) => ({ artistId: l.artistId, artist: l.artist.name, startTime: l.startTime })));
  })
);

artistAdminRouter.get(
  '/inbox/all',
  asyncRoute(async (req, res) => {
    const events = await prisma.event.findMany({ where: { status: { not: 'draft' } }, orderBy: { startAt: 'desc' }, take: 20, include: { lineup: { include: { artist: true }, orderBy: { startTime: 'asc' } } } });
    const boards = await Promise.all(events.map(async (e) => ({ slug: e.slug, title: e.title, startAt: e.startAt, lineup: e.lineup.map((l) => ({ artistId: l.artistId, name: l.artist.name, startTime: l.startTime })), moments: await trackBoard(e.slug) })));
    const questions = await prisma.artistQuestion.findMany({ where: { answer: null }, orderBy: [{ votes: 'desc' }, { createdAt: 'desc' }], take: 100 });
    const names = new Map((await prisma.artist.findMany({ where: { id: { in: [...new Set(questions.map((q) => q.artistId))] } }, select: { id: true, name: true } })).map((a) => [a.id, a.name]));
    res.json({
      shows: boards.filter((b) => b.moments.length || b.lineup.length),
      questions: questions.map((q) => ({ id: q.id, artistId: q.artistId, artist: names.get(q.artistId), text: q.text, by: q.fanName, votes: q.votes, hidden: q.hidden, at: q.createdAt })),
    });
  })
);

artistAdminRouter.post(
  '/track-ids/:slug',
  asyncRoute(async (req, res) => {
    const body = trackAnswerSchema.parse(req.body);
    res.status(201).json(await answerTrack(req.params.slug, body, { artistId: null, answeredBy: 'Subcurrent', fromArtist: false }));
  })
);

artistAdminRouter.post(
  '/questions/:qid/answer',
  asyncRoute(async (req, res) => {
    const { answer } = answerSchema.parse(req.body);
    res.json(await answerQuestion(req.params.qid, answer, null));
  })
);

artistAdminRouter.post(
  '/questions/:qid/hide',
  asyncRoute(async (req, res) => {
    const q = await prisma.artistQuestion.update({ where: { id: req.params.qid }, data: { hidden: true } }).catch(() => null);
    if (!q) throw httpError(404, 'Question not found');
    res.json({ id: q.id, hidden: true });
  })
);
