// Subcurrent sells its own tickets. The fan pays face value plus a service
// fee, and the fee is Subcurrent's: it never counts toward the venue's share.
export function feePerTicket(priceCents, event) {
  if (!priceCents) return 0; // free tickets carry no fee
  const bps = event?.fanFeeBps ?? 800;
  const flat = event?.fanFeeCents ?? 100;
  return Math.round((priceCents * bps) / 10000) + flat;
}

export function quote(priceCents, qty, event) {
  const fee = feePerTicket(priceCents, event);
  return { unitCents: priceCents, feeEachCents: fee, subtotalCents: priceCents * qty, feeCents: fee * qty, totalCents: (priceCents + fee) * qty };
}

// What Stripe charges on a US card: 2.9% + 30c. Used only when the real fee
// from the balance transaction isn't known (mock mode or not fetched yet).
export function estimateProcessing(totalCents) {
  return totalCents ? Math.round(totalCents * 0.029) + 30 : 0;
}

// The venue's cut: flat rent plus a percentage of ticket face value.
export function venueFee(event, faceGrossCents) {
  const flat = event?.venueFeeCents || 0;
  const pct = event?.venueFeePct || 0;
  const share = Math.round((faceGrossCents * pct) / 100);
  return { flat, pct, share, total: flat + share };
}
