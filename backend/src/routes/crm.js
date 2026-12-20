import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../db.js';
import { requireOwner } from '../middleware/auth.js';
import { asyncRoute } from '../middleware/errors.js';
import { shapeContact, syncAll, upsertContact, refreshContact, normEmail, normPhone, parseTags, lifecycle, rfm } from '../services/crm.js';
import { sendSms, smsLive } from '../services/sms.js';
import { sendEmail, emailLive } from '../services/email.js';
import { notifyFan, pushConfigured } from '../services/push.js';

// The owner's CRM. Contacts arrive on their own from the app, checkout, the
// box office and the door; the team adds notes, tasks, tags and messages.
export const crmRouter = Router();
crmRouter.use(requireOwner);

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}
const by = (req) => (req.auth.role === 'admin' ? 'Owner' : 'Team');

// Pick up anyone who arrived before the CRM existed, at most every five minutes per server.
let lastSync = 0;
async function syncIfStale(force) {
  if (!force && Date.now() - lastSync < 5 * 60_000) return null;
  lastSync = Date.now();
  return syncAll();
}

const SEGMENTS = {
  all: () => true,
  leads: (c) => c.stage === 'lead',
  customers: (c) => c.ordersCount > 0,
  regulars: (c) => c.stage === 'regular',
  vip: (c) => c.stage === 'vip',
  lapsed: (c) => c.stage === 'lapsed',
  sms: (c) => c.smsOptIn && c.phone && c.status === 'active',
  email: (c) => c.emailOptIn && c.email && c.status === 'active',
  no_phone: (c) => !c.phone,
  no_email: (c) => !c.email,
  walkups: (c) => c.source === 'box_office',
  imported: (c) => c.source === 'import',
  tasks: (c) => c.openTasks > 0,
};

async function allShaped() {
  const [contacts, tasks] = await Promise.all([
    prisma.contact.findMany({ orderBy: { updatedAt: 'desc' } }),
    prisma.crmActivity.groupBy({ by: ['contactId'], where: { kind: 'task', doneAt: null }, _count: { _all: true } }),
  ]);
  const open = new Map(tasks.map((t) => [t.contactId, t._count._all]));
  return contacts.map((c) => ({ ...shapeContact(c), openTasks: open.get(c.id) || 0 }));
}

function filtered(list, q) {
  const seg = SEGMENTS[q.segment] || SEGMENTS.all;
  const term = String(q.q || '').trim().toLowerCase();
  const tag = q.tag ? String(q.tag) : null;
  let out = list.filter(seg);
  if (tag) out = out.filter((c) => c.tags.includes(tag));
  if (term) out = out.filter((c) => [c.name, c.email, c.phone, c.favoriteArtist, ...c.tags].some((v) => v && String(v).toLowerCase().includes(term)));
  const sorts = {
    recent: (a, b) => (b.lastSeenAt ? +new Date(b.lastSeenAt) : 0) - (a.lastSeenAt ? +new Date(a.lastSeenAt) : 0),
    spend: (a, b) => b.spendCents - a.spendCents,
    shows: (a, b) => b.showsAttended - a.showsAttended,
    score: (a, b) => b.rfm.score - a.rfm.score,
    name: (a, b) => a.name.localeCompare(b.name),
    new: (a, b) => +new Date(b.firstSeenAt) - +new Date(a.firstSeenAt),
  };
  return out.sort(sorts[q.sort] || sorts.recent);
}

crmRouter.get(
  '/contacts',
  asyncRoute(async (req, res) => {
    const synced = await syncIfStale(req.query.sync === '1');
    const list = await allShaped();
    const rows = filtered(list, req.query);
    const limit = Math.min(500, Number(req.query.limit) || 200);
    const count = (f) => list.filter(f).length;
    const tags = {};
    for (const c of list) for (const t of c.tags) tags[t] = (tags[t] || 0) + 1;
    res.json({
      total: list.length,
      matched: rows.length,
      contacts: rows.slice(0, limit),
      segments: Object.fromEntries(Object.entries(SEGMENTS).map(([k, f]) => [k, count(f)])),
      stats: {
        withPhone: count((c) => c.phone),
        withEmail: count((c) => c.email),
        smsOptIn: count((c) => c.smsOptIn),
        emailOptIn: count((c) => c.emailOptIn),
        spendCents: list.reduce((n, c) => n + c.spendCents, 0),
        avgSpendCents: count((c) => c.ordersCount) ? Math.round(list.reduce((n, c) => n + c.spendCents, 0) / count((c) => c.ordersCount)) : 0,
        repeatRate: count((c) => c.ordersCount) ? Math.round((count((c) => c.ordersCount >= 2 || c.showsAttended >= 2) / count((c) => c.ordersCount)) * 100) : 0,
        newThisMonth: count((c) => Date.now() - new Date(c.firstSeenAt) < 30 * 86_400_000),
      },
      tags,
      channels: { sms: smsLive, email: emailLive, push: pushConfigured },
      synced,
    });
  })
);

crmRouter.post(
  '/sync',
  asyncRoute(async (req, res) => {
    res.json(await syncIfStale(true));
  })
);

// One person: details, totals, and everything that happened, newest first.
crmRouter.get(
  '/contacts/:id',
  asyncRoute(async (req, res) => {
    const c = await prisma.contact.findUnique({ where: { id: req.params.id }, include: { activities: { orderBy: { createdAt: 'desc' }, take: 200 } } });
    if (!c) throw httpError(404, 'Contact not found');
    const who = [];
    if (c.fanId) who.push({ fanId: c.fanId });
    if (c.email) who.push({ buyerEmail: c.email });
    if (c.phone) who.push({ buyerPhone: c.phone });
    const [orders, tickets, fan, posts, questions, trackIds] = await Promise.all([
      who.length ? prisma.order.findMany({ where: { OR: who, status: { in: ['paid', 'refunded'] } }, orderBy: { createdAt: 'desc' }, take: 100 }) : [],
      c.fanId ? prisma.ticket.findMany({ where: { fanId: c.fanId }, include: { event: { select: { title: true, slug: true, startAt: true } } }, orderBy: { createdAt: 'desc' }, take: 100 }) : [],
      c.fanId ? prisma.fan.findUnique({ where: { id: c.fanId }, select: { handle: true, createdAt: true, bannedUntil: true, _count: { select: { posts: true, comments: true, follows: true, rsvps: true } } } }) : null,
      c.fanId ? prisma.post.count({ where: { fanId: c.fanId } }) : 0,
      c.fanId ? prisma.artistQuestion.count({ where: { fanId: c.fanId } }) : 0,
      c.fanId ? prisma.trackIdRequest.count({ where: { fanId: c.fanId } }) : 0,
    ]);
    const events = new Map();
    const evIds = [...new Set(orders.map((o) => o.eventId).filter(Boolean))];
    if (evIds.length) for (const e of await prisma.event.findMany({ where: { id: { in: evIds } }, select: { id: true, title: true } })) events.set(e.id, e.title);
    const dollars = (n) => '$' + (n / 100).toFixed(2);
    const timeline = [
      ...c.activities.map((a) => ({ id: a.id, kind: a.kind, text: a.text, at: a.createdAt, by: a.byName, dueAt: a.dueAt, doneAt: a.doneAt })),
      ...orders.map((o) => ({
        kind: o.status === 'refunded' ? 'refund' : 'purchase',
        text: `${o.source === 'box_office' ? 'Box office' : o.source === 'comp' ? 'Comp' : 'Bought'} ${o.qty || ''} ${o.qty === 1 ? 'ticket' : 'tickets'}${events.get(o.eventId) ? ' for ' + events.get(o.eventId) : ''}, ${dollars(o.totalCents)}${o.feeCents ? ' incl. ' + dollars(o.feeCents) + ' fee' : ''}${o.status === 'refunded' ? ` (refunded ${dollars(o.refundedCents)})` : ''}`,
        at: o.createdAt, by: o.source === 'box_office' ? 'Box office' : 'Checkout',
      })),
      ...tickets.filter((t) => t.checkedInAt).map((t) => ({ kind: 'checkin', text: `Checked in at ${t.event.title}`, at: t.checkedInAt, by: 'Door' })),
      ...(fan ? [{ kind: 'signup', text: `Joined the app${fan.handle ? ' as @' + fan.handle : ''}`, at: fan.createdAt, by: 'App' }] : []),
    ].sort((a, b) => new Date(b.at) - new Date(a.at));
    res.json({
      contact: shapeContact(c),
      app: fan ? { handle: fan.handle, joinedAt: fan.createdAt, banned: Boolean(fan.bannedUntil && fan.bannedUntil > new Date()), posts, comments: fan._count.comments, follows: fan._count.follows, going: fan._count.rsvps, questions, trackIds } : null,
      shows: tickets.map((t) => ({ title: t.event.title, slug: t.event.slug, startAt: t.event.startAt, tier: t.tierName, checkedIn: Boolean(t.checkedInAt), voided: Boolean(t.voidedAt) })),
      timeline,
      tasks: c.activities.filter((a) => a.kind === 'task').map((a) => ({ id: a.id, text: a.text, dueAt: a.dueAt, doneAt: a.doneAt })),
    });
  })
);

const editSchema = z.object({
  name: z.string().trim().max(80).optional(),
  email: z.string().trim().max(120).nullable().optional(),
  phone: z.string().trim().max(30).nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(30)).max(20).optional(),
  status: z.enum(['active', 'do_not_contact']).optional(),
  emailOptIn: z.boolean().optional(),
  smsOptIn: z.boolean().optional(),
  assignedTo: z.string().trim().max(60).nullable().optional(),
});

crmRouter.patch(
  '/contacts/:id',
  asyncRoute(async (req, res) => {
    const body = editSchema.parse(req.body || {});
    const data = { ...body };
    if ('email' in body) {
      data.email = body.email ? normEmail(body.email) : null;
      if (body.email && !data.email) throw httpError(400, 'That email doesn’t look right');
      if (data.email) {
        const other = await prisma.contact.findUnique({ where: { email: data.email } });
        if (other && other.id !== req.params.id) throw httpError(409, `${data.email} is already on ${other.name || 'another contact'}. Merge them instead.`);
      }
    }
    if ('phone' in body) {
      data.phone = body.phone ? normPhone(body.phone) : null;
      if (body.phone && !data.phone) throw httpError(400, 'That phone number doesn’t look right. Use 10 digits, or + and the country code.');
    }
    if (body.tags) data.tags = JSON.stringify([...new Set(body.tags)]);
    if (body.status === 'do_not_contact') Object.assign(data, { smsOptIn: false, emailOptIn: false });
    const before = await prisma.contact.findUnique({ where: { id: req.params.id } });
    if (!before) throw httpError(404, 'Contact not found');
    const c = await prisma.contact.update({ where: { id: before.id }, data });
    // Opting in or out of texts in the CRM carries to the app account.
    if (c.fanId && 'smsOptIn' in data) await prisma.fan.update({ where: { id: c.fanId }, data: { smsOptIn: c.smsOptIn } }).catch(() => null);
    const changed = Object.keys(body).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(c[k]));
    if (changed.length) await prisma.crmActivity.create({ data: { contactId: c.id, kind: 'note', text: `Updated ${changed.join(', ')}`, byName: by(req) } });
    res.json(shapeContact(c));
  })
);

// Add someone by hand (a promoter met them, a venue sent the list).
crmRouter.post(
  '/contacts',
  asyncRoute(async (req, res) => {
    const body = editSchema.extend({ note: z.string().trim().max(500).optional() }).parse(req.body || {});
    if (!normEmail(body.email) && !normPhone(body.phone)) throw httpError(400, 'Add an email or a phone number');
    const c = await upsertContact({ ...body, source: 'manual', sourceDetail: 'Added by ' + by(req) });
    if (body.note) await prisma.crmActivity.create({ data: { contactId: c.id, kind: 'note', text: body.note, byName: by(req) } });
    res.status(201).json(shapeContact(await refreshContact(c.id)));
  })
);

const activitySchema = z.object({
  kind: z.enum(['note', 'task', 'call']),
  text: z.string().trim().min(1).max(1000),
  dueAt: z.coerce.date().optional(),
});

crmRouter.post(
  '/contacts/:id/activity',
  asyncRoute(async (req, res) => {
    const body = activitySchema.parse(req.body);
    const c = await prisma.contact.findUnique({ where: { id: req.params.id } });
    if (!c) throw httpError(404, 'Contact not found');
    const a = await prisma.crmActivity.create({ data: { contactId: c.id, kind: body.kind, text: body.text, dueAt: body.dueAt || null, byName: by(req) } });
    await prisma.contact.update({ where: { id: c.id }, data: { updatedAt: new Date() } });
    res.status(201).json({ id: a.id, kind: a.kind, text: a.text, at: a.createdAt, by: a.byName, dueAt: a.dueAt });
  })
);

crmRouter.post(
  '/tasks/:id/done',
  asyncRoute(async (req, res) => {
    const a = await prisma.crmActivity.update({ where: { id: req.params.id }, data: { doneAt: new Date() } }).catch(() => null);
    if (!a) throw httpError(404, 'Task not found');
    res.json({ id: a.id, doneAt: a.doneAt });
  })
);

// Open tasks across every contact, soonest due first.
crmRouter.get(
  '/tasks',
  asyncRoute(async (req, res) => {
    const list = await prisma.crmActivity.findMany({ where: { kind: 'task', doneAt: null }, include: { contact: { select: { id: true, name: true, email: true, phone: true } } }, take: 200 });
    list.sort((a, b) => (a.dueAt ? +a.dueAt : Infinity) - (b.dueAt ? +b.dueAt : Infinity) || +a.createdAt - +b.createdAt);
    res.json(list.map((a) => ({ id: a.id, text: a.text, dueAt: a.dueAt, by: a.byName, contact: { id: a.contact.id, name: a.contact.name || a.contact.email || a.contact.phone } })));
  })
);

// Merge a duplicate into this contact: activities move over, details fill in, the duplicate goes.
crmRouter.post(
  '/contacts/:id/merge',
  asyncRoute(async (req, res) => {
    const { from } = z.object({ from: z.string() }).parse(req.body);
    if (from === req.params.id) throw httpError(400, 'Pick a different contact to merge in');
    const [keep, dupe] = await Promise.all([prisma.contact.findUnique({ where: { id: req.params.id } }), prisma.contact.findUnique({ where: { id: from } })]);
    if (!keep || !dupe) throw httpError(404, 'Contact not found');
    if (keep.fanId && dupe.fanId) throw httpError(409, 'Both have app accounts, so they’re different people');
    await prisma.$transaction(async (tx) => {
      await tx.crmActivity.updateMany({ where: { contactId: dupe.id }, data: { contactId: keep.id } });
      await tx.contact.delete({ where: { id: dupe.id } });
      await tx.contact.update({
        where: { id: keep.id },
        data: {
          fanId: keep.fanId || dupe.fanId, email: keep.email || dupe.email, phone: keep.phone || dupe.phone, name: keep.name || dupe.name,
          emailOptIn: keep.emailOptIn || dupe.emailOptIn, smsOptIn: keep.smsOptIn || dupe.smsOptIn,
          tags: JSON.stringify([...new Set([...parseTags(keep.tags), ...parseTags(dupe.tags)])]),
          firstSeenAt: keep.firstSeenAt < dupe.firstSeenAt ? keep.firstSeenAt : dupe.firstSeenAt,
        },
      });
      await tx.crmActivity.create({ data: { contactId: keep.id, kind: 'note', text: `Merged in ${dupe.name || dupe.email || dupe.phone}`, byName: by(req) } });
    });
    res.json(shapeContact(await refreshContact(keep.id)));
  })
);

// Possible duplicates: same name with different email/phone, or same phone twice.
crmRouter.get(
  '/duplicates',
  asyncRoute(async (req, res) => {
    const list = await prisma.contact.findMany({ select: { id: true, name: true, email: true, phone: true, fanId: true } });
    const groups = new Map();
    const add = (k, c) => {
      if (!k) return;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(c);
    };
    for (const c of list) {
      add(c.phone && 'p:' + c.phone, c);
      add(c.name && c.name.trim().split(/\s+/).length > 1 && 'n:' + c.name.trim().toLowerCase(), c);
    }
    res.json([...groups.entries()].filter(([, g]) => g.length > 1 && g.filter((c) => c.fanId).length < 2).map(([k, g]) => ({ match: k.startsWith('p:') ? 'phone' : 'name', contacts: g })));
  })
);

// Partner exports: rows of { name, email, phone, tags, smsOptIn, emailOptIn }.
// The browser parses the CSV so the column names can be mapped there.
const importSchema = z.object({
  source: z.string().trim().max(60).default('Import'),
  rows: z.array(z.object({
    name: z.string().trim().max(80).optional(),
    email: z.string().trim().max(120).optional(),
    phone: z.string().trim().max(30).optional(),
    tags: z.array(z.string().trim().min(1).max(30)).max(10).optional(),
    smsOptIn: z.boolean().optional(),
    emailOptIn: z.boolean().optional(),
  })).min(1).max(5000),
});

crmRouter.post(
  '/import',
  asyncRoute(async (req, res) => {
    const body = importSchema.parse(req.body);
    let added = 0;
    let updated = 0;
    let skipped = 0;
    const before = await prisma.contact.count();
    for (const r of body.rows) {
      if (!normEmail(r.email) && !normPhone(r.phone)) {
        skipped++;
        continue;
      }
      const c = await upsertContact({ ...r, source: 'import', sourceDetail: body.source, tags: [...(r.tags || []), body.source] });
      if (c) updated++;
    }
    added = (await prisma.contact.count()) - before;
    updated -= added;
    res.json({ added, updated, skipped });
  })
);

crmRouter.get(
  '/export.csv',
  asyncRoute(async (req, res) => {
    const rows = filtered(await allShaped(), req.query);
    const cell = (v) => {
      const s = String(v ?? '');
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const head = ['Name', 'Email', 'Phone', 'Stage', 'Score', 'Orders', 'Tickets', 'Shows', 'Spend', 'Favorite artist', 'Source', 'Tags', 'Email opt-in', 'SMS opt-in', 'Last seen', 'First seen'];
    const lines = rows.map((c) => [c.name, c.email, c.phone, c.stage, c.rfm.score, c.ordersCount, c.ticketsCount, c.showsAttended, (c.spendCents / 100).toFixed(2), c.favoriteArtist, c.source, c.tags.join('; '), c.emailOptIn ? 'yes' : 'no', c.smsOptIn ? 'yes' : 'no', c.lastSeenAt ? new Date(c.lastSeenAt).toISOString().slice(0, 10) : '', new Date(c.firstSeenAt).toISOString().slice(0, 10)]);
    res.type('text/csv').attachment('subcurrent-contacts.csv').send([head, ...lines].map((r) => r.map(cell).join(',')).join('\n') + '\n');
  })
);

// Message one contact or a whole segment. Each channel only reaches people
// who can get it: texts need an opt-in and a phone, email an opt-in and an
// address, push an app account with notifications on. Do-not-contact is skipped.
const sendSchema = z.object({
  channel: z.enum(['sms', 'email', 'push']),
  text: z.string().trim().min(1).max(1000),
  subject: z.string().trim().max(120).optional(),
  contactIds: z.array(z.string()).max(5000).optional(),
  segment: z.string().optional(),
  q: z.string().optional(),
  tag: z.string().optional(),
  dryRun: z.boolean().optional(),
});

crmRouter.post(
  '/send',
  asyncRoute(async (req, res) => {
    const body = sendSchema.parse(req.body);
    const all = await allShaped();
    const picked = body.contactIds?.length ? all.filter((c) => body.contactIds.includes(c.id)) : filtered(all, { segment: body.segment, q: body.q, tag: body.tag });
    const reachable = picked.filter((c) => c.status === 'active' && (body.channel === 'sms' ? c.smsOptIn && c.phone : body.channel === 'email' ? c.emailOptIn && c.email : c.fanId));
    const live = { sms: smsLive, email: emailLive, push: pushConfigured }[body.channel];
    if (body.dryRun) return res.json({ picked: picked.length, reachable: reachable.length, live });
    const stamp = body.channel === 'sms' ? `${body.text}\nReply STOP to opt out.` : body.text;
    let sent = 0;
    let failed = 0;
    for (const c of reachable) {
      let r;
      try {
        if (body.channel === 'sms') r = await sendSms({ to: c.phone, body: stamp });
        else if (body.channel === 'email') r = await sendEmail({ to: c.email, subject: body.subject || 'From Subcurrent', text: body.text });
        else r = await notifyFan(c.fanId, { title: 'Subcurrent', body: body.text.slice(0, 180), url: './' });
      } catch (e) {
        r = { ok: false, error: e.message };
      }
      const ok = r && r.ok !== false && (body.channel !== 'push' || r.sent > 0);
      if (ok) sent++;
      else failed++;
      await prisma.crmActivity.create({ data: { contactId: c.id, kind: body.channel, text: (ok ? '' : 'Not delivered: ') + (body.subject ? body.subject + ': ' : '') + body.text.slice(0, 300) + (r?.mock ? ' (simulated)' : ''), byName: by(req) } });
    }
    res.json({ picked: picked.length, reachable: reachable.length, sent, failed, live, simulated: !live });
  })
);

export { lifecycle, rfm };
