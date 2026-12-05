import { formatAlert } from "../legacy/format.js";

// Called by every worker that receives a payment event from the queue.
// The queue delivers at least once, and two workers may get the same event.
export async function handlePaymentEvent(event, { store, notifier }) {
  if (await store.hasProcessed(event.id)) return false;
  await notifier.send(formatAlert(event));
  await store.markProcessed(event.id);
  return true;
}
