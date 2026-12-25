// Seat counts under load. Two buyers can both read "1 left", so the check and
// the change have to be one conditional UPDATE, which the database serializes.

// True if the seats were taken, false if the tier can't fit them.
export async function takeSeats(tx, tier, qty) {
  const r = await tx.tier.updateMany({
    where: { id: tier.id, soldCount: { lte: tier.capacity - qty } },
    data: { soldCount: { increment: qty } },
  });
  return r.count === 1;
}

export async function giveBackSeats(tx, tierId, qty) {
  const r = await tx.tier.updateMany({ where: { id: tierId, soldCount: { gte: qty } }, data: { soldCount: { decrement: qty } } });
  if (r.count === 0) await tx.tier.updateMany({ where: { id: tierId }, data: { soldCount: 0 } });
}
