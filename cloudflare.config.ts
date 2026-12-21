import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const signupDomain = "signup.automatic-demo.com";

export default defineConfig(({ mode }) => ({
	worker: {
		name:
			mode === "gateway"
				? "cf-workers-spend-gate-gateway"
				: "cf-workers-durable-objects-rate-limiting",
		compatibilityDate: "2026-12-20",
		entrypoint,
		workersDev: true,
		...(mode === "signup" && { domains: [signupDomain] }),
		previewUrls: false,
		assets: {
			notFoundHandling: "none",
			runWorkerFirst: ["/", "/real-lab", "/real-lab/", "/auth/*", "/api/*"],
		},
		observability: {
			enabled: true,
			logs: { enabled: true, invocationLogs: false },
			traces: { enabled: true, headSamplingRate: 0.05 },
		},
		env: {
			ASSETS: bindings.assets(),
			DEMO_ENABLED: bindings.text(mode === "gateway" ? "false" : "true"),
			SIGNUP_HOSTNAME: bindings.text(mode === "signup" ? signupDomain : ""),
			AUTH_RATE_LIMIT: mode !== "gateway" && bindings.rateLimit({
				namespace: "2107",
				simple: { limit: 10, period: 60 },
			}),
			AI: (mode === "gateway" || mode === "signup") && bindings.ai(),
			REAL_LAB_TOKEN: mode === "signup" && bindings.secret(),
			GATEWAY_ID: mode === "gateway" && bindings.secret(),
			GATEWAY_API_TOKEN: mode === "gateway" && bindings.secret(),
			OPENAI_API_KEY: mode === "gateway" && bindings.secret(),
			OPERATOR_TOKEN: mode === "gateway" && bindings.secret(),
		},
		exports: {
			TrialLedger: exports.durableObject({ storage: "sqlite" }),
		},
	},
}));
