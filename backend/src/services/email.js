// Email through Resend's HTTP API once RESEND_API_KEY and EMAIL_FROM are set.
// Until then sends are simulated and say so.
export const emailLive = Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM);

export async function sendEmail({ to, subject, text }) {
  if (!emailLive) {
    console.log(`[email mock] to=${to} subject=${subject}`);
    return { ok: true, mock: true };
  }
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: process.env.EMAIL_FROM, to, subject, text }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return { ok: false, error: j.message || `Email failed (${r.status})` };
  return { ok: true, mock: false, id: j.id };
}
