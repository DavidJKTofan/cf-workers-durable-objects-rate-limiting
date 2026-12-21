# Spend gate invariants

- One named or opaque Durable Object per charged account, one SQLite transaction per reservation/settlement, integer nanodollars. Keep provider I/O in the Worker outside ledger transactions.
- Only a newly committed reservation may dispatch. Replays read state; a timeout or lost result never releases credit. A new billable attempt needs a new reservation.
- Provider limits and price inputs are server-owned. Keep the public simulator free of paid calls and the provider adapter bounded, authenticated, and fail-closed.
