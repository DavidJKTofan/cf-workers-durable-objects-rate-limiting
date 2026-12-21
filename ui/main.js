const page = window.location.pathname.replace(/\/$/, "");

if (page === "/register" || page === "/login") {
	void import("./auth.js");
} else {
	void import("./app.js");
}
