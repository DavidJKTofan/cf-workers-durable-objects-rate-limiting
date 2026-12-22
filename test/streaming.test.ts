import { createExecutionContext, evictDurableObject, reset, waitOnExecutionContext } from "cloudflare:test";
import { exports, withEnv } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import type { LedgerSnapshot } from "../src/ledger.ts";
import { TRIAL_CAP } from "../src/money.ts";

const origin = "https://spend-gate.test";
const model = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const maximum = 8_209_536;
const previousSpend = TRIAL_CAP - maximum;
const charge = 9_309;
const text = String(2 + 2);
const messages = [{ role: "user", content: text }];
const usage = { prompt_tokens: 24, completion_tokens: 1, total_tokens: 25 };
const completion = { response: text, usage };

function liveLab(aiRun: () => Promise<unknown>) {
	const token = crypto.randomUUID();
	const bindings = {
		SIGNUP_HOSTNAME: new URL(origin).hostname,
		REAL_LAB_TOKEN: token,
		AI: { run: aiRun },
	};
	async function request(path: string, init?: RequestInit<IncomingRequestCfProperties>) {
		const headers = new Headers(init?.headers);
		headers.set("Authorization", `Bearer ${token}`);
		const req = new Request<unknown, IncomingRequestCfProperties>(`${origin}/api/real-lab/${path}`, { ...init, headers });
		const ctx = createExecutionContext();
		const pending = withEnv(bindings, () => worker.fetch(req, bindings, ctx)) as Promise<Response>;
		const response = await pending;
		await waitOnExecutionContext(ctx);
		return response;
	}
	return {
		run({ id = crypto.randomUUID(), stream = false } = {}) {
			return request("run/llama", {
				method: "POST",
				headers: {
					Origin: origin, "Idempotency-Key": id,
					"Content-Type": "application/json",
					...(stream && { Accept: "text/event-stream" }),
				},
				body: JSON.stringify({ messages, ...(stream && { stream: true }) }),
			});
		},
		async snapshot() {
			const response = await request("account");
			expect(response.status).toBe(200);
			return (await response.json<{ ledger: LedgerSnapshot }>()).ledger;
		},
	};
}

async function nearlySpentLedger() {
	const ledger = exports.TrialLedger.getByName("real-lab-operator");
	await ledger.initialize();
	// Seed prior spend so there is exactly enough credit for one new Llama reservation.
	expect(await ledger.reserve("prior", "fixture", previousSpend)).toEqual({ status: "admitted" });
	expect(await ledger.settle("prior", previousSpend)).toBe("settled");
	return ledger;
}

beforeEach(reset);

it("sees the committed reservation from the AI binding and settles JSON despite the client streaming flag", async () => {
	const ledger = await nearlySpentLedger();
	const id = crypto.randomUUID();
	const started = Promise.withResolvers<LedgerSnapshot["attempts"][number] | null>();
	const result = Promise.withResolvers<typeof completion>();
	const aiRun = vi.fn(async () => {
		started.resolve(await ledger.readAttempt(id));
		return result.promise;
	});
	const lab = liveLab(aiRun);

	const pending = lab.run({ id, stream: true });
	let reply: Response;
	try {
		expect(await Promise.race([started.promise, pending])).toEqual({
			id, operation: "llama", state: "reserved", maximum, charge: null,
		});
		expect(aiRun).toHaveBeenCalledWith(
			model,
			{ messages, max_tokens: 512, stream: false },
			expect.objectContaining({
				gateway: expect.objectContaining({
					id: "ai-gateway-do-spend-gate",
					skipCache: true,
					retries: { maxAttempts: 1 },
					metadata: { spend_gate_attempt: id },
				}),
			}),
		);
		expect(await lab.snapshot()).toMatchObject({ settled: previousSpend, reserved: maximum, available: 0 });
		const replay = await lab.run({ id, stream: true });
		expect(replay.status).toBe(202);
		expect(await replay.json()).toMatchObject({ id, status: "reserved", replayed: true });
		expect((await lab.run()).status).toBe(402);
		expect(aiRun).toHaveBeenCalledTimes(1);
	} finally {
		result.resolve(completion);
		reply = await pending;
	}

	expect(reply.status).toBe(200);
	expect(reply.headers.get("Content-Type")).toContain("application/json");
	expect(await reply.json()).toMatchObject({ id, status: "settled", maximum, charge, inference: { text } });
	expect(await lab.snapshot()).toMatchObject({
		settled: previousSpend + charge, reserved: 0, available: maximum - charge,
	});
});

const done = "data: [DONE]\n\n";
it.each([
	{ name: "is still open before the next event", tail: null },
	{ name: "ends early without [DONE]", tail: [] },
	{ name: "completes without usage", tail: [done] },
	// The published streaming schema does not guarantee a usage frame for this model.
	{ name: "completes with synthetic usage", tail: [`data: ${JSON.stringify({ usage })}\n\n`, done] },
])("keeps credit held after an unexpected upstream stream that $name", async ({ tail }) => {
	const ledger = await nearlySpentLedger();
	const encode = new TextEncoder();
	// If a regression drains the open stream, let the request finish and fail the pull assertion.
	const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
		controller.close();
	});
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			// A byte chunk can end in the middle of an SSE event.
			controller.enqueue(encode.encode("data: "));
			controller.enqueue(encode.encode(`${JSON.stringify({ response: text })}\n\n`));
			for (const chunk of tail ?? []) controller.enqueue(encode.encode(chunk));
			if (tail) controller.close();
		},
		pull,
	}, { highWaterMark: 0 });
	const aiRun = vi.fn().mockResolvedValueOnce(stream);
	const lab = liveLab(aiRun);
	const id = crypto.randomUUID();
	try {
		const reply = await lab.run({ id });
		expect(reply.status).toBe(502);
		expect(reply.headers.get("Content-Type")).toContain("application/json");
		expect(await reply.json()).toEqual({ id, status: "held", maximum, replayed: false });
		// An unsupported stream need not finish for the Worker to return the hold.
		expect(pull).not.toHaveBeenCalled();

		await evictDurableObject(ledger);
		expect(await lab.snapshot()).toMatchObject({
			settled: previousSpend, reserved: maximum, held: maximum, available: 0,
		});
		const replay = await lab.run({ id });
		expect(replay.status).toBe(502);
		expect(await replay.json()).toEqual({ id, status: "held", maximum, charge: null, replayed: true });
		expect((await lab.run()).status).toBe(402);
		expect(aiRun).toHaveBeenCalledTimes(1);
	} finally {
		if (!stream.locked) await stream.cancel();
	}
});
