const nanosPerCent = 10_000_000;
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const cents = new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 });

export function dollars(nano) {
	return usd.format(nano / 1_000_000_000);
}

export function balanceAmount(nano) {
	return nano > 0 && nano < nanosPerCent ? "<$0.01" : dollars(nano);
}

export function costAmount(nano) {
	if (nano === 0 || nano >= nanosPerCent) return dollars(nano);
	const fraction = nano / nanosPerCent;
	return fraction < 0.0001 ? "<0.0001¢" : `${cents.format(fraction)}¢`;
}
