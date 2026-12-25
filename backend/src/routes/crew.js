import crypto from 'node:crypto';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { prisma } from '../db.js';
import { env } from '../env.js';
import { sign, requireOwner } from '../middleware/auth.js';
import { asyncRoute } from '../middleware/errors.js';
import { currentEvent, doorState, moveDoor } from '../services/door.js';
import { shiftMinutes } from '../services/books.js';

export const crewRouter = Router();
export const crewAdminRouter = Router();

export const CHANNELS = ['all', 'ops', 'door', 'sec', 'bar', 'prod', 'light', 'art'];
const KINDS = ['urgent', 'task', 'break', 'capacity', 'info'];

const writeLimit = rateLimit({ windowMs: 60_000, max: 60, standardHeaders: true, legacyHeaders: false });

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

// Crew routes take a crew token (from an invite code or the demo login) or an
// owner token, who acts as Ops. req.crew = { key, name, dept, owner }.
function requireCrew(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Missing bearer token' });
  let p;
  try {
    p = jwt.verify(token, env.jwtSecret);
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
  if (p.kind === 'crew') {
    req.crew = { key: p.sub, name: p.name, dept: p.dept, owner: false };
    return next();
  }
  if (p.kind === 'owner') {
    req.auth = p;
    return requireOwner(req, res, () => {
      req.crew = { key: 'owner:' + p.sub, name: 'Ops', dept: 'ops', owner: true };
      next();
    });
  }
  return res.status(403).json({ error: 'Wrong token type' });
}

function crewToken(key, name, dept) {
  return sign({ sub: key, kind: 'crew', name, dept }, { expiresIn: '2d' });
}

// ---- sign in ----
// The prototype's Teams portal is "Jules, door lead". Same idea as the demo
// fan: a fixed identity so the live demo exercises real crew auth.
// With { as: 'random' } each demo phone gets its own crew member and key, so
// two phones can actually talk to each other on the walkie.
const DEMO_CREW = [['Jules', 'door'], ['Marco', 'sec'], ['Priya', 'prod'], ['Dee', 'bar'], ['Kai', 'light'], ['Rosa', 'ops'], ['Theo', 'door'], ['Nia', 'sec']];
crewRouter.post('/demo', (req, res) => {
  if (!env.demoLogins) return res.status(403).json({ error: 'Join with the crew code from your owner.' });
  if (req.body?.as === 'random') {
    const [name, dept] = DEMO_CREW[crypto.randomInt(DEMO_CREW.length)];
    return res.json({ token: crewToken('demo-' + crypto.randomBytes(5).toString('hex'), name, dept), crew: { name, dept } });
  }
  res.json({ token: crewToken('demo-jules', 'Jules', 'door'), crew: { name: 'Jules', dept: 'door' } });
});

const joinSchema = z.object({
  code: z.string().min(4).max(20),
  name: z.string().trim().min(1).max(40),
  dept: z.enum(CHANNELS.filter((c) => c !== 'all')).optional(),
});

crewRouter.post(
  '/join',
  rateLimit({ windowMs: 60_000, max: 10 }),
  asyncRoute(async (req, res) => {
    const body = joinSchema.parse(req.body);
    const invite = await prisma.crewInvite.findUnique({ where: { code: body.code.toUpperCase() } });
    if (!invite || invite.expiresAt < new Date()) throw httpError(401, 'That crew code is not valid');
    await prisma.crewInvite.update({ where: { id: invite.id }, data: { uses: { increment: 1 } } });
    const dept = invite.dept || body.dept || 'prod';
    const key = 'crew-' + crypto.randomBytes(6).toString('hex');
    res.json({ token: crewToken(key, body.name, dept), crew: { name: body.name, dept } });
  })
);

// ---- one poll for the whole crew phone ----
function shapePing(p, me) {
  const acks = p.acks.map((a) => ({ by: a.byName, answer: a.answer, at: a.createdAt }));
  return {
    id: p.id, kind: p.kind, title: p.title, body: p.body, to: JSON.parse(p.toJson), from: p.fromName,
    at: p.createdAt, resolved: Boolean(p.resolvedAt), acks, mine: p.acks.find((a) => a.byKey === me)?.answer || null,
  };
}

crewRouter.get(
  '/state',
  requireCrew,
  asyncRoute(async (req, res) => {
    const event = await currentEvent(req.query.event ? String(req.query.event) : null);
    const since = req.query.since ? new Date(String(req.query.since)) : new Date(Date.now() - 24 * 3600_000);
    const [pings, messages, incidents, shift] = await Promise.all([
      prisma.crewPing.findMany({ orderBy: { createdAt: 'desc' }, take: 30, include: { acks: { orderBy: { createdAt: 'asc' } } } }),
      prisma.crewMessage.findMany({ where: { createdAt: { gt: isNaN(since) ? new Date(0) : since } }, orderBy: { createdAt: 'desc' }, take: 120 }),
      prisma.incident.findMany({ orderBy: { createdAt: 'desc' }, take: 20 }),
      openShift(req.crew.key),
    ]);
    const channels = Object.fromEntries(CHANNELS.map((c) => [c, []]));
    for (const m of messages.reverse()) {
      (channels[m.channel] || channels.all).push({ id: m.id, by: m.byName, dept: m.byDept, text: m.text, alert: m.alert, voiceMs: m.voiceMs, at: m.createdAt, mine: m.byKey === req.crew.key });
    }
    res.json({
      me: req.crew,
      shift: shapeShift(shift),
      door: event ? await doorState(event) : null,
      pings: pings.map((p) => shapePing(p, req.crew.key)),
      channels,
      incidents: incidents.map((i) => ({ id: i.id, kind: i.kind, note: i.note, by: i.byName, at: i.createdAt, resolved: Boolean(i.resolvedAt) })),
      serverTime: new Date(),
    });
  })
);

// ---- channel chat ----
const msgSchema = z.object({ channel: z.enum(CHANNELS), text: z.string().trim().min(1).max(500) });

crewRouter.post(
  '/messages',
  requireCrew,
  writeLimit,
  asyncRoute(async (req, res) => {
    const body = msgSchema.parse(req.body);
    const m = await prisma.crewMessage.create({
      data: { channel: body.channel, text: body.text, byKey: req.crew.key, byName: req.crew.name, byDept: req.crew.dept },
    });
    res.status(201).json({ id: m.id, at: m.createdAt });
  })
);

// ---- walkie: push-to-talk clips with an on-device transcript ----
const AUDIO_TYPES = ['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/aac', 'audio/wav'];
const walkieSchema = z.object({
  channel: z.enum(CHANNELS),
  mime: z.string().max(60).refine((m) => AUDIO_TYPES.includes(m.split(';')[0].trim()), 'Unsupported audio type'),
  audio: z.string().min(16).max(700_000).regex(/^[A-Za-z0-9+/=]+$/, 'Audio must be base64'),
  ms: z.number().int().min(300).max(30_000),
  transcript: z.string().trim().max(500).optional(),
});

crewRouter.post(
  '/walkie',
  requireCrew,
  writeLimit,
  asyncRoute(async (req, res) => {
    const body = walkieSchema.parse(req.body);
    const ev = await currentEvent();
    const m = await prisma.crewMessage.create({
      data: {
        eventSlug: ev?.slug, channel: body.channel, byKey: req.crew.key, byName: req.crew.name, byDept: req.crew.dept,
        text: body.transcript || 'Voice message', voiceMs: body.ms,
        voice: { create: { mime: body.mime, data: body.audio } },
      },
    });
    res.status(201).json({ id: m.id, at: m.createdAt });
  })
);

crewRouter.get(
  '/walkie/:id/audio',
  requireCrew,
  asyncRoute(async (req, res) => {
    const clip = await prisma.voiceClip.findUnique({ where: { messageId: req.params.id } });
    if (!clip) throw httpError(404, 'No audio for that message');
    res.set('Content-Type', clip.mime.split(';')[0]);
    res.set('Cache-Control', 'private, max-age=86400');
    res.send(Buffer.from(clip.data, 'base64'));
  })
);

// ---- pings: takeover alerts that need an answer ----
const pingSchema = z.object({
  kind: z.enum(KINDS),
  title: z.string().trim().min(1).max(80),
  body: z.string().trim().max(300).optional(),
  to: z.array(z.string().max(40)).min(1).max(20).default(['all']),
});

crewRouter.post(
  '/pings',
  requireCrew,
  writeLimit,
  asyncRoute(async (req, res) => {
    const body = pingSchema.parse(req.body);
    const ev = await currentEvent();
    const p = await prisma.crewPing.create({
      data: { eventSlug: ev?.slug, kind: body.kind, title: body.title, body: body.body, toJson: JSON.stringify(body.to), fromKey: req.crew.key, fromName: req.crew.name },
      include: { acks: true },
    });
    for (const ch of body.to.filter((t) => CHANNELS.includes(t))) {
      await prisma.crewMessage.create({ data: { eventSlug: ev?.slug, channel: ch, byKey: req.crew.key, byName: req.crew.name, byDept: req.crew.dept, text: body.title + (body.body ? '. ' + body.body : ''), alert: body.kind } });
    }
    res.status(201).json(shapePing(p, req.crew.key));
  })
);

crewRouter.post(
  '/pings/:id/ack',
  requireCrew,
  writeLimit,
  asyncRoute(async (req, res) => {
    const answer = ['cant', 'done'].includes(req.body?.answer) ? req.body.answer : 'ok';
    const ping = await prisma.crewPing.findUnique({ where: { id: req.params.id } });
    if (!ping) throw httpError(404, 'Ping not found');
    await prisma.crewAck.upsert({
      where: { pingId_byKey: { pingId: ping.id, byKey: req.crew.key } },
      create: { pingId: ping.id, byKey: req.crew.key, byName: req.crew.name, answer },
      update: { answer },
    });
    const full = await prisma.crewPing.findUnique({ where: { id: ping.id }, include: { acks: { orderBy: { createdAt: 'asc' } } } });
    res.json(shapePing(full, req.crew.key));
  })
);

crewRouter.post(
  '/pings/:id/resolve',
  requireCrew,
  asyncRoute(async (req, res) => {
    const ping = await prisma.crewPing.findUnique({ where: { id: req.params.id } });
    if (!ping) throw httpError(404, 'Ping not found');
    if (!req.crew.owner && ping.fromKey !== req.crew.key) throw httpError(403, 'Only the sender or Ops can close a ping');
    await prisma.crewPing.update({ where: { id: ping.id }, data: { resolvedAt: new Date() } });
    res.json({ ok: true });
  })
);

// ---- incidents: one tap logs it and pings the right people ----
const QUICK = {
  incident: { title: 'Incident logged', to: ['sec', 'all'], kind: 'urgent' },
  medic: { title: 'Medic needed', to: ['sec', 'all'], kind: 'urgent' },
  backup: { title: 'Backup requested', to: ['sec'], kind: 'urgent' },
  other: { title: 'Heads up', to: ['all'], kind: 'info' },
};
const incidentSchema = z.object({ kind: z.enum(Object.keys(QUICK)), note: z.string().trim().max(300).optional() });

crewRouter.post(
  '/incidents',
  requireCrew,
  writeLimit,
  asyncRoute(async (req, res) => {
    const body = incidentSchema.parse(req.body);
    const ev = await currentEvent();
    const q = QUICK[body.kind];
    const where = req.crew.dept ? ` at ${req.crew.dept === 'door' ? 'the door' : req.crew.dept}` : '';
    const text = `${q.title}${where} by ${req.crew.name}${body.note ? ': ' + body.note : ''}`;
    const [incident, ping] = await prisma.$transaction([
      prisma.incident.create({ data: { eventSlug: ev?.slug, kind: body.kind, note: body.note, byName: req.crew.name } }),
      prisma.crewPing.create({ data: { eventSlug: ev?.slug, kind: q.kind, title: q.title, body: text, toJson: JSON.stringify(q.to), fromKey: req.crew.key, fromName: req.crew.name }, include: { acks: true } }),
      prisma.crewMessage.create({ data: { eventSlug: ev?.slug, channel: q.to[0], byKey: req.crew.key, byName: req.crew.name, byDept: req.crew.dept, text, alert: q.kind } }),
    ]);
    res.status(201).json({ incident: { id: incident.id, kind: incident.kind }, ping: shapePing(ping, req.crew.key) });
  })
);

crewRouter.post(
  '/incidents/:id/resolve',
  requireCrew,
  asyncRoute(async (req, res) => {
    await prisma.incident.update({ where: { id: req.params.id }, data: { resolvedAt: new Date() } });
    res.json({ ok: true });
  })
);

// ---- shifts: clock in/out and breaks. These hours feed team pay. ----
function openShift(key) {
  return prisma.crewShift.findFirst({ where: { byKey: key, outAt: null }, orderBy: { inAt: 'desc' } });
}

function shapeShift(s) {
  if (!s) return null;
  return { id: s.id, in: s.inAt, out: s.outAt, onBreak: Boolean(s.breakAt), breakSince: s.breakAt, breakMins: s.breakMins, workedMins: shiftMinutes(s) };
}

// `event` optionally pins the shift to a specific show (mirrors /crew/door and
// /crew/state). Without it, currentEvent() resolves tonight's show — which is
// ambiguous when two shows overlap, so callers that know the show pass it.
const clockSchema = z.object({ action: z.enum(['in', 'out']), event: z.string().max(80).optional() });

crewRouter.post(
  '/clock',
  requireCrew,
  writeLimit,
  asyncRoute(async (req, res) => {
    const { action, event } = clockSchema.parse(req.body);
    const open = await openShift(req.crew.key);
    const ev = await currentEvent(event);
    let shift;
    if (action === 'in') {
      if (open) return res.json({ shift: shapeShift(open), already: true });
      shift = await prisma.crewShift.create({ data: { eventSlug: ev?.slug, byKey: req.crew.key, byName: req.crew.name, dept: req.crew.dept } });
    } else {
      if (!open) throw httpError(409, 'You are not clocked in');
      const now = new Date();
      const breakMins = open.breakMins + (open.breakAt ? Math.round((now - open.breakAt) / 60000) : 0);
      shift = await prisma.crewShift.update({ where: { id: open.id }, data: { outAt: now, breakAt: null, breakMins } });
    }
    await prisma.crewMessage.create({
      data: { eventSlug: ev?.slug, channel: 'ops', byKey: req.crew.key, byName: req.crew.name, byDept: req.crew.dept, text: `${req.crew.name} clocked ${action}`, alert: 'info' },
    });
    res.status(action === 'in' ? 201 : 200).json({ shift: shapeShift(shift) });
  })
);

const breakSchema = z.object({ action: z.enum(['start', 'end']), event: z.string().max(80).optional() });

crewRouter.post(
  '/break',
  requireCrew,
  writeLimit,
  asyncRoute(async (req, res) => {
    const { action, event } = breakSchema.parse(req.body);
    let open = await openShift(req.crew.key);
    const ev = await currentEvent(event);
    // Starting a break implies you're working; clock in for them rather than refuse.
    if (!open && action === 'start') open = await prisma.crewShift.create({ data: { eventSlug: ev?.slug, byKey: req.crew.key, byName: req.crew.name, dept: req.crew.dept } });
    if (!open) throw httpError(409, 'You are not clocked in');
    let shift = open;
    if (action === 'start' && !open.breakAt) {
      shift = await prisma.crewShift.update({ where: { id: open.id }, data: { breakAt: new Date() } });
    } else if (action === 'end' && open.breakAt) {
      shift = await prisma.crewShift.update({ where: { id: open.id }, data: { breakAt: null, breakMins: open.breakMins + Math.round((Date.now() - open.breakAt) / 60000) } });
    }
    if (shift !== open) {
      await prisma.crewMessage.create({
        data: {
          eventSlug: ev?.slug, channel: req.crew.dept || 'ops', byKey: req.crew.key, byName: req.crew.name, byDept: req.crew.dept,
          text: action === 'start' ? `${req.crew.name} is on a 15-minute break` : `${req.crew.name} is back from break`, alert: 'break',
        },
      });
    }
    res.json({ shift: shapeShift(shift) });
  })
);

// ---- door counter: manual admits/exits share the scan path's thresholds ----
const doorSchema = z.object({ event: z.string().optional(), delta: z.union([z.literal(1), z.literal(-1)]) });

crewRouter.post(
  '/door',
  requireCrew,
  rateLimit({ windowMs: 60_000, max: 240 }),
  asyncRoute(async (req, res) => {
    const body = doorSchema.parse(req.body);
    const ev = await currentEvent(body.event);
    if (!ev) throw httpError(404, 'No show tonight');
    const r = await moveDoor(ev.id, body.delta, { key: req.crew.key, name: req.crew.name });
    res.json(r);
  })
);

// ---- owner side: invite codes and capacity ----
crewAdminRouter.post(
  '/invites',
  requireOwner,
  asyncRoute(async (req, res) => {
    const dept = req.body?.dept && CHANNELS.includes(req.body.dept) && req.body.dept !== 'all' ? req.body.dept : null;
    // No 0/O/1/I so codes read cleanly over a radio.
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const code = Array.from(crypto.randomBytes(6), (b) => alphabet[b % alphabet.length]).join('');
    const invite = await prisma.crewInvite.create({ data: { code, dept, expiresAt: new Date(Date.now() + 3 * 86400_000) } });
    res.status(201).json({ code: invite.code, dept: invite.dept, expiresAt: invite.expiresAt });
  })
);

const capSchema = z.object({ capacity: z.number().int().min(1).max(100000) });

crewAdminRouter.patch(
  '/events/:slug/capacity',
  requireOwner,
  asyncRoute(async (req, res) => {
    const { capacity } = capSchema.parse(req.body);
    const ev = await prisma.event.update({ where: { slug: req.params.slug }, data: { capacity } });
    res.json(await doorState(ev));
  })
);

crewAdminRouter.get(
  '/shifts',
  requireOwner,
  asyncRoute(async (req, res) => {
    const where = req.query.event ? { eventSlug: String(req.query.event) } : {};
    const shifts = await prisma.crewShift.findMany({ where, orderBy: { inAt: 'desc' }, take: 200 });
    res.json(shifts.map((s) => ({ ...shapeShift(s), name: s.byName, dept: s.dept, eventSlug: s.eventSlug })));
  })
);
