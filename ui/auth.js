const $ = (id) => document.getElementById(id);
const loggingIn = window.location.pathname.startsWith("/login");
const verification = $("register-form");
let email = "";

$("identity").hidden = false;
$("register-options").hidden = loggingIn;
$("login-form").hidden = !loggingIn;
$(loggingIn ? "login-link" : "register-link").setAttribute("aria-current", "page");
if (loggingIn) {
	document.title = "Log in — Spend Gate Lab";
	$("identity-title").textContent = "Your trial ledger.";
}

async function submit(path, data) {
	const response = await fetch(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(data),
	});
	if (response.status === 429) throw new Error("Too many attempts. Try again in a minute.");
	if (response.status === 401) {
		throw new Error(loggingIn
			? "That address and key did not match. Check the values from signup."
			: "That code is incorrect, expired, or used. You can request a new demo code.");
	}
	if (!response.ok) throw new Error("The demo could not complete this request. Try again.");
	return response.json();
}

async function act(task) {
	const buttons = [...$("identity").querySelectorAll("button")];
	for (const button of buttons) button.disabled = true;
	$("auth-message").textContent = "";
	try {
		await task();
	} catch (error) {
		$("auth-message").textContent = error instanceof Error ? error.message : "Request failed.";
	} finally {
		for (const button of buttons) button.disabled = false;
	}
}

$("get-code").addEventListener("click", () => void act(async () => {
	const result = await submit("/auth/get-email-verification-code");
	email = result.email;
	$("issued-email").textContent = email;
	$("issued-code").textContent = result.code;
	$("get-code").textContent = "Get a new demo code";
	verification.reset();
	verification.hidden = false;
	$("verification-code").focus();
	$("auth-message").textContent = "The demo code is ready and expires in five minutes.";
}));

verification.addEventListener("submit", (event) => {
	event.preventDefault();
	void act(async () => {
		const result = await submit("/auth/signup", { email, code: $("verification-code").value });
		verification.reset();
		$("register-options").hidden = true;
		$("account-email").textContent = result.email;
		$("account-key").textContent = result.loginKey;
		$("signup-result").hidden = false;
		$("signup-result").querySelector("a").focus();
	});
});

$("login-form").addEventListener("submit", (event) => {
	event.preventDefault();
	void act(async () => {
		await submit("/auth/login", { email: $("login-email").value, loginKey: $("login-key").value });
		window.location.assign("/lab");
	});
});
