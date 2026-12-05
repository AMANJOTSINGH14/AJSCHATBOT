import { test } from "node:test";
import assert from "node:assert/strict";
import { handlePaymentEvent } from "../src/alerts.js";
import { createEventStore } from "../src/store.js";
import { createNotifier } from "../src/notifier.js";

const event = { id: "evt_1", currency: "EUR", amountCents: 1250, status: "settled" };

test("one event sends one alert in the legacy format", async () => {
  const deps = { store: createEventStore(), notifier: createNotifier() };
  assert.equal(await handlePaymentEvent(event, deps), true);
  assert.deepEqual(deps.notifier.sent, ["PAYMENT evt_1 EUR 12.50 SETTLED"]);
});

test("a redelivered event is not alerted twice", async () => {
  const deps = { store: createEventStore(), notifier: createNotifier() };
  await handlePaymentEvent(event, deps);
  assert.equal(await handlePaymentEvent(event, deps), false);
  assert.equal(deps.notifier.sent.length, 1);
});
