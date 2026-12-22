# Spend Gate Lab

An independent third-party educational MVP showing a **hard $2.00 trial budget** on Cloudflare Workers and SQLite-backed Durable Objects. The demo is provided **AS IS, without warranty**. See the [MVP disclaimer](NOTICE.md) and the separate [Cloudflare component notice](CLOUDFLARE-NOTICE.md).

## Technology stack

| Layer | What we used |
| --- | --- |
| Browser UI | Plain HTML, CSS, and JavaScript modules. There is no web framework. [Vite](https://vite.dev/) and the Cloudflare Vite plugin build and serve the UI during local development. |
| Hosting and API | [Cloudflare Workers](https://developers.cloudflare.com/workers/) run the TypeScript API using the native `Request` and `Response` APIs. Workers Static Assets serve the browser build on `workers.dev` and the signup custom domain. |
| Budget and storage | [SQLite-backed Durable Objects](https://developers.cloudflare.com/durable-objects/) keep one `TrialLedger` per trial account. SQLite transactions enforce the $2 cap, store request attempts for safe replay, and persist signup sessions. |
| Demo authentication | On-screen verification codes, HTTP-only session cookies, and a Workers Rate Limiting binding for verification code, signup, and login requests. |
| Inference | The public labs simulate model calls. The [operator-only live lab](#live-lab-ai-gateway-logs-and-costs) runs Llama 3.3 70B and GLM-4.7-Flash through the Workers AI binding and AI Gateway. The [optional paid pilot](#optional-a-paid-ai-gateway-pilot) routes OpenAI calls through AI Gateway. |
| Observability | [Workers Observability](#workers-observability-find-a-trials-request-decisions) shows spend decisions and sampled traces. [Durable Objects Data Studio](#durable-objects-data-studio-inspect-the-actual-ledger) lets operators inspect the SQLite ledger. |
| Development and testing | Node.js and npm run the local toolchain. The Cloudflare CLI (`cf`) handles development, binding types, builds, and deployments. Vitest and Cloudflare’s Vitest plugin test the Worker and its SQLite Durable Object in `workerd`. |

## See the cap in action

[Open the live signup demo](https://signup.automatic-demo.com/). Get an on-screen verification code for a generated `example.test` address, enter it, then open the $2 ledger. Save the address and login key if you want to sign out and return to the same balance. The verification code is single-use and the demo does not send email. Production bot controls such as Turnstile are separate from this simulated signup.

You can also use the [guest ledger](https://cf-workers-durable-objects-rate-limiting.cf-testing.workers.dev/) or run locally with Node.js 22.19+ (see `engines` in `package.json`):

```sh
npm ci
npm run dev
```

Open `/register` on the URL printed by `cf dev` for the signup flow, or `/` for the guest ledger. The browser calls the actual Worker and account Durable Object; the simulator never calls a paid model.

**Follow a request** on the ledger page shows which components each run reaches and where it stops on a denial or replay.

- **Race eight × $0.50** on a fresh account. Exactly four calls settle and four receive `402`; one more cent is also denied.
- **Reserve $0.45, settle $0.20** on a fresh account. The simulated provider uses less than the request's token limit, so the ledger releases the unused $0.25.
- **Simulate a timeout** to keep $0.25 held against the cap. **Replay the last request** to see the same attempt without another dispatch.
- A new signup or **New demo account** in the guest ledger opens a separate trial. Logging in again keeps the existing balance.

### What Reserved means

**Reserved** is trial credit set aside to cover the maximum possible charge for requests that haven't settled. Another request can't spend that credit. **Of which held** is the portion of Reserved for which the charge is still unknown, for example after a timeout. **Available = $2.00 − Settled − Reserved.**

For **Reserve $0.45, settle $0.20**, the simulator prices 10,000 input tokens at an illustrative $5 per million and allows up to 20,000 output tokens at $20 per million. The Durable Object reserves $0.05 for input plus up to $0.40 for output before the call runs. The simulated reply reports only 7,500 output tokens ($0.15), so the ledger replaces the $0.45 reservation with a $0.20 settled charge and makes the other $0.25 available again.

| On a fresh trial | Reserved | Settled | Available |
| --- | ---: | ---: | ---: |
| Before the request | $0.00 | $0.00 | $2.00 |
| While it runs | $0.45 | $0.00 | $1.55 |
| After settlement | $0.00 | $0.20 | $1.80 |

**Gate decisions** shows the reservation, charge, and release even if the in-flight balance passed too quickly to see. With a real provider, the maximum must come from enforced request limits and applicable prices; settle using verified usage and keep the reservation if the final charge is unknown.

### The `__Host-spend-gate` session cookie

The Worker sets `__Host-spend-gate` after successful signup or login. Its value has the form `<trial-id>.<random-session-token>`. The trial ID selects the account's `TrialLedger` Durable Object; the Worker hashes the token and the object checks that hash against an unexpired session before allowing access to the signed-in ledger. The balance and attempts stay in SQLite.

- **`__Host-`** tells the browser to require `Secure`, `Path=/`, and no `Domain` attribute. This scopes the cookie to the exact HTTPS hostname that set it, such as `signup.automatic-demo.com`.
- **`HttpOnly`** keeps browser scripts from reading the cookie. **`SameSite=Lax`** limits when browsers send it across sites. The Worker also checks the request origin on signed-in writes.
- **`Max-Age=86400`** gives the session 24 hours from issuance. Signing out expires the browser cookie and revokes that session in SQLite. Signing in again opens a new session on the same ledger.

Treat the cookie value as a credential. For support or Dashboard searches, share the `signup:<trial-id>` reference from the ledger's Dashboard panel.

## How the gate works

This sequence shows the public demo after the Worker validates the caller and request key. The simulator runs in the Worker; it is shown separately to make the inference step visible.

```mermaid
sequenceDiagram
    participant Caller as Browser
    participant Worker as Cloudflare Worker
    participant Ledger as TrialLedger (Durable Object + SQLite)
    participant Simulator as Inference simulator (in the Worker)
    Caller->>Worker: Request + idempotency key
    Worker->>Ledger: Check request key and reserve maximum
    alt Same key and operation already recorded
        Ledger-->>Worker: Existing attempt state
        Note over Worker,Ledger: Replay without another dispatch
    else New attempt cannot be admitted or key conflicts
        Ledger-->>Worker: Reject without a reservation
    else New attempt admitted
        Ledger-->>Worker: Reservation committed in SQLite
        Worker->>Simulator: Dispatch once
        Simulator-->>Worker: Charge from usage or unknown outcome
        alt Charge verified within reservation
            Worker->>Ledger: Settle charge and release unused credit
            Ledger-->>Worker: Settlement committed
        else Charge unknown or cannot be validated
            Worker->>Ledger: Mark held and keep reservation
            Ledger-->>Worker: Hold recorded
        end
    end
    Worker-->>Caller: Attempt outcome
```

`settled + outstanding reservations ≤ 2,000,000,000 nanodollars` is a SQLite constraint as well as the gate's admission check. Admission inserts the idempotency record and increments reserved credit in one synchronous transaction. Settlement atomically replaces the reservation with actual cost. A replay returns the existing attempt's outcome; using its UUID for a different scenario returns `409`. A crashed request can still have a `reserved` row: after 60 seconds the ledger reports it as held and its reservation still counts against the cap. The MVP never auto-refunds a hold; a production ledger should resolve it from authoritative provider records.

The [paid pilot](#optional-a-paid-ai-gateway-pilot) uses the same reserve-before-dispatch sequence with one operator ledger and sends the admitted request to the provider through AI Gateway.

The public simulator allocates opaque account capabilities. It caps each simulated account independently; creating a new demo account does not reset an existing ledger. A real integration should derive the account from a trusted workflow owner, restrict who gets funded trials, and make this Worker the only path to trial-funded inference.

## Inspect a trial in the Cloudflare Dashboard

In the [signup demo](https://signup.automatic-demo.com/), open your ledger and expand **Inspect this trial in Cloudflare Dashboard**. The panel gives you both deep links, a copyable Events query, and the instance name (`signup:<trial-id>`). The same name is the `account_ref` in Workers Logs. The links use your existing Cloudflare Dashboard permissions.

### Workers Observability: find a trial’s request decisions

1. Open [Workers Observability](https://dash.cloudflare.com/?to=/:account/workers-and-pages/observability) in the Cloudflare account running `cf-workers-durable-objects-rate-limiting`. Select **Overview → Events** and a time range that includes the demo run.
2. Paste the query from the panel into the search bar, or use this [query-language](https://developers.cloudflare.com/changelog/post/2026-02-24-observability-query-language/) example with your own instance name:

   ```text
   event = "trial_spend_decision" AND account_ref = "signup:<trial-id>"
   ```

   Append `AND http_status = 402` to see denials only. To find the request with the short ID shown in **Gate decisions**, append `AND startsWith(attempt_id, "1234abcd")` using the displayed prefix.
3. New decision events show **Level** `info` and a **Message** such as `Trial spend: exact → settled (HTTP 200)`. Use **Fields** to add columns like `operation`, `outcome`, `http_status`, or `attempt_id`, or expand a row to see all fields. Older decision events can have blank **Level** and **Message** cells while their structured fields remain available. This is what the Events results look like for a fresh **Race eight × $0.50** run:

   | Events | Operation | Outcome | HTTP status | Charge per event |
   | ---: | --- | --- | ---: | --- |
   | 4 | `exact` | `settled` | `200` | `500000000` nanodollars |
   | 4 | `exact` | `insufficient_credits` | `402` | No charge |

   Replaying a recorded attempt shows the same `attempt_id` with `replayed = true`.

These are decision events from signed-in trial requests. If you just opened an account, run a scenario and allow up to a minute for [log ingestion](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#view-logs-from-the-dashboard). The events aren't backfilled for requests made before this logging was deployed.

### Durable Objects Data Studio: inspect the actual ledger

1. Open [Durable Object Instances](https://dash.cloudflare.com/?to=/:account/workers/durable-objects). Select the **TrialLedger** namespace for `cf-workers-durable-objects-rate-limiting`, then **Data Studio**.
2. Look up the instance by **name** and paste the full `signup:<trial-id>` from the demo. [Data Studio](https://developers.cloudflare.com/durable-objects/observability/data-studio/) requires at least **Editor** access to the Worker and shows its live SQLite data.
3. In **Query**, run these read-only statements separately:

   ```sql
   SELECT settled, reserved, 2000000000 - settled - reserved AS available
   FROM totals;
   ```

   ```sql
   SELECT id AS attempt_id, operation, state,
          maximum AS maximum_nanodollars, charge AS charge_nanodollars,
          datetime(started_at / 1000, 'unixepoch') AS started_utc
   FROM attempts
   ORDER BY started_at DESC
   LIMIT 20;
   ```

Amounts are in nanodollars (`1 USD = 1000000000`). The fresh-account race leaves four `settled` rows in `attempts` and `settled = 2000000000`, `reserved = 0`, `available = 0` in `totals`. Denials appear in Events because they never create a reservation. A replay likewise adds no row. If a request was interrupted before recording a hold, its row can still say `reserved`; the amount remains encumbered and the demo displays it as held after 60 seconds.

## Inspect a trial with the Cloudflare CLI

From the repository root after `npm ci`, use the project-local `npx cf`. Sign in with `npx cf auth login` if needed, then select the account that owns the deployed Worker. The historical examples also use `jq`.

```sh
npx cf auth whoami
export CLOUDFLARE_ACCOUNT_ID='<your Cloudflare account ID>'
WORKER='cf-workers-durable-objects-rate-limiting'
```

### Stream live Worker events

Start the [live tail](https://developers.cloudflare.com/cf/wrangler/reference/#commands), then run a scenario in the signed-in demo. The tail prints newline-delimited JSON as events arrive; press `Ctrl+C` to stop. The decision fields are under `source`, and the Dashboard's Level and Message are under `$metadata`.

```sh
npx cf observability tail --worker "$WORKER"
```

### Query retained Events for one trial

Copy the instance name from the demo's Dashboard panel into `TRIAL_REF`. This [Observability query](https://developers.cloudflare.com/api/resources/workers/subresources/observability/subresources/telemetry/methods/query/) searches the last hour in Unix milliseconds. `--preview` runs it without saving the results. Adjust the time range if you ran the scenario earlier.

```sh
TRIAL_REF='signup:<trial-id>'
TO_MS=$(node -p 'Date.now()')
FROM_MS=$((TO_MS - 60 * 60 * 1000))

npx cf o11y telemetry query --preview --query-id trial-spend --view events \
  --timeframe-from "$FROM_MS" --timeframe-to "$TO_MS" --limit 50 \
  --parameters-filters "$(jq -nc --arg worker "$WORKER" --arg trial "$TRIAL_REF" '[
    {"key":"$workers.scriptName","type":"string","operation":"eq","value":$worker},
    {"key":"event","type":"string","operation":"eq","value":"trial_spend_decision"},
    {"key":"account_ref","type":"string","operation":"eq","value":$trial}
  ]')" |
  jq '.events.events[] | {timestamp, trace_id: ."$metadata".traceId, decision: .source}'
```

### Inspect Durable Object activity

For deployments that emit [Durable Object request logs](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/#view-logs), use an `eq` filter on `$workers.durableObjectId` via `--filters` on the live tail or in place of `event` and `account_ref` in the retained Events query. This field takes the Cloudflare-generated object ID; the `signup:<trial-id>` instance name is the Worker event's `account_ref`.

This demo disables invocation logs and `TrialLedger` does not emit its own console logs. To see calls from the Worker to the ledger, query for sampled `durable_object_subrequest` spans using the same time range:

```sh
npx cf o11y telemetry query --preview --query-id ledger-rpcs --view events \
  --timeframe-from "$FROM_MS" --timeframe-to "$TO_MS" --limit 50 \
  --parameters-filters "$(jq -nc --arg worker "$WORKER" '[
    {"key":"$metadata.service","type":"string","operation":"eq","value":$worker},
    {"key":"name","type":"string","operation":"eq","value":"durable_object_subrequest"}
  ]')" |
  jq '.events.events[] | {timestamp, trace_id: ."$metadata".traceId, duration_ms: .source.durationMS}'
```

Match `trace_id` between the two queries to correlate a sampled call with a trial decision. Traces are sampled at 5%, so a short run can return no spans. Use [Data Studio](#durable-objects-data-studio-inspect-the-actual-ledger) for the stored attempts and balance.

## Production readiness: hundreds of thousands of users

**The per-account Durable Object design can scale horizontally. This MVP has not been validated for enterprise production.** Each funded trial account gets one authoritative SQLite ledger. Users, workflows, and regions drawing from the same $2 balance must reach that same ledger. Different accounts can run in parallel: Cloudflare documents [no fixed limit on the number of objects](https://developers.cloudflare.com/durable-objects/platform/limits/), but each object is single-threaded, serves requests from one location at a time, and has a **soft limit of 1,000 requests per second**. That figure is not measured throughput for this ledger. The paid pilot currently routes every call to one operator ledger and is not a multi-tenant deployment.

### What determines capacity

- **Peak traffic and concentration matter more than account count.** If 30,000 of 300,000 trial accounts each make one inference request per minute during a busy period, that averages **500 inference requests/s**. If all are admitted, that means **1,000 Durable Object RPCs/s across the fleet** for reservation and settlement or hold alone, before reads, replays, or reconciliation. Size for bursts, a few unusually busy accounts, and upstream model quotas as well as the average.
- **Keep the ledger small and the admission path short.** The Worker already calls the provider outside the ledger transaction, and SQLite keeps balances and attempt records through [hibernation and eviction](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/). Keep reporting and provider I/O off the ledger. Shed excess traffic before it queues on a hot account; [return backpressure on overload and retry only transient, idempotent ledger calls with bounded backoff](https://developers.cloudflare.com/durable-objects/best-practices/error-handling/). Measure cross-region latency and contention across objects that [may share an isolate](https://developers.cloudflare.com/durable-objects/best-practices/architecture-guidance/#shared-isolates). A separate $2 counter in each region, workflow, or worker would break the shared cap.

[Cloudflare's Durable Object rules](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/#anti-patterns-to-avoid) explain why a global object bottlenecks unrelated traffic. [Monzim's write-up](https://monzim.com/blog/distributed-rate-limiting-cloudflare-durable-objects) shows that bottleneck and the move to per-key coordination; [Classmethod's experiments](https://dev.classmethod.jp/en/articles/cloudflare-rate-limit-experiments/#pattern-2.-durable-object-(in-memory)) show why a counter held only in memory can reset. [Architecting on Cloudflare](https://architectingoncloudflare.com/chapter-07/) and [Let's Build Solutions](https://letsbuildsolutions.com/blog/web-engineering/cloudflare-durable-objects-in-practice-building-stateful-edge-applications/) cover the placement, lifecycle, and cost trade-offs. These rate-limiting examples inform the design; they do not benchmark a billing ledger.

### What's missing before launch

1. **Tenant identity and trial funding.** Replace demo capabilities and the shared operator token with authenticated users and services, server-side authorization, and a stable ledger key for each eligible trial. Prevent duplicate grants across signups, workflows, regions, and account changes. Use Cloudflare Application Security controls such as [WAF](https://developers.cloudflare.com/waf/) and [rate limiting rules](https://developers.cloudflare.com/waf/rate-limiting-rules/) to stop abusive requests before they reach the ledger. Restrict provider credentials to the gated inference path. Plan aggregate exposure separately: funding 300,000 trials at $2 permits up to **$600,000** in model spend.
2. **Production pricing and retry controls.** Validate real inference requests and version the model, pricing tier, allowed features, and maximum cost used for each reservation. Bind idempotency keys to the normalized request so a changed payload cannot reuse an earlier reservation. Disable hidden billable retries and fallbacks. Each new billable attempt needs its own reservation; an HTTP retry with the same key reads the previous outcome. Stop sending traffic to a provider configuration if its maximum charge can no longer be bounded.
3. **Recover and reconcile ambiguous charges.** The MVP keeps holds indefinitely and has no reconciliation job. Record the attempt ID and pricing version before dispatch, capture provider request IDs when available, and run durable, retryable reconciliation against authoritative billing or usage records. Settle verified charges idempotently. Clear a hold at zero only with evidence that the attempt incurred no charge and cannot bill later; a timeout or missing record is insufficient. Give operators an auditable way to investigate and resolve aged holds.
4. **Retention, migrations, and recovery.** The demo does not automatically expire attempts or delete ledgers. [SQLite write metadata counts toward billable storage](https://developers.cloudflare.com/durable-objects/reference/faq/#does-metadata-stored-in-durable-objects-count-towards-my-storage) and stays until you call [`ctx.storage.deleteAll()`](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#deleteall). Cloudflare customers must implement their own deletion workflow, for example after 180 days of account-owner inactivity or when a user deletes their account. Close the ledger to new requests and reconcile outstanding charges before clearing the account's Durable Object storage. Define retention and deletion rules for related logs and provider data as well. For active accounts, bound storage while preserving unresolved holds and replay protection; export tenant-scoped audit records off the admission path. Test versioned schema changes and [point-in-time recovery](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api); keep admissions closed during a restore until post-restore-point charges, outstanding reservations, and replay records are recovered.
5. **Production telemetry and release criteria.** Define availability, admission latency, and recovery targets. Alert on overload, aging holds, billing discrepancies, provider errors, and spend. Model [platform costs](https://developers.cloudflare.com/durable-objects/platform/pricing/) for RPCs, active duration, SQLite operations, and retained data. Run staged, multi-region load and fault tests at the expected account count and peak traffic, with skewed traffic, cold starts, lost provider responses, duplicate deliveries, and deploys. Measure p95/p99 latency and overload with headroom. Require zero dispatches without a committed reservation, zero duplicate dispatches on replay, and no account exceeding $2 in reconciled charges plus outstanding maximums before expanding a paid rollout.

### Additional launch criteria for streaming

The live lab and paid pilot request non-streaming inference. If you enable `stream: true`, see [upstream inference streaming](#upstream-inference-streaming-stream-true) for the model, transport, and Guardrails behavior, and validate these points before rollout:

- **Settlement and recovery.** Reserve the maximum before dispatch and verify that the chosen provider and Gateway path supplies authoritative final usage. Test client disconnects, upstream timeouts, and streams that end without usage. Keep the full reservation when the charge is unknown, and reconcile it against provider records.
- **Capacity and concurrency.** The normal path can still use two ledger RPCs per billable attempt: reserve, then settle or hold. At the same request rate, longer streams mean more open connections and more credit reserved at once. The demo stops counting a reservation toward its eight-in-flight limit after 60 seconds, while the amount still counts against the spend cap. Size and test a concurrency limit that covers the full upstream attempt.
- **Response enforcement.** If policy requires blocking content before it reaches the client, verify response enforcement on the exact transport with Guardrails enabled. The documented REST streaming path does not enforce response blocks; Gateway HTTP endpoints buffer the response for evaluation and return a non-streamed payload.

## Verify and deploy

Run `npm run check` locally. See [DEPLOYMENT.md](DEPLOYMENT.md) for account setup, the deployment dry run, and a live test of the cap.

The tests exercise the real Worker and SQLite Durable Object in workerd: concurrent admission, exact-boundary denial, isolation, replays, partial settlement, uncertain charges, and the paid endpoint's disabled default. See [Workers best practices](https://developers.cloudflare.com/workers/best-practices/) and the Durable Objects guides on [architecture](https://developers.cloudflare.com/durable-objects/best-practices/architecture-guidance/) and [examples](https://developers.cloudflare.com/durable-objects/best-practices/architecture-examples/).

## Label endpoints in a customer integration

In your Cloudflare zone, [label saved endpoints](https://developers.cloudflare.com/api-shield/management-and-monitoring/endpoint-labels/) as `cf-api-endpoint` for programmatic APIs, `cf-log-in` for operations that accept login credentials, and `cf-sign-up` for the final operation that creates a real user account. [Account Abuse Protection](https://developers.cloudflare.com/bots/account-abuse-protection/#label-login-and-sign-up-endpoints) can detect common routes automatically; verify the labels and add any missing ones for custom flows. The demo's `POST /api/demo/accounts` creates a simulated ledger and is only an API endpoint. See [the labeling steps and examples](DEPLOYMENT.md#label-endpoints-on-your-cloudflare-zone).

## Live lab: AI Gateway logs and costs

The [operator-only live lab](DEPLOYMENT.md#enable-the-unlisted-live-lab) already collects [AI Gateway logs](https://developers.cloudflare.com/ai-gateway/observability/logging/) for each model call. The Worker sets `collectLog: true` and `cf-aig-collect-log-payload: false` to retain metadata such as the model, status, input and output token counts, and calculated cost without storing chat messages or replies. The gateway's default **Logs** setting is off because Guardrails can log its scans separately. Turning the default on would still honor the chat call's payload override, but could store the text inspected by Guardrails.

Logging does not add model tokens or change inference prices. Extra logs can use storage quotas or incur separate [logging or export charges](https://developers.cloudflare.com/ai-gateway/reference/pricing/#logs), depending on the account. The $2 ledger settles from the selected model's reported input and output tokens at its configured uncached rates. Input includes the current prompt and up to two prior exchanges. Guardrails inference and logging charges are outside that ledger.

### Upstream inference streaming (`stream: true`)

**The live lab returns JSON.** Its [adapter](src/real-lab.ts) sets `stream: false` for both Workers AI models it calls through AI Gateway. Neither `"stream": true` in the client's JSON body nor `Accept: text/event-stream` changes the upstream call. The separate [OpenAI pilot](#optional-a-paid-ai-gateway-pilot) also sets `stream: false`.

[Workers AI's Llama 3.3 70B FP8 Fast example](https://developers.cloudflare.com/workers-ai/models/llama-3.3-70b-instruct-fp8-fast/) shows `env.AI.run()` with `stream: true` returning a `ReadableStream` that a Worker can serve as `text/event-stream` (server-sent events, or SSE). The [model's streaming schema](https://developers.cloudflare.com/workers-ai/models/llama-3.3-70b-instruct-fp8-fast/streaming-output.json) specifies the content type and does not guarantee a final token-usage event.

- **Admission:** The ledger commits a maximum-charge reservation before dispatch. Reserved credit is unavailable to other requests; a new attempt with insufficient credit gets `402`.
- **Settlement:** The adapter validates model-reported token counts and the ledger releases unused credit before the Worker returns a successful JSON response. If the binding unexpectedly returns a `ReadableStream`, the Worker returns `502` with `status: "held"` without reading the stream. The full reservation still counts against the cap.
- **Replay:** Resending the same request with the same idempotency key returns the attempt's current status and any settled charge, without sending another inference request or returning model output.

A streaming adapter could reuse the ledger if each billable attempt has an enforceable cost ceiling. It would reserve that amount before dispatch, keep it reserved while relaying events, and settle only after verifying final usage against the reserved bounds. Text chunks, `[DONE]`, and client disconnects do not establish the charge. If verified usage is unavailable, the reservation stays held until it can be reconciled against authoritative provider records. The lab has no automated reconciliation.

[AI Gateway's non-realtime WebSockets API](https://developers.cloudflare.com/ai-gateway/usage/websockets-api/non-realtime-api/) can relay upstream chunks as WebSocket messages over a persistent connection. The lab has no WebSocket endpoint. A streaming integration would still reserve credit per billable inference attempt, even when requests share a connection.

When [AI Gateway Guardrails](https://developers.cloudflare.com/ai-gateway/features/guardrails/usage-considerations/#streaming-behavior) is enabled for supported traffic, the configured prompt policy still applies to `stream: true` requests. For eligible streamed responses, the [REST API through AI Gateway](https://developers.cloudflare.com/ai-gateway/usage/rest-api/) (`api.cloudflare.com`) evaluates the response and logs the result without enforcing response blocks; the client still receives the stream. On HTTP Gateway endpoints (`gateway.ai.cloudflare.com/v1/*`), Guardrails buffers the full response for evaluation and returns a single non-streamed payload. Both prompt and response policies can be enforced on supported non-streaming text requests. These are documented HTTP behaviors; the lab uses the Workers AI binding.

Run `npm test -- test/streaming.test.ts` to exercise the real Worker and SQLite ledger in `workerd` with a mocked Workers AI binding. The tests check the committed reservation, the outgoing `stream: false` flag, and that an unexpected stream—open, cut short, or complete—leaves credit held even after Durable Object eviction. Replays make no inference call, and a new request gets `402` when the hold leaves insufficient credit. The test usage event is synthetic. Live chunk delivery, Guardrails, and provider billing are outside these tests.

### Custom costs

Use the per-request [`cf-aig-custom-cost` header](https://developers.cloudflare.com/ai-gateway/configuration/custom-costs/index.md) to show negotiated rates in AI Gateway. For example, these values represent $1 per million input tokens and $2 per million output tokens:

```http
cf-aig-custom-cost: {"per_token_in":0.000001,"per_token_out":0.000002}
```

The values are dollars **per token**. You can also set `per_cache_read_token` and `per_cache_write_token` for provider-reported cache usage. Custom rates require usage in the provider response; an AI Gateway cache hit is still reported at zero cost. The header changes the cost calculated by AI Gateway. It does not change token counts, provider billing, or the rates used to reserve and settle the lab's $2 budget.

## Optional: a paid AI Gateway pilot

The `gateway` mode builds a **separate Worker** with a single operator-funded pilot ledger. It accepts only `POST /api/gateway/run` for paid inference and sends a fixed prompt. The browser demo does not call it. See [the optional deployment steps](DEPLOYMENT.md#optional-deploy-the-paid-ai-gateway-pilot) for credentials and configuration.

Send the operator Bearer credential and a UUIDv4 `Idempotency-Key` header. Use the same key if retrying an HTTP request whose outcome is unknown. The pilot returns charge and attempt status; it does not return or store the prompt or model output. The Worker gets the OpenAI URL from the [AI Gateway binding](https://developers.cloudflare.com/ai-gateway/usage/worker-binding-methods/#geturl), then uses the [provider-native route](https://developers.cloudflare.com/ai-gateway/usage/providers/openai/) to set request-level [retry controls](https://developers.cloudflare.com/ai-gateway/configuration/request-handling/) and disable payload collection.

The adapter uses the [pinned GPT-5.4 mini model](https://developers.openai.com/api/docs/models/gpt-5.4-mini), one standard-tier attempt, text only, and a hard output limit including reasoning. Its maximum is **$0.205152** (272,000 input tokens at $0.75 per million plus 256 output tokens at $4.50 per million). The ledger uses reported token usage, conservatively pricing all input at the uncached rate. Confirm the model, rates, and one-attempt configuration before enabling the pilot. An unexpected model, pricing tier, or usage outside the bounds freezes that account's admission and keeps the hold. The hard guarantee covers the bounded model usage sent through this gate; it does not cover unmodeled charges, provider price changes, taxes, or direct calls made using the same credentials.
