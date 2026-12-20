import { env } from '../env.js';

export const flyerAiLive = Boolean(env.anthropicKey);
let client = null;

async function getClient() {
  if (!client) {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    client = new Anthropic({ apiKey: env.anthropicKey });
  }
  return client;
}

// Claude only reads these media types; anything else (HEIC from an iPhone, say)
// must be converted in the browser first, which connect.js does.
const MEDIA_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

// Structured outputs guarantee the reply parses against this schema, so there is
// no prefill (current models reject an assistant prefill with a 400, which is
// what silently turned every production read into the sample) and no brace
// trimming.
const FIELDS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'date', 'dateISO', 'doors', 'doorsTime', 'ageLimit', 'genres', 'venueGuess', 'lineup', 'tiers'],
  properties: {
    title: { type: 'string', description: 'Event name as printed' },
    date: { type: 'string', description: 'Date as printed on the flyer' },
    dateISO: { type: 'string', description: 'The same date as YYYY-MM-DD, or empty if no date is printed' },
    doors: { type: 'string', description: 'Door or start time as printed' },
    doorsTime: { type: 'string', description: 'Door time as 24-hour HH:MM, or empty' },
    ageLimit: { type: 'string', description: 'e.g. 21+, 18+, All ages; empty if not printed' },
    genres: { type: 'string', description: 'Genres or styles, comma separated' },
    venueGuess: { type: ['string', 'null'], description: 'Venue name only if clearly printed, else null' },
    lineup: { type: 'array', items: { type: 'string' }, description: 'Artist names, headliner first' },
    tiers: {
      type: 'array',
      description: 'Ticket prices printed on the flyer; empty if none',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'price'],
        properties: { name: { type: 'string' }, price: { type: 'number', description: 'Price in dollars' } },
      },
    },
  },
};

const prompt = (today) => `Read this event flyer and fill in the fields.
Today is ${today}. When the flyer gives a date without a year, use the next date on or after today.
Copy names exactly as printed. Use an empty string for anything the flyer doesn't show.
Never invent a venue address: addresses come from the owner's saved venues, not the flyer.`;

// What the owner sees when no AI is available, so the flow still demos end to end.
const SAMPLE = {
  title: 'Undertow Afters',
  date: 'Saturday, November 15',
  dateISO: '',
  doors: '2:00 AM',
  doorsTime: '02:00',
  ageLimit: '21+',
  genres: 'Psybass, glitch, downtempo',
  venueGuess: null,
  lineup: ['Secret guests'],
  tiers: [],
};

const sample = (fallback, detail) => ({ ok: true, mock: true, ...(fallback && { fallback }), ...(detail && { detail }), fields: SAMPLE });

const str = (v) => (typeof v === 'string' ? v.trim() : '');

export function normalizeFields(f) {
  return {
    title: str(f.title),
    date: str(f.date),
    dateISO: /^\d{4}-\d{2}-\d{2}$/.test(str(f.dateISO)) ? str(f.dateISO) : '',
    doors: str(f.doors),
    doorsTime: /^\d{2}:\d{2}$/.test(str(f.doorsTime)) ? str(f.doorsTime) : '',
    ageLimit: str(f.ageLimit),
    genres: str(f.genres),
    venueGuess: str(f.venueGuess) || null,
    lineup: Array.isArray(f.lineup) ? f.lineup.map(str).filter(Boolean) : [],
    tiers: Array.isArray(f.tiers)
      ? f.tiers
          .filter((t) => t && Number.isFinite(Number(t.price)) && Number(t.price) >= 0)
          .map((t) => ({ name: str(t.name) || 'General admission', price: Math.round(Number(t.price) * 100) / 100 }))
      : [],
  };
}

// imageBase64 is the base64 body (no "data:image/...;base64," prefix) plus its media type.
export async function readFlyer({ imageBase64, mediaType = 'image/jpeg' }) {
  if (!flyerAiLive) return sample();
  if (!MEDIA_TYPES.includes(mediaType)) return { ok: false, error: 'unsupported_image', detail: `Send a JPEG, PNG, GIF or WebP image, not ${mediaType}.` };
  const anthropic = await getClient();
  const request = (withFallbacks) =>
    anthropic.messages.create(
      {
        model: env.anthropicModel,
        max_tokens: 4096,
        output_config: { effort: 'low', format: { type: 'json_schema', schema: FIELDS_SCHEMA } },
        // On a safety decline the API reruns the request on a fallback model in the same call.
        ...(withFallbacks && { fallbacks: 'default' }),
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image', source: { type: 'base64', media_type: mediaType, data: imageBase64 } },
              { type: 'text', text: prompt(new Date().toISOString().slice(0, 10)) },
            ],
          },
        ],
      },
      { ...(withFallbacks && { headers: { 'anthropic-beta': 'server-side-fallback-2026-07-01' } }), timeout: 25_000, maxRetries: 1 }
    );
  let msg;
  try {
    try {
      msg = await request(true);
    } catch (err) {
      // If the account or model rejects the fallback beta, read without it
      // rather than hand the owner the sample.
      if (err.status !== 400) throw err;
      console.warn('flyer AI: retrying without fallbacks:', err.message);
      msg = await request(false);
    }
  } catch (err) {
    // A rejected key or an outage shouldn't break the owner's flow: hand back the sample, flagged.
    console.warn('flyer AI unavailable:', err.status || '', err.message);
    return sample('ai_unavailable', String(err.status || '') + ' ' + String(err.message || '').slice(0, 200));
  }
  if (msg.stop_reason === 'refusal') {
    console.warn('flyer AI declined:', msg.stop_details?.category || '');
    return sample('declined');
  }
  const body = msg.content.find((b) => b.type === 'text')?.text || '';
  let fields;
  try {
    fields = JSON.parse(body);
  } catch {
    // A max_tokens cutoff is the only way structured output fails to parse.
    console.warn('flyer AI parse failed:', msg.stop_reason, JSON.stringify(body).slice(0, 300));
    return sample('parse_failed');
  }
  return { ok: true, mock: false, model: msg.model, fields: normalizeFields(fields) };
}
