import { readSmallJson } from "./http.ts";
import type { InferenceResult } from "./inference.ts";

const GATEWAY_ID = "ai-gateway-do-spend-gate";
const MAX_REPLY_LENGTH = 4_000;
export const realLabChat = { promptLimit: 2_000, priorTurns: 2, outputTokens: 512 } as const;

type ChatMessage = { role: "user" | "assistant"; content: string };

type Model = {
	id: string;
	contextWindow: number;
	inputRate: number;
	outputRate: number;
};

// Full, uncached rates in nanodollars/token. Round Workers AI Neuron rates up.
const llama = {
	id: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
	responseModel: "@cf/meta/llama-3.3-70b-instruct-sd",
	contextWindow: 24_000,
	inputRate: 294,
	outputRate: 2_253,
} as const;
const glm = {
	id: "@cf/zai-org/glm-4.7-flash",
	contextWindow: 131_072,
	inputRate: 61,
	outputRate: 401,
} as const;
// Keep the new GLM's attempt key distinct from the retired model's "glm" rows.
const models = { llama, "glm-4.7-flash": glm };

function maximumCharge(model: Model) {
	// Price at the full input context ceiling rather than guessing token counts from characters.
	return model.inputRate * model.contextWindow + model.outputRate * realLabChat.outputTokens;
}

export const realLabModels = Object.entries(models).map(([key, model]) => ({
	key,
	id: model.id,
	maximum: maximumCharge(model),
	inputRate: model.inputRate,
	outputRate: model.outputRate,
}));

export function realLabEnabled(env: Env, hostname: string): env is Env & { AI: Ai } {
	return hostname === env.SIGNUP_HOSTNAME &&
		Boolean(env.AI && env.REAL_LAB_TOKEN && env.REAL_LAB_TOKEN.length >= 32);
}

function object(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

export async function readChatMessages(request: Request): Promise<ChatMessage[] | null> {
	const body = await readSmallJson(request, 96 * 1024);
	const input: unknown = body?.messages;
	if (!Array.isArray(input) || input.length % 2 !== 1 || input.length > realLabChat.priorTurns * 2 + 1) {
		return null;
	}
	const messages: ChatMessage[] = [];
	for (const [index, value] of input.entries()) {
		const role = index % 2 === 0 ? "user" : "assistant";
		const message = object(value);
		const content = message?.content;
		const limit = role === "user" ? realLabChat.promptLimit : MAX_REPLY_LENGTH;
		if (message?.role !== role || typeof content !== "string" || !content.trim() || content.length > limit) {
			return null;
		}
		messages.push({ role, content });
	}
	return messages;
}

function isTokenCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function gatewayErrorReason(message: string) {
	if (/\baccess denied by policy\b/i.test(message)) return "gateway_policy_denied";
	if (/insufficient (?:credit|balance)|not enough credits/i.test(message)) return "insufficient_gateway_credits";
	if (/unified billing (?:is )?not enabled/i.test(message)) return "unified_billing_disabled";
	if (/access denied|not entitled|not (?:authorized|available) for (?:your|this) account/i.test(message)) return "model_access_denied";
	if (/required to (?:accept|agree)|license|terms of use/i.test(message)) return "model_terms_required";
	if (/paid plan|paid subscription/i.test(message)) return "workers_paid_required";
	if (/credentials are required|credential error/i.test(message)) return "provider_credentials";
	if (/invalid input|user input error|unsupported field/i.test(message)) return "invalid_model_input";
	return "unconfirmed";
}

function readRealLabUsage(model: Model, payload: unknown): InferenceResult {
	const body = object(payload);
	const usage = object(body?.usage);
	const input = usage?.prompt_tokens;
	const output = usage?.completion_tokens;
	if (!isTokenCount(input) || input === 0 || !isTokenCount(output)) return { status: "unknown" };

	// Workers AI can report the serving model for the requested Llama SKU.
	const returnedModel = body?.model;
	const modelMismatch = model.id === llama.id
		? returnedModel !== undefined && returnedModel !== llama.id && returnedModel !== llama.responseModel
		: returnedModel !== model.id;
	if (modelMismatch || input > model.contextWindow || output > realLabChat.outputTokens) {
		return { status: "unknown", freeze: true };
	}
	// Chat completions count reasoning tokens inside completion_tokens.
	const reasoning = object(usage?.completion_tokens_details)?.reasoning_tokens ?? usage?.reasoning_tokens;
	if (
		((model.id === glm.id || usage?.total_tokens !== undefined) && usage?.total_tokens !== input + output) ||
		(reasoning !== undefined && (!isTokenCount(reasoning) || reasoning > output))
	) return { status: "unknown" };

	const choice = Array.isArray(body?.choices) ? object(body.choices[0]) : undefined;
	const text = model.id === llama.id ? body?.response : object(choice?.message)?.content;
	const inputCharge = model.inputRate * input;
	const outputCharge = model.outputRate * output;
	return {
		status: "settled",
		charge: inputCharge + outputCharge,
		inference: { input, output, inputCharge, outputCharge, ...(typeof text === "string" && { text: text.slice(0, MAX_REPLY_LENGTH) }) },
	};
}

export function realLabProvider(ai: Pick<Ai, "run">, operation: string, messages: ChatMessage[]) {
	const model = Object.entries(models).find(([key]) => key === operation)?.[1];
	if (!model) return null;
	return {
		maximum: maximumCharge(model),
		async invoke(id: string) {
			const options: AiOptions = {
				gateway: {
					id: GATEWAY_ID,
					skipCache: true,
					retries: { maxAttempts: 1 },
					collectLog: true,
					metadata: { spend_gate_attempt: id },
				},
				extraHeaders: { "cf-aig-collect-log-payload": "false" },
				signal: AbortSignal.timeout(20_000),
			};
			try {
				const payload = model.id === llama.id
					? await ai.run(llama.id, { messages, max_tokens: realLabChat.outputTokens, stream: false }, options)
					: await ai.run(glm.id, {
						messages,
						max_completion_tokens: realLabChat.outputTokens,
						chat_template_kwargs: { enable_thinking: false },
						stream: false,
					}, options);
				return readRealLabUsage(model, payload);
			} catch (error) {
				const message = error instanceof Error ? error.message : "";
				const code = /^\s*(\d{4})\b/.exec(message)?.[1];
				const reason = gatewayErrorReason(message);
				console.warn({
					event: "real_lab_inference_error",
					attempt_id: id,
					model: model.id,
					code,
					reason,
				});
				return { status: "unknown", reason } as const;
			}
		},
	};
}
