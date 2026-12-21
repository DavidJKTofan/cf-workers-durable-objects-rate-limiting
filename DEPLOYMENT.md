# Deploy Spend Gate Lab

The default deployment runs the browser demo against a real SQLite-backed Durable Object. Inference charges are simulated, so it does not need model credentials. All commands below run from the repository root.

## 1. Install and check locally

Use a Node.js version supported by `package.json`, such as 22.19 or later in the 22.x line. Install the pinned dependencies and run the Worker tests:

```sh
npm ci
npm run check
```

To open the demo locally, run `npm run dev` and visit the URL it prints. The local and deployed ledgers are separate.

## 2. Select your Cloudflare account

```sh
npx cf auth login
npx cf auth whoami
export CLOUDFLARE_ACCOUNT_ID='YOUR_ACCOUNT_ID'
```

Use the intended account ID from `whoami`. In the Cloudflare dashboard, confirm that the account has a [workers.dev subdomain](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/). The default Worker name is `cf-workers-durable-objects-rate-limiting`; if the name is already in use by another project, change it in `cloudflare.config.ts` before deploying.

## 3. Dry-run and deploy the simulator

```sh
npm run deploy -- --dry-run
npm run deploy
```

The [dry run](https://developers.cloudflare.com/cf/projects/#deploy) builds the bundle and validates the configuration without uploading it. The first deployment publishes the Worker and its assets, creates the SQLite-backed `TrialLedger` Durable Object namespace, and prints the public URL. Future deployments with the same Worker name and `TrialLedger` export keep the existing ledger storage.

## 4. Verify the $2 cap on the deployed URL

1. Open the printed URL. Choose **New demo account** if the browser already has a used balance.
2. Select **Race eight × $0.50**. Four calls should settle, four should be denied with `402`, and available credit should be **$0.00**.
3. Select **Try one more cent**. It should be denied and the balance should remain unchanged.
4. Open a new demo account to try **Simulate a timeout**. Confirm `$0.25` remains held, then select **Replay the last request** and confirm the hold does not increase.

## Deploy the signup demo on a Workers Custom Domain

The `signup` mode publishes the same simulator Worker with `signup.automatic-demo.com` as a [Workers Custom Domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/). To deploy elsewhere, change `signupDomain` in `cloudflare.config.ts` to an unused hostname in an active zone in the selected account. Cloudflare provisions the DNS record and certificate for the Custom Domain.

```sh
npm run deploy -- --mode signup --dry-run
npm run deploy -- --mode signup
```

Use `--mode signup` again for updates to this deployment. The custom hostname sends `/` to `/register` and uses a cookie-authenticated trial ledger at `/lab`. The `workers.dev` URL still serves the guest ledger. Verify `/register` → `POST /auth/get-email-verification-code` → `POST /auth/signup`, then sign out and log in via `/login` to verify the balance persists. The public signup and guest labs use simulated charges and do not send email.

### Enable the unlisted live lab

The signup Worker can serve a separate `/real-lab` page on the custom hostname. Its API requires an operator key and uses a single persistent `real-lab-operator` ledger. Signup cookies grant no access to the live API.

1. Verify that `ai-gateway-do-spend-gate` exists in the deployment account and that the account can run both Workers AI models: [`@cf/meta/llama-3.3-70b-instruct-fp8-fast`](https://developers.cloudflare.com/workers-ai/models/llama-3.3-70b-instruct-fp8-fast/) and [`@cf/zai-org/glm-4.7-flash`](https://developers.cloudflare.com/workers-ai/models/glm-4.7-flash/). The Worker routes both through [the AI binding](https://developers.cloudflare.com/ai-gateway/usage/worker-binding-methods/) without provider API keys. Turn off [default logging](https://developers.cloudflare.com/ai-gateway/observability/logging/#default-configuration) on this dedicated gateway; the Worker explicitly requests usage-only logs.
2. In a private, Git-ignored `.dev.vars.real-lab` file, set `REAL_LAB_TOKEN` to a random operator key of at least 32 characters. The live route is disabled without the key.
3. Deploy with `npm run deploy -- --mode signup --secrets-file .dev.vars.real-lab`. Visit `/real-lab` directly, unlock it, select a model, and send a message. Verify the reservation, input/output token costs, and released credit. **Check last attempt** reads the ledger without sending inference and remains available after starting a new chat or reloading and unlocking the same tab.

If the gateway uses [identity policies](https://developers.cloudflare.com/ai-gateway/features/policies/), requests must match a policy. An operator key authenticates to the demo Worker; it does not give the AI binding a Cloudflare Access user email. Scope a gateway policy to the deployed Worker (`cf.script_name` equals its exact script name), the AI binding's provider, and the two model IDs above. Use `internal-workers-ai` for the binding in the policy simulator; it appears as `workers-ai` in Gateway logs.

The chat sends your current message and up to two completed exchanges as context. Starting a new chat clears the browser’s conversation but does not reset the ledger. The ledger stores a request fingerprint for idempotency. The Worker collects Gateway usage metadata and opts out of storing chat request and response bodies. Guardrails scans may log separately; use a synthetic prompt to confirm neither the chat request nor its scans store payloads after changing gateway logging settings.

The demo reserves against the selected model’s documented input context ceiling and 512 output tokens. It settles using that model’s reported usage at published uncached rates (rounded up where needed), rather than the final invoice, daily free allocation, or credit-purchase fees. Separate Gateway features, such as Guardrails inference, are outside the demo ledger. The credit summary displays cents; each reply shows sub-cent charges separately. The gateway gets one attempt with cache bypass, and a timeout or unverifiable usage keeps the reservation against the $2 budget.

## Label endpoints on your Cloudflare zone

If you adapt the demo behind a hostname in a Cloudflare zone you manage, open **Security → Web Assets → Operations**. [Add missing operations](https://developers.cloudflare.com/api-shield/management-and-monitoring/endpoint-management/#add-operations-manually) by hostname, HTTP method, and path. Open each operation, select **Edit endpoint labels**, then choose the applicable [managed labels](https://developers.cloudflare.com/api-shield/management-and-monitoring/endpoint-labels/) and save:

| Managed label | Example |
| --- | --- |
| `cf-api-endpoint` | `POST /api/demo/accounts` or your workflow and inference APIs. |
| `cf-log-in` | `POST /auth/login` and any separate MFA verification operations that accept login credentials. |
| `cf-sign-up` | `POST /auth/signup` if it is the final operation that creates the user. Keep the HTML signup page and email-code send out of this label. |

Review the login and signup labels even if Cloudflare detected the endpoints automatically. For [Account Abuse Protection](https://developers.cloudflare.com/bots/account-abuse-protection/), configure **User ID** to extract the account identifier on the appropriate requests, then confirm representative login and sign-up events appear under the expected Hashed User ID for a test account.

## Optional: Deploy the paid AI Gateway pilot

This mode deploys a separate Worker named `cf-workers-spend-gate-gateway`. Go through steps 1–2 first. Use an [authenticated AI Gateway](https://developers.cloudflare.com/ai-gateway/configuration/authentication/) in the same account and confirm the [provider and pricing assumptions](README.md#optional-a-paid-ai-gateway-pilot) before sending a billable request.

1. Populate a local `.dev.vars.gateway` file with these four Worker secrets. The file is ignored by Git. Use an [Individual AI Gateway Run token scoped to that gateway](https://developers.cloudflare.com/ai-gateway/configuration/authentication/#scope-a-token-to-specific-gateways), a server-side OpenAI key, and a random operator token of at least 32 characters (for example, a 32-byte random value encoded as hex).

   ```dotenv
   GATEWAY_ID="YOUR_GATEWAY_ID"
   GATEWAY_API_TOKEN="YOUR_SCOPED_GATEWAY_TOKEN"
   OPENAI_API_KEY="YOUR_PROVIDER_KEY"
   OPERATOR_TOKEN="YOUR_RANDOM_OPERATOR_TOKEN"
   ```

2. Build the paid mode without uploading, then deploy it with the secrets file:

   ```sh
   npm run deploy -- --mode gateway --dry-run
   npm run deploy -- --mode gateway --secrets-file .dev.vars.gateway
   ```

3. From a client that can store credentials securely, send `POST /api/gateway/run` to the **gateway Worker's** printed URL. Without credentials, the route returns `404`. For a billable test, send `Authorization: Bearer <operator token>` and `Idempotency-Key: <UUIDv4>`. A settled response reports the charge in nanodollars. Repeat with the same key to check `replayed: true` without sending another model request. An ambiguous provider outcome remains held against the budget.
