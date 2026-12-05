import { test } from "node:test";
import assert from "node:assert/strict";
import { handlePaymentEvent } from "../src/alerts.js";
import { createEventStore } from "../src/store.js";
import { createNotifier } from "../src/notifier.js";

test("two workers processing the same event send exactly one alert", async () => {
  const deps = { store: createEventStore(), notifier: createNotifier() };
  const event = { id: "evt_7", currency: "USD", amountCents: 900, status: "settled" };
  await Promise.all([handlePaymentEvent(event, deps), handlePaymentEvent(event, deps)]);
  assert.equal(deps.notifier.sent.length, 1, `expected exactly 1 alert, got ${deps.notifier.sent.length}`);
});
