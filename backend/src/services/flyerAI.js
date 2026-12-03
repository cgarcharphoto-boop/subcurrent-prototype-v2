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

const SCHEMA_PROMPT = `You are reading a concert/event flyer image. Extract exactly these fields as
strict JSON, with no prose before or after: {"title":string,"date":string,"doors":string,
"ageLimit":string,"genres":string,"venueGuess":string|null,"lineup":string[]}.
If a field truly cannot be read, use an empty string (or null for venueGuess). Do not guess a
venue address — venues are never printed on these flyers and must come from the owner's saved
list, not the image.`;

// What the owner sees when no AI is available, so the flow still demos end to end.
const SAMPLE = {
  title: 'Undertow Afters',
  date: 'Saturday, November 15',
  doors: '2:00 AM',
  ageLimit: '21+',
  genres: 'Psybass, glitch, downtempo',
  venueGuess: null,
  lineup: ['Secret guests'],
};

// imageBase64 should be a data URL body (no "data:image/...;base64," prefix) plus its media type.
export async function readFlyer({ imageBase64, mediaType = 'image/jpeg' }) {
  if (!flyerAiLive) return { ok: true, mock: true, fields: SAMPLE };
  const anthropic = await getClient();
  let msg;
  try {
    msg = await anthropic.messages.create({
      model: env.anthropicModel,
      max_tokens: 1024,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: mediaType, data: imageBase64 } },
            { type: 'text', text: SCHEMA_PROMPT },
          ],
        },
        // Prefill the reply with an open brace so the model emits only the JSON
        // object — no preamble, no ```json fence — and the output always starts
        // at `{`. Without this the model sometimes added prose and ran past the
        // token cap before closing the object, leaving unparseable JSON.
        { role: 'assistant', content: '{' },
      ],
    });
  } catch (err) {
    // A rejected key or an outage shouldn't break the owner's flow: hand back the sample, flagged.
    console.warn('flyer AI unavailable:', err.status || '', err.message);
    return { ok: true, mock: true, fallback: 'ai_unavailable', fields: SAMPLE };
  }
  // The prefill `{` is not echoed back, so prepend it, then keep everything
  // through the final closing brace (drops any trailing text or cutoff).
  const body = msg.content.find((b) => b.type === 'text')?.text || '';
  let fields;
  try {
    fields = JSON.parse(('{' + body).replace(/[^}]*$/, ''));
  } catch {
    // Don't 502 the owner on a parse miss or a max_tokens cutoff: log it and
    // fall back to the sample, flagged, like the unavailable path.
    console.warn('flyer AI parse failed:', msg.stop_reason, JSON.stringify(body).slice(0, 300));
    return { ok: true, mock: true, fallback: 'parse_failed', fields: SAMPLE };
  }
  // Normalize to the schema so the UI always gets every field in the right shape.
  return {
    ok: true,
    mock: false,
    fields: {
      title: fields.title || '',
      date: fields.date || '',
      doors: fields.doors || '',
      ageLimit: fields.ageLimit || '',
      genres: fields.genres || '',
      venueGuess: fields.venueGuess ?? null,
      lineup: Array.isArray(fields.lineup) ? fields.lineup : [],
    },
  };
}
