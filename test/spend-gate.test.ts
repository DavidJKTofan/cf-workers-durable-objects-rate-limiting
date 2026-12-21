import { exports } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { readUsage } from "../src/gateway.ts";
import type { LedgerSnapshot } from "../src/ledger.ts";
import { readChatMessages, realLabProvider } from "../src/real-lab.ts";

const origin = "https://spend-gate.test";

async function newAccount() {
	const response = await exports.default.fetch(`${origin}/api/demo/accounts`, { method: "POST" });
	expect(response.status).toBe(201);
	const { token } = await response.json<{ token: string }>();
	return {
		async read() {
			const response = await exports.default.fetch(`${origin}/api/demo/account`, {
				headers: { Authorization: `Bearer ${token}` },
			});
			expect(response.status).toBe(200);
			return response.json<LedgerSnapshot>();
		},
		run(operation: string, id = crypto.randomUUID()) {
			return exports.default.fetch(`${origin}/api/demo/run/${operation}`, {
				method: "POST",
				headers: { Authorization: `Bearer ${token}`, "Idempotency-Key": id },
			});
		},
	};
}

it("admits exactly four $0.50 calls in a race for a $2.00 account", async () => {
	const account = await newAccount();
	const replies = await Promise.all(Array.from({ length: 8 }, () => account.run("exact")));
	expect(replies.map((response) => response.status).sort()).toEqual([
		200, 200, 200, 200, 402, 402, 402, 402,
	]);
	expect(await account.read()).toMatchObject({
		settled: 2_000_000_000, reserved: 0, available: 0,
	});
	expect((await account.run("penny")).status).toBe(402);

	const independent = await newAccount();
	expect((await independent.run("penny")).status).toBe(200);
	expect(await independent.read()).toMatchObject({ settled: 10_000_000, available: 1_990_000_000 });
});

it("dispatches one attempt per idempotency key and releases unused reservation exactly", async () => {
	const account = await newAccount();
	const id = crypto.randomUUID();
	const replies = await Promise.all(Array.from({ length: 4 }, () => account.run("partial", id)));
	const records = await Promise.all(replies.map((response) => response.json<{ replayed?: boolean }>()));
	expect(records.filter((record) => record.replayed === false)).toEqual([
		{ id, status: "settled", maximum: 450_000_000, charge: 200_000_000, replayed: false },
	]);
	const replay = await account.run("partial", id);
	expect(replay.status).toBe(200);
	expect(await replay.json()).toEqual({
		id, status: "settled", maximum: 450_000_000, charge: 200_000_000, replayed: true,
	});
	expect((await account.run("penny", id)).status).toBe(409);
	const view = await account.read();
	expect(view.attempts).toEqual([
		{ id, operation: "partial", maximum: 450_000_000, charge: 200_000_000, state: "settled" },
	]);
	expect(view).toMatchObject({ settled: 200_000_000, reserved: 0, available: 1_800_000_000 });
});

it("keeps unknown charges encumbered and does not send them again", async () => {
	const account = await newAccount();
	const id = crypto.randomUUID();
	expect((await account.run("timeout", id)).status).toBe(502);
	const retry = await account.run("timeout", id);
	expect(await retry.json()).toMatchObject({ status: "held", replayed: true });

	const replies = await Promise.all(Array.from({ length: 4 }, () => account.run("exact")));
	expect(replies.map((response) => response.status).sort()).toEqual([200, 200, 200, 402]);
	expect(await account.read()).toMatchObject({
		settled: 1_500_000_000, reserved: 250_000_000, held: 250_000_000, available: 250_000_000,
	});
});

it("holds unsettled reservations across handles and rejects invalid or duplicate settlements", async () => {
	const id = exports.TrialLedger.newUniqueId();
	const first = exports.TrialLedger.get(id);
	await first.initialize();
	expect(await first.reserve("run", "test", 2_000_000_000)).toEqual({ status: "admitted" });

	const second = exports.TrialLedger.get(id);
	expect(await second.reserve("another", "test", 1)).toEqual({ status: "insufficient_credits" });
	expect(await second.settle("run", 2_000_000_001)).toBe("outside_reservation");
	expect(await second.settle("run", 1_999_999_999)).toBe("settled");
	expect(await second.settle("run", 1_999_999_999)).toBe("settled");
	expect(await second.snapshot()).toMatchObject({ settled: 1_999_999_999, reserved: 0, available: 1 });
});

it("keeps the paid route disabled in the public demo and prices only bounded provider usage", async () => {
	const reply = await exports.default.fetch(`${origin}/api/gateway/run`, {
		method: "POST",
		headers: { Authorization: `Bearer ${"x".repeat(32)}`, "Idempotency-Key": crypto.randomUUID() },
	});
	expect(reply.status).toBe(404);
	expect((await exports.default.fetch(`${origin}/real-lab`)).status).toBe(404);
	expect((await exports.default.fetch(`${origin}/api/real-lab/account`)).status).toBe(404);
	const model = "gpt-5.4-mini-2026-03-17";
	const standard = { model, service_tier: "default" };
	const usage = { prompt_tokens: 13, completion_tokens: 21 };
	expect(readUsage({ ...standard, usage })).toEqual({
		status: "settled", charge: 104_250,
	});
	expect(readUsage({ ...standard, usage: { ...usage, completion_tokens: 257 } })).toEqual({
		status: "unknown", freeze: true,
	});
	expect(readUsage({ ...standard, service_tier: "priority", usage })).toEqual({
		status: "unknown", freeze: true,
	});
	expect(readUsage({ model })).toEqual({ status: "unknown" });
});

it("bounds live inference, counts reasoning, and refuses unverified usage", async () => {
	const usage = { prompt_tokens: 24, completion_tokens: 40, total_tokens: 64 };
	const call = vi.fn();
	const ai = { run: call as Ai["run"] };
	const id = crypto.randomUUID();
	const sample = String(2 + 2);
	const chat = [{ role: "user" as const, content: sample }];
	const llama = realLabProvider(ai, "llama", chat)!;
	const glm = realLabProvider(ai, "glm-4.7-flash", chat)!;
	expect(realLabProvider(ai, "dynamic", chat)).toBeNull();
	expect(realLabProvider(ai, "glm", chat)).toBeNull();
	expect(llama.maximum).toBe(8_209_536);
	expect(glm.maximum).toBe(8_200_704);

	call.mockResolvedValueOnce({ model: "@cf/meta/llama-3.3-70b-instruct-sd", response: sample, usage });
	expect(await llama.invoke(id)).toEqual({
		status: "settled", charge: 97_176,
		inference: { input: 24, output: 40, inputCharge: 7_056, outputCharge: 90_120, text: sample },
	});
	expect(call).toHaveBeenCalledWith(
		"@cf/meta/llama-3.3-70b-instruct-fp8-fast",
		{ messages: chat, max_tokens: 512, stream: false },
		expect.objectContaining({
			gateway: {
				id: "ai-gateway-do-spend-gate", skipCache: true, collectLog: true,
				retries: { maxAttempts: 1 }, metadata: { spend_gate_attempt: id },
			},
			extraHeaders: { "cf-aig-collect-log-payload": "false" },
		}),
	);
	call.mockResolvedValueOnce({ model: "another-model", response: sample, usage });
	expect(await llama.invoke(id)).toEqual({ status: "unknown", freeze: true });
	const completion = { model: "@cf/zai-org/glm-4.7-flash", choices: [{ message: { content: sample } }] };
	call.mockResolvedValueOnce({ ...completion, usage: { ...usage, completion_tokens_details: { reasoning_tokens: 31 } } });
	expect(await glm.invoke(id)).toEqual({
		status: "settled", charge: 17_504,
		inference: { input: 24, output: 40, inputCharge: 1_464, outputCharge: 16_040, text: sample },
	});
	expect(call).toHaveBeenLastCalledWith(completion.model, {
		messages: chat,
		max_completion_tokens: 512,
		chat_template_kwargs: { enable_thinking: false },
		stream: false,
	}, expect.objectContaining({ gateway: expect.objectContaining({ id: "ai-gateway-do-spend-gate" }) }));

	call.mockResolvedValueOnce({ ...completion, usage: { ...usage, completion_tokens: 513 } });
	expect(await glm.invoke(id)).toEqual({ status: "unknown", freeze: true });
	call.mockResolvedValueOnce({ ...completion, model: "another-model", usage });
	expect(await glm.invoke(id)).toEqual({ status: "unknown", freeze: true });
	call.mockResolvedValueOnce({ ...completion, usage: null });
	expect(await glm.invoke(id)).toEqual({ status: "unknown" });
	call.mockRejectedValueOnce(new Error("AiError: Access denied by policy"));
	expect(await glm.invoke(id)).toEqual({ status: "unknown", reason: "gateway_policy_denied" });
});

it("accepts bounded conversation turns without forwarding client-supplied options", async () => {
	const user = { role: "user", content: String(1) };
	const assistant = { role: "assistant", content: String(2) };
	const read = (messages: unknown) => readChatMessages(new Request(`${origin}/api/real-lab/run/llama`, {
		method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ messages, max_tokens: 9999 }),
	}));
	expect(await read([user, assistant, { ...user, name: "ignored" }])).toEqual([user, assistant, user]);
	expect(await read([user, user, user])).toBeNull();
	expect(await read([user, assistant, user, assistant, user, assistant, user])).toBeNull();
	expect(await read([{ ...user, content: "0".repeat(2_001) }])).toBeNull();
	expect(await read([{ ...user, content: " " }])).toBeNull();
});

it("binds an admitted chat attempt to its content without exposing the fingerprint", async () => {
	const ledger = exports.TrialLedger.get(exports.TrialLedger.newUniqueId());
	const id = crypto.randomUUID();
	await ledger.initialize();
	expect(await ledger.readAttempt(id)).toBeNull();
	expect(await ledger.reserve(id, "llama", 100, false, "fingerprint-a")).toEqual({ status: "admitted" });
	expect(await ledger.reserve(id, "llama", 100, false, "fingerprint-b")).toEqual({ status: "idempotency_conflict" });
	expect(await ledger.reserve(id, "llama", 100, false, "fingerprint-a")).toMatchObject({ status: "replay" });
	expect(await ledger.readAttempt(id)).toEqual({ id, operation: "llama", maximum: 100, charge: null, state: "reserved" });
	expect(await ledger.snapshot()).toMatchObject({ reserved: 100, available: 1_999_999_900 });
});

it("grants credit once and restores the same funded ledger when signing in again", async () => {
	const post = (path: string, body?: object, cookie?: string) =>
		exports.default.fetch(`${origin}${path}`, {
			method: "POST",
			headers: {
				Origin: origin, "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID(),
				...(cookie && { Cookie: cookie }),
			},
			body: JSON.stringify(body),
		});
	const account = (cookie?: string) => exports.default.fetch(`${origin}/api/trial/account`, {
		headers: cookie ? { Cookie: cookie } : {},
	});
	const sessionCookie = (response: Response) => {
		const header = response.headers.get("Set-Cookie") ?? "";
		expect(header).toContain("Secure; HttpOnly; SameSite=Lax");
		return header.split(";")[0];
	};
	expect((await account()).status).toBe(401);

	const issued = await post("/auth/get-email-verification-code");
	expect(issued.status).toBe(201);
	const { email, code } = await issued.json<{ email: string; code: string }>();
	const wrong = code === "000000" ? "000001" : "000000";
	expect((await post("/auth/signup", { email, code: wrong })).status).toBe(401);

	const replies = await Promise.all([
		post("/auth/signup", { email, code }),
		post("/auth/signup", { email, code }),
	]);
	expect(replies.map((reply) => reply.status).sort()).toEqual([201, 401]);
	const signup = replies.find((reply) => reply.status === 201)!;
	const { loginKey } = await signup.json<{ loginKey: string }>();
	const cookie = sessionCookie(signup);
	expect((await post("/api/trial/run/exact", undefined, cookie)).status).toBe(200);
	expect((await post("/auth/logout", undefined, cookie)).status).toBe(200);
	expect((await account(cookie)).status).toBe(401);

	const login = await post("/auth/login", { email, loginKey });
	expect(login.status).toBe(200);
	const restored = await account(sessionCookie(login));
	expect(restored.status).toBe(200);
	const accountRef = `signup:${email.slice("trial-".length, -"@example.test".length)}`;
	expect(await restored.json()).toMatchObject({
		email, accountRef, ledger: { settled: 500_000_000, available: 1_500_000_000 },
	});
	const namedLedger = exports.TrialLedger.getByName(accountRef);
	expect(await namedLedger.snapshot(true)).toBeNull();
	expect(await namedLedger.reserve(crypto.randomUUID(), "penny", 10_000_000, true)).toEqual({
		status: "account_not_found",
	});
});
