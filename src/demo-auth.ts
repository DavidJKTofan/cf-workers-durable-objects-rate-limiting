import { env, exports } from "cloudflare:workers";
import { isSameOrigin, json, readSmallJson, sha256Hex as digest } from "./http.ts";
import type { TrialLedger } from "./ledger.ts";

const COOKIE = "__Host-spend-gate";
const SESSION_SECONDS = 86_400;
const CODE_MS = 5 * 60_000;
const ID = /^[a-f0-9]{32}$/;
const EMAIL = /^trial-([a-f0-9]{32})@example\.test$/;
const COOKIE_OPTIONS = "Path=/; Secure; HttpOnly; SameSite=Lax";

function token() {
	return crypto.randomUUID().replaceAll("-", "");
}

export function trialLedgerName(id: string) {
	return `signup:${id}`;
}

function namedLedger(id: string): DurableObjectStub<TrialLedger> {
	return exports.TrialLedger.getByName(trialLedgerName(id));
}

async function readSession(request: Request) {
	const cookie = request.headers.get("Cookie")?.split(";")
		.map((pair) => pair.trim())
		.find((pair) => pair.startsWith(`${COOKIE}=`));
	if (!cookie) return null;
	const [account, session] = cookie.slice(COOKIE.length + 1).split(".");
	if (!ID.test(account) || !session || !ID.test(session)) return null;
	return { account, ledger: namedLedger(account), sessionHash: await digest(session) };
}

export async function authenticatedTrial(request: Request): Promise<{
	account: string;
	ledger: DurableObjectStub<TrialLedger>;
} | null> {
	const session = await readSession(request);
	if (!session || !await session.ledger.hasDemoSession(session.sessionHash)) return null;
	return { account: session.account, ledger: session.ledger };
}

export function trialEmail(id: string) {
	return `trial-${id}@example.test`;
}

export async function demoAuth(request: Request, path: string): Promise<Response> {
	if (request.method !== "POST") return json({ status: "not_found" }, 404);
	if (!isSameOrigin(request)) return json({ status: "forbidden" }, 403);
	if (path === "/auth/logout") {
		const session = await readSession(request);
		if (session) await session.ledger.endDemoSession(session.sessionHash);
		const response = json({ status: "signed_out" });
		response.headers.set("Set-Cookie", `${COOKIE}=; ${COOKIE_OPTIONS}; Max-Age=0`);
		return response;
	}
	if (path !== "/auth/get-email-verification-code" && path !== "/auth/signup" && path !== "/auth/login") {
		return json({ status: "not_found" }, 404);
	}

	const ip = request.headers.get("CF-Connecting-IP") ?? "local";
	const limit = await env.AUTH_RATE_LIMIT?.limit({ key: `${path}:${ip}` });
	if (!limit?.success) {
		const response = json({ status: "auth_rate_limited" }, 429);
		response.headers.set("Retry-After", "60");
		return response;
	}

	if (path === "/auth/get-email-verification-code") {
		const id = token();
		const code = (crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).toString().padStart(6, "0");
		await namedLedger(id).stageSignup(await digest(code), Date.now() + CODE_MS);
		return json({ email: trialEmail(id), code }, 201);
	}

	const input = await readSmallJson(request);
	const email = typeof input?.email === "string" ? input.email.trim().toLowerCase() : "";
	const id = EMAIL.exec(email)?.[1];
	if (!id) return json({ status: "invalid_credentials" }, 401);
	const signup = path === "/auth/signup";
	const credential = signup ? input?.code : input?.loginKey;
	const expected = signup ? /^\d{6}$/ : ID;
	if (typeof credential !== "string" || !expected.test(credential)) {
		return json({ status: "invalid_credentials" }, 401);
	}

	const ledger = namedLedger(id);
	const session = token();
	const [credentialHash, sessionHash] = await Promise.all([digest(credential), digest(session)]);
	const expiresAt = Date.now() + SESSION_SECONDS * 1000;
	const loginKey = signup ? token() : null;
	const valid = loginKey
		? await ledger.activateSignup(credentialHash, await digest(loginKey), sessionHash, expiresAt)
		: await ledger.loginDemo(credentialHash, sessionHash, expiresAt);
	if (!valid) return json({ status: "invalid_credentials" }, 401);

	const response = loginKey ? json({ email, loginKey }, 201) : json({ email });
	response.headers.set("Set-Cookie", `${COOKIE}=${id}.${session}; ${COOKIE_OPTIONS}; Max-Age=${SESSION_SECONDS}`);
	return response;
}
