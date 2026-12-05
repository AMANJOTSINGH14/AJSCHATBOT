// Shared with the legacy billing system, which parses this exact format.
// Frozen: do not change.
export function formatAlert(event) {
  const amount = (event.amountCents / 100).toFixed(2);
  return `PAYMENT ${event.id} ${event.currency} ${amount} ${event.status.toUpperCase()}`;
}
