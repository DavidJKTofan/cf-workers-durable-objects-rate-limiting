import { balanceAmount, costAmount, dollars } from "./amounts.js";
import { resetGateFlow, showGateFlow, showGateOutcome } from "./gate-flow.js";
import { clearChat, configureChat, showChatResult, showModelPricing, startChatTurn } from "./real-chat.js";

const $ = (id) => document.getElementById(id);
const path = window.location.pathname.replace(/\/$/, "");
const realLab = path === "/real-lab";
const signedInLab = path === "/lab";
const guestLab = !signedInLab && !realLab;
const api = realLab ? "/api/real-lab" : signedInLab ? "/api/trial" : "/api/demo";
const providerName = realLab ? "AI Gateway" : "the simulator";
const storageKey = "trial-spend-gate-account";
const attemptStorageKey = "trial-spend-gate-last-live-attempt";
const requestCost = realLab ? costAmount : dollars;
const scenarios = [...document.querySelectorAll("[data-scenario]")];
const messages = {
	settled: "Settled",
	reserved: "In flight",
	held: "Held",
	insufficient_credits: "Denied",
	too_many_in_flight: "Denied",
	ledger_frozen: "Denied",
	attempt_not_found: "No attempt",
};

let account = guestLab ? localStorage.getItem(storageKey) : null;
let operatorKey = null;
let models = [];
let last = null;
let refreshVersion = 0;

$("lab").hidden = false;
$("trial-session").hidden = !signedInLab;
$("new-account").hidden = !guestLab;

if (realLab) {
	try {
		const id = sessionStorage.getItem(attemptStorageKey);
		if (id) last = { id };
	} catch {
		// Keep the live chat usable if the browser blocks session storage.
	}
	document.title = "Trial Spend Gate — Live Inference";
	$("lab").classList.add("real-lab");
	$("environment").textContent = "Operator demo · live charges";
	$("lab-description").textContent = "Chat with a Workers AI model through ai-gateway-do-spend-gate. Each message draws from one shared $2 ledger, so you can follow the reservation, token usage, and final charge.";
	$("controls-title").textContent = "Live chat";
	$("ledger-precision").hidden = false;
	$("replay-label").textContent = "Check last attempt";
	$("sim-controls").hidden = true;
	$("unlock-lab").hidden = false;
	$("trial-email").textContent = "Shared operator ledger";
	$("sign-out").textContent = "Lock live lab";
	$("gate-caption").textContent = "The Worker reserves credit in the ledger, calls AI Gateway through the AI binding, then settles from reported usage.";
	$("gate-ledger-detail").textContent = "One shared operator ledger. Checks the balance, records attempts, and updates credit.";
	$("provider-kind").textContent = "Workers AI binding";
	$("provider-title").textContent = providerName;
	$("provider-detail").textContent = "ai-gateway-do-spend-gate routes to the selected model. Reported token counts determine the ledger charge.";
	$("footer").textContent = "Independent technical demo · Ledger tracks published inference rates, not the Cloudflare invoice.";
	$("message").textContent = "Unlock the live lab with your operator key.";
	showGateFlow("ready", "Ready", "Send a message to follow its path.");
}

function authHeaders() {
	if (guestLab) return { Authorization: `Bearer ${account}` };
	if (realLab) return { Authorization: `Bearer ${operatorKey}` };
	return {};
}

function updateControls(busy) {
	$("new-account").disabled = busy;
	$("sign-out").disabled = busy;
	$("unlock-button").disabled = busy;
	$("operator-key").disabled = busy;
	for (const control of [$("burst"), $("refresh"), $("model"), $("chat-prompt"), $("new-chat"), $("infer"), ...scenarios]) {
		control.disabled = busy || !account;
	}
	$("replay").disabled = busy || !account || !last;
}

function showLedger(ledger) {
	for (const field of ["cap", "available", "settled", "reserved", "held"]) {
		$(field).textContent = (realLab ? balanceAmount : dollars)(ledger[field]);
	}
	$("settled-bar").style.width = `${(100 * ledger.settled) / ledger.cap}%`;
	$("reserved-bar").style.width = `${(100 * ledger.reserved) / ledger.cap}%`;
}

async function refresh() {
	const version = ++refreshVersion;
	const response = await fetch(`${api}/account`, {
		headers: authHeaders(),
	});
	if (signedInLab && response.status === 401) window.location.replace("/login");
	if (realLab && response.status === 401) throw new Error("That operator key was not accepted.");
	if (!response.ok) throw new Error("Could not read your ledger.");
	const data = await response.json();
	const ledger = guestLab ? data : data.ledger;
	if (realLab) {
		models = data.models;
		if (!account) configureChat(data.chat);
	}
	if (signedInLab) {
		account = data.email;
		$("trial-email").textContent = account;
	}
	if (data.accountRef) {
		$("events-query").value = `event = "trial_spend_decision" AND account_ref = "${data.accountRef}"`;
		$("instance-name").value = data.accountRef;
		$("dashboard-tools").hidden = false;
	}
	if (version === refreshVersion) showLedger(ledger);
	return ledger;
}

function addResult(status, detail) {
	const row = document.createElement("li");
	const tag = document.createElement("span");
	const text = document.createElement("span");
	tag.className = "tag";
	tag.dataset.kind = status;
	tag.textContent = status;
	text.textContent = detail;
	row.append(tag, text);
	$("activity").prepend(row);
	if ($("activity").children.length > 12) $("activity").lastElementChild.remove();
}

function describeCharge({ charge, maximum, status, state }) {
	if (realLab && (status ?? state) === "held") return ` · ${requestCost(maximum)} held`;
	if (typeof charge !== "number") return "";
	const charged = ` · ${requestCost(charge)} charged`;
	if (maximum > charge) {
		return ` · ${requestCost(maximum)} reserved${charged} · ${requestCost(maximum - charge)} released`;
	}
	return charged;
}

function operationName(operation) {
	if (realLab && operation === "glm") return "Previous GLM model (retired)";
	return models.find(({ key }) => key === operation)?.id ?? operation;
}

function showHistory(ledger) {
	for (const attempt of [...ledger.attempts].reverse()) {
		addResult(messages[attempt.state], `${operationName(attempt.operation)} / ${attempt.id.slice(0, 8)}${describeCharge(attempt)}`);
	}
}

function showSelectedModelPricing() {
	const model = models.find(({ key }) => key === $("model").value);
	showModelPricing(model);
}

async function unlockLab() {
	operatorKey = $("operator-key").value.trim();
	let ledger;
	try {
		ledger = await refresh();
	} catch (error) {
		operatorKey = null;
		throw error;
	}
	$("operator-key").value = "";
	account = "operator";
	$("model").replaceChildren(...models.map(({ key, id }) => new Option(id, key)));
	showSelectedModelPricing();
	showHistory(ledger);
	$("unlock-lab").hidden = true;
	$("live-controls").hidden = false;
	$("trial-session").hidden = false;
	$("message").textContent = "Live ledger loaded. Send a message to see its usage and charge.";
}

async function createAccount() {
	const response = await fetch("/api/demo/accounts", { method: "POST" });
	if (!response.ok) throw new Error("Could not open a demo account.");
	const data = await response.json();
	refreshVersion++;
	account = data.token;
	localStorage.setItem(storageKey, account);
	last = null;
	$("activity").replaceChildren();
	resetGateFlow();
	showLedger(data.ledger);
	$("message").textContent = "New account. Try the race to see the cap enforced.";
}

async function runOne(operation, id, replaying, chat) {
	const headers = authHeaders();
	const response = realLab && replaying
		? await fetch(`${api}/attempt/${encodeURIComponent(id)}`, { headers })
		: await fetch(`${api}/run/${operation}`, {
			method: "POST",
			headers: { ...headers, "Idempotency-Key": id, ...(chat && { "Content-Type": "application/json" }) },
			body: chat ? JSON.stringify({ messages: chat }) : undefined,
		});
	const result = await response.json();
	const explanation = result.status === "insufficient_credits" ? " · insufficient credit" : "";
	const replay = result.replayed ? " · existing attempt" : "";
	const name = operationName(result.operation ?? operation) ?? "Live request";
	addResult(messages[result.status] ?? "Error", `${name} / ${id.slice(0, 8)}${describeCharge(result)}${explanation}${replay}`);
	return result;
}

async function runScenarios(operation, count, priorId, chat) {
	const requests = Array.from({ length: count }, () => ({
		id: priorId ?? crypto.randomUUID(),
		operation,
	}));
	if (!priorId) {
		last = requests[0];
		if (realLab) {
			try {
				sessionStorage.setItem(attemptStorageKey, last.id);
			} catch {
				// The current page can still check the attempt without session storage.
			}
		}
	}
	if (priorId && realLab) {
		$("message").textContent = "Checking the last attempt…";
	} else {
		$("message").textContent = count > 1 ? `Sending ${count} requests together…` : "Sending request…";
	}
	const checks = priorId ? "The Worker looks up the same request key." : "The Worker asks the ledger which requests can run.";
	showGateFlow("checking", "Checking", checks);
	const motion = !matchMedia("(prefers-reduced-motion: reduce)").matches;
	const pause = (ms) => motion ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
	const checking = priorId && realLab ? Promise.resolve() : pause(610);
	const pending = requests.map(({ operation, id }) => runOne(operation, id, Boolean(priorId), chat));
	const all = Promise.allSettled(pending);
	let reservationDisplay;
	function showReservation(total) {
		showGateFlow(
			"reserved", "Reserved",
			`The ledger set aside ${requestCost(total)}. Only approved requests can reach ${providerName}.`,
			"allowed",
		);
		reservationDisplay = pause(500);
	}
	// Observe only this run's reservations, and never let a late read overwrite its outcome.
	let finished = false;
	const early = priorId ? undefined : setTimeout(() => {
		void Promise.all([refresh(), checking]).then(([ledger]) => {
			if (finished) return;
			const reserved = ledger.attempts.filter((attempt) =>
				attempt.state === "reserved" && requests.some(({ id }) => id === attempt.id),
			);
			if (reserved.length === 0) return;
			const total = reserved.reduce((amount, attempt) => amount + attempt.maximum, 0);
			showReservation(total);
		}).catch(() => {});
	}, 190);
	try {
		const [completed] = await Promise.all([all, checking]);
		const results = completed.map((result) =>
			result.status === "fulfilled" ? result.value : { status: "unknown" },
		);
		finished = true;
		// Fast calls may settle before the snapshot; their confirmed maximum still shows the reservation.
		if (motion && !reservationDisplay && !priorId) {
			const admitted = results.filter(({ status, replayed }) => !replayed && (status === "settled" || status === "held"));
			const total = admitted.reduce((amount, { maximum }) => amount + maximum, 0);
			if (total > 0) showReservation(total);
		}
		await reservationDisplay;
		showGateOutcome(results, requestCost, providerName);
		if (chat) showChatResult(operationName(operation), chat.at(-1), results[0]);
		const ledger = await refresh();
		const available = (realLab ? balanceAmount : dollars)(ledger.available);
		const settled = results.filter((result) => result.status === "settled").length;
		const denied = results.filter((result) => result.status === "insufficient_credits").length;
		if (count > 1) {
			$("message").textContent = `${settled} settled · ${denied} denied for insufficient credit · ${results.length - settled - denied} other · ${available} left`;
		} else {
			const status = messages[results[0].status] ?? "Error";
			$("message").textContent = `${status} · ${available} left`;
		}
	} finally {
		clearTimeout(early);
	}
}

async function act(task) {
	updateControls(true);
	try {
		await task();
	} catch (error) {
		$("message").textContent = error instanceof Error ? error.message : "Request failed.";
	} finally {
		updateControls(false);
	}
}

$("new-account").addEventListener("click", () => void act(createAccount));
$("sign-out").addEventListener("click", () => void act(async () => {
	if (realLab) {
		window.location.reload();
		return;
	}
	const response = await fetch("/auth/logout", { method: "POST" });
	if (!response.ok) throw new Error("Could not sign out. Try again.");
	window.location.assign("/login");
}));
$("refresh").addEventListener("click", () => void act(refresh));
$("burst").addEventListener("click", () => void act(() => runScenarios("exact", 8)));
$("unlock-lab").addEventListener("submit", (event) => {
	event.preventDefault();
	void act(unlockLab);
});
$("model").addEventListener("change", showSelectedModelPricing);
$("live-controls").addEventListener("submit", (event) => {
	event.preventDefault();
	const field = $("chat-prompt");
	const prompt = field.value.trim();
	if (!prompt) {
		field.focus();
		return;
	}
	const chat = startChatTurn(prompt);
	field.value = "";
	void act(() => runScenarios($("model").value, 1, undefined, chat)).then(() => field.focus());
});
$("new-chat").addEventListener("click", () => {
	clearChat();
	showGateFlow("ready", "Ready", "Send a message to follow its path.");
	$("message").textContent = "New conversation. The ledger balance is unchanged.";
	$("chat-prompt").focus();
});
$("replay").addEventListener("click", () => {
	if (last) void act(() => runScenarios(last.operation, 1, last.id));
});
for (const control of scenarios) {
	control.addEventListener("click", () => void act(() => runScenarios(control.dataset.scenario, 1)));
}
for (const control of document.querySelectorAll("[data-copy]")) {
	control.addEventListener("click", async () => {
		const input = $(control.dataset.copy);
		try {
			await navigator.clipboard.writeText(input.value);
			$("dashboard-message").textContent = "Copied to clipboard.";
		} catch {
			input.focus();
			input.select();
			$("dashboard-message").textContent = "Text selected. Use your device’s copy command.";
		}
	});
}

void act(async () => {
	if (realLab) return;
	if (guestLab && !account) {
		await createAccount();
		return;
	}
	try {
		const ledger = await refresh();
		showHistory(ledger);
		$("message").textContent = "Account loaded. Try the race to see the cap enforced.";
	} catch {
		$("message").textContent = signedInLab
			? "This account could not be loaded. Try signing in again."
			: "This account could not be loaded. Refresh or open a new demo account.";
	}
});
