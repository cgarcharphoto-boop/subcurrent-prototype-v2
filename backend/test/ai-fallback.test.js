import { describe, it, expect, beforeAll, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';

// Story 1.4: the AI features must never break the owner's flow. The Anthropic
// SDK is mocked; `mode` decides what messages.create does for the next call.
let mode = 'throw';
const calls = [];
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = {
      create: async (p) => {
        calls.push(p);
        if (mode === 'throw') throw Object.assign(new Error('organization_on_hold'), { status: 403 });
        if (mode === 'garbage') return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Sorry, I cannot read this flyer.' }] };
        if (mode === 'cutoff') return { stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"title":"Half a flyer","lineup":["A' }] };
        if (mode === 'refusal') return { stop_reason: 'refusal', stop_details: { category: null }, content: [] };
        if (mode === 'nobeta') { mode = 'flyer'; throw Object.assign(new Error('unknown beta'), { status: 400 }); }
        if (mode === 'flyer') return { model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: '{"title":" Deep Current ","date":"Fri Jan 9","dateISO":"2027-01-09","doors":"10 PM","doorsTime":"22:00","ageLimit":"21+","genres":"bass","venueGuess":"","lineup":["Kaya","Rho",""],"tiers":[{"name":"Early","price":15},{"name":"","price":"20"}]}' }] };
        if (mode === 'recap') return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'A strong night. Doors moved fast. Bar ran dry at 1. Stock more ice.' }] };
        throw new Error('unknown mode ' + mode);
      },
    };
  },
}));

let app, ownerToken, slug;
const own = (r) => r.set('Authorization', `Bearer ${ownerToken}`);
const flyer = () => own(request(app).post('/owner/flyer-read')).send({ imageBase64: 'aGVsbG8=', mediaType: 'image/png' });

beforeAll(async () => {
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test'; // flyerAiLive is computed at import
  ({ app } = await import('../src/app.js'));
  const { prisma } = await import('../src/db.js');
  const { sign } = await import('../src/middleware/auth.js');
  const stamp = Date.now();
  const owner = await prisma.owner.create({
    data: { email: `owner-ai-${stamp}@subcurrent.test`, name: 'AI Owner', role: 'admin', passwordHash: await bcrypt.hash('x', 4) },
  });
  ownerToken = sign({ sub: owner.id, kind: 'owner', role: 'admin' });
  slug = `ai-show-${stamp}`;
  await prisma.event.create({
    data: {
      title: 'AI Night', slug, status: 'on_sale', startAt: new Date(Date.now() - 3600_000), doorsAt: new Date(Date.now() - 5400_000),
      tiers: { create: [{ name: 'GA', priceCents: 2000, capacity: 50, soldCount: 12 }] },
    },
  });
});

describe('flyer reading with a live key (Story 1.4)', () => {
  it('falls back to the sample, flagged, when Anthropic rejects the call', async () => {
    mode = 'throw';
    const r = await flyer();
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, mock: true, fallback: 'ai_unavailable' });
    expect(r.body.fields.title).toBeTruthy();
  });

  it('falls back with parse_failed instead of a 502 when the reply is not JSON', async () => {
    mode = 'garbage';
    const r = await flyer();
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, mock: true, fallback: 'parse_failed' });
  });

  it('falls back with parse_failed when the reply is cut off mid-object', async () => {
    mode = 'cutoff';
    const r = await flyer();
    expect(r.status).toBe(200);
    expect(r.body.fallback).toBe('parse_failed');
  });

  it('falls back with declined when the model refuses', async () => {
    mode = 'refusal';
    const r = await flyer();
    expect(r.body).toMatchObject({ ok: true, mock: true, fallback: 'declined' });
  });

  it('rejects image types Claude cannot read, with a 415', async () => {
    const r = await own(request(app).post('/owner/flyer-read')).send({ imageBase64: 'aGVsbG8=', mediaType: 'image/heic' });
    expect(r.status).toBe(415);
    expect(r.body.error).toBe('unsupported_image');
  });

  it('reads a real reply with structured output, no prefill, and normalizes fields', async () => {
    mode = 'flyer';
    const r = await flyer();
    expect(r.status).toBe(200);
    expect(r.body.mock).toBe(false);
    expect(r.body.fields).toEqual({
      title: 'Deep Current', date: 'Fri Jan 9', dateISO: '2027-01-09', doors: '10 PM', doorsTime: '22:00', ageLimit: '21+', genres: 'bass',
      venueGuess: null, lineup: ['Kaya', 'Rho'], tiers: [{ name: 'Early', price: 15 }, { name: 'General admission', price: 20 }],
    });
    const last = calls.at(-1);
    expect(last.messages.every((m) => m.role === 'user')).toBe(true);
    expect(last.output_config.format.type).toBe('json_schema');
    expect(last.fallbacks).toBe('default');
    expect(last.temperature).toBeUndefined();
  });

  it('retries without the fallback beta when the API rejects it', async () => {
    mode = 'nobeta';
    const r = await flyer();
    expect(r.body.mock).toBe(false);
    expect(r.body.fields.title).toBe('Deep Current');
    expect(calls.at(-1).fallbacks).toBeUndefined();
  });
});

describe('night recap with a live key (Story 1.4)', () => {
  it('falls back to the template when Anthropic fails', async () => {
    mode = 'throw';
    const r = await own(request(app).get('/owner/night-report').query({ event: slug }));
    expect(r.status).toBe(200);
    expect(r.body.summary.ai).toBe(false);
    expect(r.body.summary.text).toBeTruthy();
  });

  it('uses the AI recap when the call succeeds', async () => {
    mode = 'recap';
    const r = await own(request(app).get('/owner/night-report').query({ event: slug }));
    expect(r.status).toBe(200);
    expect(r.body.summary).toEqual({ text: 'A strong night. Doors moved fast. Bar ran dry at 1. Stock more ice.', ai: true });
  });
});
