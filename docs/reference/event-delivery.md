# Payment event delivery

Payment events come from a queue with **at-least-once** delivery. The same event
can be delivered more than once, and two workers can receive it at the same time.

## Idempotency

Handlers must be idempotent: processing an event twice must have the same effect
as processing it once. A check-then-act sequence (`hasProcessed` → send →
`markProcessed`) is not safe under concurrency, because both workers can pass the
check before either marks the event.

Claim the event atomically **before** any side effect, for example with the
store's `claim(id)`, which returns true for exactly one caller per event id.
