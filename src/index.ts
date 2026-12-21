import { env, exports } from "cloudflare:workers";
import { authenticatedTrial, demoAuth, trialEmail, trialLedgerName } from "./demo-auth.ts";
import { authorizeGateway } from "./gateway.ts";
import { isSameOrigin, json, matchesOperatorToken, sha256Hex } from "./http.ts";
import { simulator } from "./inference.ts";
import type { InferenceResult } from "./inference.ts";
import type { LedgerSnapshot, TrialLedger } from "./ledger.ts";
import { readChatMessages, realLabChat, realLabEnabled, realLabModels, realLabProvider } from "./real-lab.ts";

export { TrialLedger } from "./ledger.ts";

type LedgerStub = DurableObjectStub<TrialLedger>;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const signupPages = new Set(["/register", "/login", "/lab"]);
const pagePolicy = "default-src 'self'; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
const statusCodes = {
	account_not_found: 404,
	idempotency_conflict: 409,
	ledger_frozen: 503,
	insufficient_credits: 402,
	too_many_in_flight: 429,
} as const;

function demoAccount(request: Request): LedgerStub | null {
	// The opaque DO ID is a bearer capability for this no-money demo account only.
	const match = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get("Authorization") ?? "");
	if (!match) return null;
	try {
		return exports.TrialLedger.get(exports.TrialLedger.idFromString(match[1]));
	} catch {
		return null;
	}
}

async function dispatch(
	ledger: LedgerStub,
	id: string,
	invoke: () => Promise<InferenceResult>,
) {
	let result: InferenceResult;
	try {
		result = await invoke();
	} catch {
		result = { status: "unknown" };
	}
	if (result.status === "settled") {
		const settlement = await ledger.settle(id, result.charge);
		if (settlement === "settled") {
			return { status: result.status, charge: result.charge, ...(result.inference && { inference: result.inference }) };
		}
		result = { status: "unknown", freeze: true };
	}

	await ledger.hold(id, result.freeze);
	if (result.freeze) console.error(JSON.stringify({ event: "provider_bound_violation", id }));
	return { status: "held" as const, ...(result.reason && { reason: result.reason }) };
}

function replayDecision({ state, maximum, charge }: LedgerSnapshot["attempts"][number]) {
	return {
		result: { status: state, maximum, charge, replayed: true },
		http: state === "reserved" ? 202 : state === "held" ? 502 : 200,
	};
}

async function run(
	request: Request,
	ctx: ExecutionContext,
	ledger: LedgerStub,
	operation: string,
	provider: { maximum: number; invoke(id: string): Promise<InferenceResult> },
	options?: { accountRef?: string; guest?: boolean; fingerprint?: string },
) {
	const key = request.headers.get("Idempotency-Key");
	if (!key || !uuid.test(key)) return json({ status: "invalid_idempotency_key" }, 400);

	const id = key.toLowerCase();
	const respond = (
		decision: { status: string; maximum?: number; charge?: number | null; replayed?: boolean },
		statusCode: number,
	) => {
		if (options?.accountRef) {
			console.info({
				level: "info",
				message: `Trial spend: ${operation} → ${decision.status} (HTTP ${statusCode})${decision.replayed ? " · replay" : ""}`,
				event: "trial_spend_decision",
				account_ref: options.accountRef,
				attempt_id: id,
				operation,
				outcome: decision.status,
				http_status: statusCode,
				maximum_nanodollars: decision.maximum ?? provider.maximum,
				charge_nanodollars: decision.charge ?? null,
				replayed: decision.replayed ?? false,
			});
		}
		return json({ ...decision, id }, statusCode);
	};

	const reservation = await ledger.reserve(id, operation, provider.maximum, options?.guest, options?.fingerprint);
	if (reservation.status === "replay") {
		const { result, http } = replayDecision(reservation.attempt);
		return respond(result, http);
	}
	if (reservation.status !== "admitted") {
		return respond({ status: reservation.status }, statusCodes[reservation.status]);
	}

	// Only the caller whose transaction inserted the attempt reaches the provider.
	// Keep settlement running if the client disconnects; a crash still leaves the durable hold.
	const response = dispatch(ledger, id, () => provider.invoke(id)).then((decision) =>
		respond({ ...decision, maximum: provider.maximum, replayed: false }, decision.status === "settled" ? 200 : 502),
	);
	ctx.waitUntil(response);
	return await response;
}

async function servePage(request: Request, signupHost: boolean, livePage: boolean) {
	const assetRequest = new Request(new URL("/", request.url), signupHost ? { method: request.method } : request);
	const asset = await env.ASSETS.fetch(assetRequest);
	const response = new Response(asset.body, asset);
	let policy = pagePolicy;
	if (signupHost) {
		// Cloudflare copies the CSP nonce into its injected JavaScript Detections script.
		const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
		policy += `; script-src 'self' 'nonce-${nonce}' https://static.cloudflareinsights.com/beacon.min.js https://static.cloudflareinsights.com/beacon.min.js/`;
		response.headers.set("Cache-Control", "no-store");
		response.headers.delete("ETag");
	}
	response.headers.set("Content-Security-Policy", policy);
	if (livePage) response.headers.set("X-Robots-Tag", "noindex");
	return response;
}

async function route(request: Request, ctx: ExecutionContext): Promise<Response> {
	const url = new URL(request.url);
	const { pathname } = url;
	const demoEnabled = env.DEMO_ENABLED === "true";
	const signupHost = url.hostname === env.SIGNUP_HOSTNAME;
	const signupEnabled = demoEnabled && (!env.SIGNUP_HOSTNAME || signupHost);
	if (request.method === "GET" || request.method === "HEAD") {
		if (pathname === "/" && signupHost) {
			return Response.redirect(new URL("/register", url).toString(), 302);
		}
		const page = pathname.replace(/\/$/, "");
		const publicPage = (pathname === "/" && demoEnabled) || (signupEnabled && signupPages.has(page));
		const livePage = page === "/real-lab" && realLabEnabled(env, url.hostname);
		if (publicPage || livePage) {
			return servePage(request, signupHost, livePage);
		}
	}
	if (pathname.startsWith("/api/real-lab/")) {
		if (!realLabEnabled(env, url.hostname)) return json({ status: "not_found" }, 404);
		if (request.method === "POST" && !isSameOrigin(request)) return json({ status: "forbidden" }, 403);
		if (!await matchesOperatorToken(env.REAL_LAB_TOKEN, request.headers.get("Authorization"))) {
			return json({ status: "unauthorized" }, 401);
		}
		const accountRef = "real-lab-operator";
		const ledger = exports.TrialLedger.getByName(accountRef);
		if (request.method === "GET" && pathname === "/api/real-lab/account") {
			await ledger.initialize();
			return json({ ledger: await ledger.snapshot(), models: realLabModels, chat: realLabChat, accountRef });
		}
		const attemptPrefix = "/api/real-lab/attempt/";
		if (request.method === "GET" && pathname.startsWith(attemptPrefix)) {
			const id = pathname.slice(attemptPrefix.length).toLowerCase();
			if (!uuid.test(id)) return json({ status: "invalid_idempotency_key" }, 400);
			const attempt = await ledger.readAttempt(id);
			if (!attempt) return json({ status: "attempt_not_found" }, 404);
			const { result, http } = replayDecision(attempt);
			return json({ ...result, id, operation: attempt.operation }, http);
		}
		const prefix = "/api/real-lab/run/";
		if (request.method === "POST" && pathname.startsWith(prefix)) {
			const operation = pathname.slice(prefix.length);
			const messages = await readChatMessages(request);
			if (!messages) return json({ status: "invalid_chat" }, 400);
			const provider = realLabProvider(env.AI, operation, messages);
			if (provider) {
				const fingerprint = await sha256Hex(JSON.stringify(messages));
				await ledger.initialize();
				return run(request, ctx, ledger, operation, provider, { accountRef, fingerprint });
			}
		}
		return json({ status: "not_found" }, 404);
	}
	if (pathname.startsWith("/auth/")) {
		return signupEnabled ? demoAuth(request, pathname) : json({ status: "not_found" }, 404);
	}
	if (pathname.startsWith("/api/trial/")) {
		if (!signupEnabled) return json({ status: "not_found" }, 404);
		if (request.method === "POST" && !isSameOrigin(request)) return json({ status: "forbidden" }, 403);
		const session = await authenticatedTrial(request);
		if (!session) return json({ status: "unauthorized" }, 401);
		const accountRef = trialLedgerName(session.account);
		if (request.method === "GET" && pathname === "/api/trial/account") {
			return json({ email: trialEmail(session.account), accountRef, ledger: await session.ledger.snapshot() });
		}
		const prefix = "/api/trial/run/";
		if (request.method === "POST" && pathname.startsWith(prefix)) {
			const operation = pathname.slice(prefix.length);
			const provider = simulator(operation);
			if (provider) return run(request, ctx, session.ledger, operation, provider, { accountRef });
		}
		return json({ status: "not_found" }, 404);
	}
	if (pathname.startsWith("/api/demo/") && (!demoEnabled || signupHost)) {
		return json({ status: "not_found" }, 404);
	}
	if (request.method === "POST" && pathname === "/api/demo/accounts") {
		const id = exports.TrialLedger.newUniqueId();
		const ledger = exports.TrialLedger.get(id);
		await ledger.initialize();
		return json({ token: id.toString(), ledger: await ledger.snapshot() }, 201);
	}

	if (request.method === "POST" && pathname === "/api/gateway/run") {
		const provider = await authorizeGateway(env, request.headers.get("Authorization"));
		if (!provider) return json({ status: "not_found" }, 404);
		// One explicitly authorized pilot account; the supplied token is never an account key.
		const ledger = exports.TrialLedger.getByName("gateway-operator");
		await ledger.initialize();
		return run(request, ctx, ledger, "openai", provider);
	}

	if (request.method === "GET" && pathname === "/api/demo/account") {
		const account = demoAccount(request);
		if (!account) return json({ status: "unauthorized" }, 401);
		const ledger = await account.snapshot(true);
		return ledger ? json(ledger) : json({ status: "account_not_found" }, 404);
	}

	const prefix = "/api/demo/run/";
	if (request.method === "POST" && pathname.startsWith(prefix)) {
		const account = demoAccount(request);
		if (!account) return json({ status: "unauthorized" }, 401);
		const operation = pathname.slice(prefix.length);
		const provider = simulator(operation);
		if (!provider) return json({ status: "unknown_scenario" }, 404);
		return run(request, ctx, account, operation, provider, { guest: true });
	}
	return json({ status: "not_found" }, 404);
}

export default {
	async fetch(request, _env, ctx): Promise<Response> {
		try {
			return await route(request, ctx);
		} catch {
			console.error(JSON.stringify({ event: "spend_gate_unavailable" }));
			return json({ status: "gate_unavailable" }, 503);
		}
	},
} satisfies ExportedHandler;
