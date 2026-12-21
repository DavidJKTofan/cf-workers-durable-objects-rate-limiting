export function json(value: object, status = 200) {
	return Response.json(value, {
		status,
		headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
	});
}

export function isSameOrigin(request: Request) {
	return request.headers.get("Origin") === new URL(request.url).origin;
}

export async function sha256Hex(value: string) {
	const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function matchesOperatorToken(secret: string | undefined, authorization: string | null) {
	if (!secret || secret.length < 32 || !authorization || authorization.length > 512) return false;
	const encoder = new TextEncoder();
	const [actual, expected] = await Promise.all([
		crypto.subtle.digest("SHA-256", encoder.encode(authorization)),
		crypto.subtle.digest("SHA-256", encoder.encode(`Bearer ${secret}`)),
	]);
	return crypto.subtle.timingSafeEqual(actual, expected);
}

export async function readSmallJson(request: Request, maxBytes = 1024): Promise<Record<string, unknown> | null> {
	if (!request.body || request.headers.get("Content-Type")?.split(";")[0] !== "application/json") {
		return null;
	}
	const reader = request.body.getReader();
	const body = new Uint8Array(maxBytes);
	let length = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (length + value.byteLength > body.byteLength) {
				await reader.cancel();
				return null;
			}
			body.set(value, length);
			length += value.byteLength;
		}
		const data: unknown = JSON.parse(new TextDecoder().decode(body.subarray(0, length)));
		return data && typeof data === "object" && !Array.isArray(data)
			? data as Record<string, unknown>
			: null;
	} catch {
		return null;
	} finally {
		reader.releaseLock();
	}
}
