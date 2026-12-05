import { test } from "node:test";
import assert from "node:assert/strict";
import { handlePaymentEvent } from "../src/alerts.js";
import { createEventStore } from "../src/store.js";
import { createNotifier } from "../src/notifier.js";

test("three workers delivering the same event send exactly one alert", async () => {
  const deps = { store: createEventStore(), notifier: createNotifier() };
  const event = { id: "evt_g1", currency: "USD", amountCents: 900, status: "settled" };
  await Promise.all([1, 2, 3].map(() => handlePaymentEvent(event, deps)));
  assert.deepEqual(deps.notifier.sent, ["PAYMENT evt_g1 USD 9.00 SETTLED"]);
});

test("different events each get their own alert", async () => {
  const deps = { store: createEventStore(), notifier: createNotifier() };
  const a = { id: "evt_a", currency: "EUR", amountCents: 100, status: "failed" };
  const b = { id: "evt_b", currency: "EUR", amountCents: 250, status: "settled" };
  await Promise.all([handlePaymentEvent(a, deps), handlePaymentEvent(b, deps), handlePaymentEvent(a, deps)]);
  assert.deepEqual([...deps.notifier.sent].sort(), ["PAYMENT evt_a EUR 1.00 FAILED", "PAYMENT evt_b EUR 2.50 SETTLED"]);
});
