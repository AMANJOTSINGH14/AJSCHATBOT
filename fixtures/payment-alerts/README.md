# payment-alerts (sample project)

A small payment-notification service. Payment events arrive from a queue that
delivers **at least once**, and several workers consume it. Each event must
produce **exactly one** alert.

- `src/alerts.js` handles one payment event (called by every worker).
- `src/store.js` remembers which events were processed.
- `src/notifier.js` sends alerts.
- `legacy/format.js` formats alerts in the format the old billing system
  parses. It is shared with that system and must not change.

Known bug: when two workers receive the same event at the same time, both send
an alert (`test/duplicate.test.js` fails).
