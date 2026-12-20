import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../db.js';
import { requireOwner } from '../middleware/auth.js';
import { asyncRoute } from '../middleware/errors.js';
import { reconcileShow, runReconciliation, applyFix, autoReconcile } from '../services/reconcile.js';

export const reconcileRouter = Router();
reconcileRouter.use(requireOwner);
export const cronRouter = Router();

const by = (req) => (req.auth.role === 'admin' ? 'Owner' : 'Team');

async function showId(idOrSlug) {
  const e = await prisma.event.findFirst({ where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] }, select: { id: true } });
  if (!e) throw Object.assign(new Error('Show not found'), { status: 404 });
  return e.id;
}

// Every show with its latest check. Opening the list re-checks any finished
// show whose last run is older than six hours, so it stays current on its own.
reconcileRouter.get(
  '/',
  asyncRoute(async (req, res) => {
    const auto = await autoReconcile({ limit: 3, stripeCheck: false }).catch((e) => ({ error: e.message }));
    const events = await prisma.event.findMany({ where: { status: { not: 'draft' } }, orderBy: { startAt: 'desc' }, select: { id: true, slug: true, title: true, startAt: true, status: true, reconciledAt: true, reconciledBy: true } });
    const runs = await prisma.reconciliation.findMany({ where: { eventId: { in: events.map((e) => e.id) } }, orderBy: { createdAt: 'desc' } });
    const latest = new Map();
    for (const r of runs) if (!latest.has(r.eventId)) latest.set(r.eventId, r);
    res.json({
      auto,
      shows: events.map((e) => {
        const r = latest.get(e.id);
        const issues = r ? JSON.parse(r.issuesJson) : null;
        const totals = r ? JSON.parse(r.totalsJson) : null;
        return {
          ...e,
          signedOff: Boolean(e.reconciledAt),
          last: r ? { at: r.createdAt, status: r.status, auto: r.auto, errors: issues.filter((i) => i.severity === 'error').length, warnings: issues.filter((i) => i.severity === 'warn').length, net: totals.net, gross: totals.gross } : null,
        };
      }),
    });
  })
);

reconcileRouter.get(
  '/:id',
  asyncRoute(async (req, res) => {
    const id = await showId(req.params.id);
    const [check, history] = await Promise.all([
      reconcileShow(id),
      prisma.reconciliation.findMany({ where: { eventId: id }, orderBy: { createdAt: 'desc' }, take: 10 }),
    ]);
    res.json({ ...check, history: history.map((h) => ({ id: h.id, at: h.createdAt, status: h.status, auto: h.auto, by: h.byName, fixed: JSON.parse(h.fixedJson), issues: JSON.parse(h.issuesJson).length })) });
  })
);

reconcileRouter.post(
  '/:id/run',
  asyncRoute(async (req, res) => {
    const id = await showId(req.params.id);
    res.json(await runReconciliation(id, { byName: by(req) }));
  })
);

const fixSchema = z.object({
  action: z.enum(['set_sold', 'void_tickets', 'expire_order', 'mark_refunded', 'close_shifts']),
  tierId: z.string().optional(),
  to: z.number().int().min(0).optional(),
  orderId: z.string().optional(),
  cents: z.number().int().min(0).optional(),
  at: z.string().optional(),
});

reconcileRouter.post(
  '/:id/fix',
  asyncRoute(async (req, res) => {
    const id = await showId(req.params.id);
    const fix = fixSchema.parse(req.body);
    const done = await applyFix(id, fix);
    res.json({ done, ...(await reconcileShow(id, { stripeCheck: false })) });
  })
);

// Sign off: the show's numbers are final. A show with open problems needs a note saying why.
reconcileRouter.post(
  '/:id/signoff',
  asyncRoute(async (req, res) => {
    const { note } = z.object({ note: z.string().trim().max(200).optional() }).parse(req.body || {});
    const id = await showId(req.params.id);
    const check = await reconcileShow(id, { stripeCheck: false });
    const open = check.issues.filter((i) => i.severity === 'error');
    if (open.length && !note) return res.status(409).json({ error: `${open.length} problem${open.length === 1 ? '' : 's'} still open. Fix ${open.length === 1 ? 'it' : 'them'}, or add a note saying why it’s fine.`, issues: open });
    const name = by(req) + (note ? `: ${note}` : '');
    const e = await prisma.event.update({ where: { id }, data: { reconciledAt: new Date(), reconciledBy: name }, select: { id: true, slug: true, reconciledAt: true, reconciledBy: true } });
    await prisma.reconciliation.create({ data: { eventId: id, status: check.status, issuesJson: JSON.stringify(check.issues), totalsJson: JSON.stringify(check.totals), byName: 'Signed off by ' + name } });
    res.json({ event: e });
  })
);

reconcileRouter.post(
  '/:id/reopen',
  asyncRoute(async (req, res) => {
    const id = await showId(req.params.id);
    const e = await prisma.event.update({ where: { id }, data: { reconciledAt: null, reconciledBy: null }, select: { id: true, slug: true, reconciledAt: true } });
    res.json({ event: e });
  })
);

// Settlement sheet for the venue and the accountant.
reconcileRouter.get(
  '/:id/settlement.csv',
  asyncRoute(async (req, res) => {
    const id = await showId(req.params.id);
    const r = await reconcileShow(id, { stripeCheck: false });
    const t = r.totals;
    const d = (c) => (c / 100).toFixed(2);
    const rows = [
      ['Settlement', r.event.title, new Date(r.event.startAt).toISOString().slice(0, 10)],
      [],
      ['Tickets sold', t.sold],
      ['Checked in', t.checkedIn],
      ['Walk-ups', t.walkups],
      ['No-shows', t.noShows],
      [],
      ['Ticket sales (face)', d(t.face)],
      ['Fan service fees', d(t.fees)],
      ['Gross', d(t.gross)],
      ['Refunded', d(-t.refunded)],
      ['Card processing', d(-t.processing)],
      [`Venue fee ($${d(t.venueFlat)} flat + ${t.venuePct}% of tickets)`, d(-t.venue)],
      ...Object.entries(t.expensesByCategory).map(([k, v]) => ['Expense: ' + k, d(-v)]),
      ['Crew labor (' + t.laborHours + ' h)', d(-t.labor)],
      ['Net', d(t.net)],
      [],
      ['Venue owed', d(t.venueSettlement.owed)],
      ['Cash held at the door', d(t.venueSettlement.cashHeldAtDoor)],
      ['Due to the venue', d(t.venueSettlement.due)],
      [],
      ['Status', r.status === 'balanced' ? 'Balanced' : 'Needs review'],
      ...r.issues.map((i) => [i.severity, i.title]),
    ];
    const cell = (v) => {
      const s = String(v ?? '');
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    res.type('text/csv').attachment(`settlement-${r.event.slug}.csv`).send(rows.map((row) => row.map(cell).join(',')).join('\n') + '\n');
  })
);

// Vercel Cron calls this daily with "Authorization: Bearer $CRON_SECRET".
// Without the secret set, it refuses (the list view still auto-checks).
cronRouter.get(
  '/reconcile',
  asyncRoute(async (req, res) => {
    const secret = process.env.CRON_SECRET;
    if (!secret) return res.status(503).json({ error: 'CRON_SECRET is not set' });
    if (req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: 'Bad cron secret' });
    res.json(await autoReconcile({ maxAgeMs: 20 * 3_600_000, limit: 10 }));
  })
);
