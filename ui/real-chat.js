import { costAmount } from "./amounts.js";

const $ = (id) => document.getElementById(id);
const rate = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 3 });
const count = new Intl.NumberFormat("en-US");
const failureText = {
	insufficient_credits: "The reservation did not fit in the available credit.",
	too_many_in_flight: "The ledger already has too many requests in flight.",
	ledger_frozen: "The ledger is closed to new requests.",
	invalid_chat: "The Worker rejected this message or its conversation context.",
	idempotency_conflict: "This request key belongs to different chat content.",
};
const heldText = {
	gateway_policy_denied: "AI Gateway policy denied this Worker's request.",
	model_access_denied: "Cloudflare denied access to this model.",
};

let context = [];
let limits;

export function configureChat(settings) {
	limits = settings;
	$("chat-prompt").maxLength = limits.promptLimit;
	$("chat-context").textContent = `Up to ${count.format(limits.promptLimit)} characters. Your latest ${limits.priorTurns} completed exchanges travel with each new message and count toward input tokens.`;
}

export function showModelPricing(model) {
	// Nanodollars per token ÷ 1,000 = dollars per million tokens.
	$("model-reserve").textContent = `${rate.format(model.inputRate / 1_000)} input · ${rate.format(model.outputRate / 1_000)} output per million tokens. Reserves up to ${costAmount(model.maximum)} per message; replies are capped at ${limits.outputTokens} tokens.`;
}

function addMessage(author, text, variant) {
	const row = document.createElement("li");
	const label = document.createElement("span");
	const body = document.createElement("p");
	row.className = `chat-message chat-${variant}`;
	label.className = "eyebrow";
	label.textContent = author;
	body.className = "chat-text";
	body.textContent = text;
	row.append(label, body);
	$("chat-empty").hidden = true;
	$("chat-thread").append(row);
	return row;
}

function showLatest() {
	const thread = $("chat-thread");
	thread.scrollTop = thread.scrollHeight;
}

export function startChatTurn(content) {
	const prompt = { role: "user", content };
	addMessage("You", content, "user");
	const pending = document.createElement("li");
	pending.className = "chat-pending";
	pending.textContent = "Waiting for the spend gate and model…";
	$("chat-thread").append(pending);
	showLatest();
	return [...context, prompt];
}

export function showChatResult(model, prompt, result) {
	$("chat-thread").querySelector(".chat-pending")?.remove();
	const { status, maximum, charge, inference, reason } = result;
	if (!inference) {
		let text = failureText[status] ?? "No reply was confirmed. Check the last attempt before sending again.";
		if (status === "held") {
			const outcome = heldText[reason] ?? "The model did not return verifiable usage.";
			text = `${outcome} The ledger is holding the ${costAmount(maximum)} reservation.`;
		}
		addMessage(model, text, "notice");
		showLatest();
		return;
	}

	const reply = inference.text?.trim();
	const row = addMessage(model, reply || "The model reported usage without returning answer text.", "assistant");
	const receipt = document.createElement("div");
	receipt.className = "chat-receipt";
	const usage = document.createElement("p");
	usage.textContent = `${count.format(inference.input)} input tokens · ${costAmount(inference.inputCharge)} / ${count.format(inference.output)} output tokens · ${costAmount(inference.outputCharge)}`;
	const spend = document.createElement("p");
	spend.textContent = `${costAmount(charge)} charged · ${costAmount(maximum)} reserved · ${costAmount(maximum - charge)} released`;
	receipt.append(usage, spend);
	row.append(receipt);
	if (reply) {
		context = [...context, prompt, { role: "assistant", content: reply }].slice(-limits.priorTurns * 2);
	}
	showLatest();
}

export function clearChat() {
	context = [];
	$("chat-thread").replaceChildren();
	$("chat-empty").hidden = false;
	$("chat-prompt").value = "";
}
