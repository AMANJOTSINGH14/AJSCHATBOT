# Alert format (legacy, frozen)

Alerts are parsed by the legacy billing system, so the format must not change:

    PAYMENT <event id> <currency> <amount with 2 decimals> <STATUS in capitals>

Example: `PAYMENT evt_1 EUR 12.50 SETTLED`. The formatter lives in `legacy/format.js`,
which is shared with that system and must not be edited.
