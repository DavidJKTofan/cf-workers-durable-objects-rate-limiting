const flow = document.getElementById("gate-flow");
const label = document.getElementById("gate-flow-label");
const detail = document.getElementById("gate-flow-detail");

const denials = {
	insufficient_credits: "The maximum charge did not fit in the available credit.",
	too_many_in_flight: "This ledger already had too many requests in flight.",
	ledger_frozen: "This ledger is closed to new attempts.",
	idempotency_conflict: "This request key was already used for different request details.",
	account_not_found: "The requested ledger was not found.",
};

const heldDetails = {
	gateway_policy_denied: "AI Gateway policy denied this Worker's request. The ledger keeps the reservation held.",
	model_access_denied: "Cloudflare denied access to the selected model. The ledger keeps the reservation held.",
};

export function showGateFlow(stage, title, explanation, provider = "idle") {
	flow.dataset.stage = stage;
	flow.dataset.provider = provider;
	label.textContent = title;
	detail.textContent = explanation;
}

export function resetGateFlow() {
	showGateFlow("ready", "Ready", "Run a scenario to see which components it reaches.");
}

export function showGateOutcome(decisions, dollars, provider) {
	if (decisions.length > 1) {
		const ran = decisions.filter(({ status }) => status === "settled" || status === "held").length;
		const denied = decisions.filter(({ status }) => Object.hasOwn(denials, status)).length;
		const unknown = decisions.length - ran - denied;
		const summary = `Reached ${provider}: ${ran}. Stopped at the ledger: ${denied}.`;
		const unknownText = unknown ? ` Unconfirmed: ${unknown}.` : "";
		showGateFlow("finished", "Race results", summary + unknownText, ran ? "used" : "idle");
		return;
	}

	const decision = decisions[0];
	if (decision.replayed) {
		showGateFlow("replayed", "Replay", "The ledger returned the existing attempt. Inference did not run again.");
	} else if (decision.status === "settled") {
		const amount = dollars(decision.charge);
		showGateFlow("finished", "Settled", `The Worker priced the reported usage at ${amount} and released any unused credit.`, "used");
	} else if (decision.status === "held") {
		const detail = heldDetails[decision.reason] ?? "The charge is unknown. The ledger keeps the full reservation unavailable.";
		showGateFlow("held", "Held", detail, "used");
	} else if (Object.hasOwn(denials, decision.status)) {
		showGateFlow("denied", "Stopped", `${denials[decision.status]} No inference was dispatched.`);
	} else if (decision.status === "attempt_not_found") {
		showGateFlow("unknown", "No attempt", "The ledger has no reservation for this request key. Checking it did not send inference.");
	} else if (decision.status === "invalid_chat") {
		showGateFlow("unknown", "Invalid message", "The Worker rejected the chat input before requesting a reservation.");
	} else {
		showGateFlow("unknown", "Unconfirmed", "The Worker did not confirm the outcome. Check the ledger or replay the same request.");
	}
}
