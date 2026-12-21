import { matchesOperatorToken } from "./http.ts";
import type { InferenceResult } from "./inference.ts";

const MODEL = "gpt-5.4-mini-2026-03-17";
const MAX_INPUT_TOKENS = 272_000;
const MAX_OUTPUT_TOKENS = 256;
// Standard OpenAI text rates, in nanodollars per token. Charge cached input at the full rate.
const INPUT_RATE = 750;
const OUTPUT_RATE = 4_500;

function price(input: number, output: number) {
	return input * INPUT_RATE + output * OUTPUT_RATE;
}

export function readUsage(payload: unknown): InferenceResult {
	if (
		typeof payload !== "object" ||
		payload === null ||
		!("model" in payload) ||
		!("usage" in payload) ||
		typeof payload.usage !== "object" ||
		payload.usage === null ||
		!("prompt_tokens" in payload.usage) ||
		!("completion_tokens" in payload.usage)
	) return { status: "unknown" };

	const { prompt_tokens: input, completion_tokens: output } = payload.usage;
	if (
		typeof input !== "number" || !Number.isSafeInteger(input) || input < 0 ||
		typeof output !== "number" || !Number.isSafeInteger(output) || output < 0
	) return { status: "unknown" };
	if (
		payload.model !== MODEL ||
		!("service_tier" in payload) || payload.service_tier !== "default" ||
		input > MAX_INPUT_TOKENS || output > MAX_OUTPUT_TOKENS
	) {
		return { status: "unknown", freeze: true };
	}
	return { status: "settled", charge: price(input, output) };
}

export async function authorizeGateway(env: Env, authorization: string | null) {
	if (
		!env.AI || !env.GATEWAY_ID || !env.GATEWAY_API_TOKEN || !env.OPENAI_API_KEY ||
		!await matchesOperatorToken(env.OPERATOR_TOKEN, authorization)
	) return null;

	const base = await env.AI.gateway(env.GATEWAY_ID).getUrl("openai");
	const url = new URL(`${base.replace(/\/$/, "")}/chat/completions`);
	if (
		url.origin !== "https://gateway.ai.cloudflare.com" ||
		url.username || url.password || url.search || url.hash ||
		!/^\/v1\/[0-9a-f]{32}\/[a-zA-Z0-9_-]+\/openai\/chat\/completions$/.test(url.pathname)
	) throw new Error("Invalid AI Gateway endpoint");

	const gatewayToken = env.GATEWAY_API_TOKEN;
	const providerKey = env.OPENAI_API_KEY;
	return {
		maximum: price(MAX_INPUT_TOKENS, MAX_OUTPUT_TOKENS),
		async invoke(): Promise<InferenceResult> {
			const response = await fetch(url, {
				method: "POST",
				redirect: "error",
				signal: AbortSignal.timeout(15_000),
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${providerKey}`,
					"cf-aig-authorization": `Bearer ${gatewayToken}`,
					"cf-aig-max-attempts": "1",
					"cf-aig-skip-cache": "true",
					"cf-aig-collect-log-payload": "false",
				},
				body: JSON.stringify({
					model: MODEL,
					messages: [{ role: "user", content: "Give one short fact about clouds." }],
					max_completion_tokens: MAX_OUTPUT_TOKENS,
					service_tier: "default",
					stream: false,
					store: false,
				}),
			});
			if (!response.ok) {
				await response.body?.cancel();
				return { status: "unknown" };
			}
			return readUsage(await response.json());
		},
	};
}
