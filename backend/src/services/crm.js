import { prisma } from '../db.js';
import { isGuestEmail } from './guests.js';

// The CRM fills itself: app sign-ups, checkout, box-office sales, door
// check-ins and partner imports all land here. One person is one contact,
// matched by app account first, then email, then phone.

export function normEmail(v) {
  const s = String(v || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null;
}

// US numbers by default; anything with a leading + is kept as typed.
export function normPhone(v) {
  const raw = String(v || '').trim();
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  if (raw.startsWith('+')) return digits.length >= 8 && digits.length <= 15 ? '+' + digits : null;
  if (digits.length === 10) return '+1' + digits;
  if (digits.length === 11 && digits.startsWith('1')) return '+' + digits;
  return null;
}

async function findContact({ fanId, email, phone }) {
  if (fanId) {
    const c = await prisma.contact.findUnique({ where: { fanId } });
    if (c) return c;
  }
  if (email) {
    const c = await prisma.contact.findUnique({ where: { email } });
    if (c) return c;
  }
  if (phone) return prisma.contact.findFirst({ where: { phone } });
  return null;
}

// Create or fill in a contact. Known values are never blanked, and an opt-in
// only ever turns on here (opting out is an explicit edit).
export async function upsertContact(input) {
  const email = normEmail(input.email);
  const phone = normPhone(input.phone);
  const fanId = input.fanId || null;
  if (!fanId && !email && !phone) return null;
  const found = await findContact({ fanId, email, phone });
  if (!found) {
    return prisma.contact.create({
      data: {
        fanId, email, phone, name: input.name || null,
        source: input.source || 'app', sourceDetail: input.sourceDetail || null,
        emailOptIn: Boolean(input.emailOptIn), smsOptIn: Boolean(input.smsOptIn),
        tags: JSON.stringify(input.tags || []),
      },
    });
  }
  const data = {};
  if (fanId && !found.fanId) data.fanId = fanId;
  // Another contact may already own this email (two records for one person); leave it rather than fail.
  if (email && !found.email && !(await prisma.contact.findUnique({ where: { email } }))) data.email = email;
  if (phone && !found.phone) data.phone = phone;
  if (input.name && !found.name) data.name = input.name;
  if (input.emailOptIn) data.emailOptIn = true;
  if (input.smsOptIn) data.smsOptIn = true;
  if (input.tags?.length) data.tags = JSON.stringify([...new Set([...parseTags(found.tags), ...input.tags])]);
  return Object.keys(data).length ? prisma.contact.update({ where: { id: found.id }, data }) : found;
}

export function parseTags(t) {
  try {
    const a = JSON.parse(t || '[]');
    return Array.isArray(a) ? a.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

// Recompute a contact's totals from the orders and tickets behind it.
export async function refreshContact(contactId) {
  const c = await prisma.contact.findUnique({ where: { id: contactId } });
  if (!c) return null;
  const who = [];
  if (c.fanId) who.push({ fanId: c.fanId });
  if (c.email) who.push({ buyerEmail: c.email });
  if (c.phone) who.push({ buyerPhone: c.phone });
  const orders = who.length ? await prisma.order.findMany({ where: { OR: who, status: { in: ['paid', 'refunded'] } } }) : [];
  const tickets = c.fanId
    ? await prisma.ticket.findMany({ where: { fanId: c.fanId, voidedAt: null }, select: { eventId: true, checkedInAt: true, createdAt: true } })
    : [];
  const spend = orders.reduce((n, o) => n + o.totalCents - o.refundedCents, 0);
  const paid = orders.filter((o) => o.status === 'paid');
  const attendedIds = [...new Set(tickets.filter((t) => t.checkedInAt).map((t) => t.eventId))];
  const boxOfficeAttended = paid.filter((o) => o.source === 'box_office' && o.eventId).map((o) => o.eventId);
  const attended = new Set([...attendedIds, ...boxOfficeAttended]);
  const lastOrderAt = paid.reduce((d, o) => (!d || o.createdAt > d ? o.createdAt : d), null);
  const lastCheck = tickets.reduce((d, t) => (t.checkedInAt && (!d || t.checkedInAt > d) ? t.checkedInAt : d), null);
  const lastSeenAt = [lastOrderAt, lastCheck, c.lastSeenAt].filter(Boolean).sort((a, b) => b - a)[0] || null;

  // Favorite artist: the headliner they've bought for most often.
  let favoriteArtist = c.favoriteArtist;
  const eventIds = [...new Set([...tickets.map((t) => t.eventId), ...paid.map((o) => o.eventId).filter(Boolean)])];
  if (eventIds.length) {
    const heads = await prisma.lineupSlot.findMany({ where: { eventId: { in: eventIds }, sortOrder: 0 }, include: { artist: { select: { name: true } } } });
    const count = {};
    for (const h of heads) count[h.artist.name] = (count[h.artist.name] || 0) + 1;
    favoriteArtist = Object.entries(count).sort((a, b) => b[1] - a[1])[0]?.[0] || favoriteArtist;
  }
  return prisma.contact.update({
    where: { id: c.id },
    data: {
      ordersCount: paid.length,
      ticketsCount: tickets.length + paid.filter((o) => o.source === 'box_office').reduce((n, o) => n + o.qty, 0),
      spendCents: Math.max(0, spend),
      showsAttended: attended.size,
      lastOrderAt,
      lastSeenAt,
      favoriteArtist,
    },
  });
}

// Never let the CRM break a sale or a scan.
export async function crmSafe(fn) {
  try {
    return await fn();
  } catch (e) {
    console.error('crm', e.message);
    return null;
  }
}

// Called after a paid order, a refund or a check-in.
export async function touchFan(fanId, extra = {}) {
  return crmSafe(async () => {
    const fan = fanId ? await prisma.fan.findUnique({ where: { id: fanId } }) : null;
    const c = await upsertContact({
      fanId: fan?.id, email: extra.email || (isGuestEmail(fan?.email) ? null : fan?.email), phone: extra.phone || fan?.phone, name: extra.name || (isGuestEmail(fan?.email) ? null : fan?.name),
      source: extra.source || (fan ? 'app' : 'checkout'), sourceDetail: extra.sourceDetail,
      emailOptIn: extra.emailOptIn, smsOptIn: extra.smsOptIn || fan?.smsOptIn,
    });
    return c && refreshContact(c.id);
  });
}

// Bring in everyone already on the books: every app account and every
// box-office buyer who left an email or phone.
export async function syncAll() {
  let added = 0;
  const before = await prisma.contact.count();
  // Guests join the CRM when they buy (touchFan), with the details they gave Stripe.
  const fans = await prisma.fan.findMany({ where: { passwordHash: { not: 'guest' } }, select: { id: true, email: true, phone: true, name: true, smsOptIn: true, createdAt: true } });
  for (const f of fans) {
    const c = await upsertContact({ fanId: f.id, email: f.email, phone: f.phone, name: f.name, source: 'app', smsOptIn: f.smsOptIn });
    if (c) await refreshContact(c.id);
  }
  const walkups = await prisma.order.findMany({ where: { fanId: null, status: 'paid', OR: [{ buyerEmail: { not: null } }, { buyerPhone: { not: null } }] } });
  for (const o of walkups) {
    const c = await upsertContact({ email: o.buyerEmail, phone: o.buyerPhone, name: o.buyerName, source: 'box_office' });
    if (c) await refreshContact(c.id);
  }
  added = (await prisma.contact.count()) - before;
  return { fans: fans.length, walkups: walkups.length, added };
}

const DAY = 86_400_000;

// Lifecycle stage, worked out from the totals.
export function lifecycle(c, now = Date.now()) {
  const last = c.lastSeenAt || c.lastOrderAt;
  if (!c.ordersCount && !c.ticketsCount) return 'lead';
  if (c.spendCents >= 30_000 || c.showsAttended >= 5) return last && now - last > 120 * DAY ? 'lapsed' : 'vip';
  if (last && now - last > 90 * DAY) return 'lapsed';
  if (c.showsAttended >= 2 || c.ordersCount >= 2) return 'regular';
  return 'customer';
}

// Recency, frequency and spend, each scored 0 to 5, as one 0 to 100 number.
export function rfm(c, now = Date.now()) {
  const last = c.lastSeenAt || c.lastOrderAt;
  const days = last ? (now - last) / DAY : Infinity;
  const r = days <= 30 ? 5 : days <= 60 ? 4 : days <= 90 ? 3 : days <= 180 ? 2 : last ? 1 : 0;
  const n = Math.max(c.ordersCount, c.showsAttended);
  const f = n >= 6 ? 5 : n >= 4 ? 4 : n >= 2 ? 3 : n === 1 ? 2 : 0;
  const s = c.spendCents;
  const m = s >= 50_000 ? 5 : s >= 25_000 ? 4 : s >= 10_000 ? 3 : s >= 3_000 ? 2 : s > 0 ? 1 : 0;
  return { r, f, m, score: Math.round(((r + f + m) / 15) * 100) };
}

export function shapeContact(c) {
  return {
    id: c.id,
    fanId: c.fanId,
    name: c.name || c.email || c.phone || 'Unknown',
    email: c.email,
    phone: c.phone,
    source: c.source,
    sourceDetail: c.sourceDetail,
    tags: parseTags(c.tags),
    status: c.status,
    emailOptIn: c.emailOptIn,
    smsOptIn: c.smsOptIn,
    ordersCount: c.ordersCount,
    ticketsCount: c.ticketsCount,
    spendCents: c.spendCents,
    showsAttended: c.showsAttended,
    favoriteArtist: c.favoriteArtist,
    assignedTo: c.assignedTo,
    firstSeenAt: c.firstSeenAt,
    lastOrderAt: c.lastOrderAt,
    lastSeenAt: c.lastSeenAt,
    stage: lifecycle(c),
    rfm: rfm(c),
  };
}
