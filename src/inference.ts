export type InferenceResult =
	| {
		status: "settled";
		charge: number;
		inference?: { input: number; output: number; inputCharge: number; outputCharge: number; text?: string };
	}
	| { status: "unknown"; freeze?: boolean; reason?: string };

// Illustrative rates in nanodollars per token: $5 input and $20 output per million.
const INPUT_RATE = 5_000;
const OUTPUT_RATE = 20_000;

function price(inputTokens: number, outputTokens: number) {
	return inputTokens * INPUT_RATE + outputTokens * OUTPUT_RATE;
}

const scenarios = {
	exact: { inputTokens: 20_000, outputLimit: 20_000, outputTokens: 20_000 },
	partial: { inputTokens: 10_000, outputLimit: 20_000, outputTokens: 7_500 },
	timeout: { inputTokens: 10_000, outputLimit: 10_000, outputTokens: null },
	penny: { inputTokens: 1_000, outputLimit: 250, outputTokens: 250 },
} as const;

export function simulator(operation: string) {
	const scenario = Object.entries(scenarios).find(([name]) => name === operation)?.[1];
	if (!scenario) return null;
	const { inputTokens, outputLimit, outputTokens } = scenario;

	return {
		maximum: price(inputTokens, outputLimit),
		async invoke(): Promise<InferenceResult> {
			// This delay makes in-flight reservations visible during a browser demo.
			await new Promise<void>((resolve) => setTimeout(resolve, 550));
			return outputTokens === null
				? { status: "unknown" }
				: { status: "settled", charge: price(inputTokens, outputTokens) };
		},
	};
}
