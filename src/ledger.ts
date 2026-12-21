import { DurableObject } from "cloudflare:workers";
import { TRIAL_CAP } from "./money.ts";

const MAX_IN_FLIGHT = 8;
const ACTIVE_WINDOW_MS = 60_000;

type Totals = { settled: number; reserved: number; frozen: number };
type AttemptRow = {
	id: string;
	operation: string;
	request_fingerprint: string | null;
	maximum: number;
	charge: number | null;
	state: "reserved" | "held" | "settled";
	started_at: number;
};

function displayAttempt(row: AttemptRow, activeSince: number) {
	return {
		id: row.id,
		operation: row.operation,
		maximum: row.maximum,
		charge: row.charge,
		state: row.state === "reserved" && row.started_at <= activeSince ? "held" : row.state,
	};
}

export class TrialLedger extends DurableObject<unknown> {
	constructor(ctx: DurableObjectState, env: unknown) {
		super(ctx, env);
		// Schema initialization has no asynchronous work. The object is the sole writer.
		this.sql.exec(`
			CREATE TABLE IF NOT EXISTS totals (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				settled INTEGER NOT NULL DEFAULT 0 CHECK (settled >= 0),
				reserved INTEGER NOT NULL DEFAULT 0 CHECK (reserved >= 0),
				frozen INTEGER NOT NULL DEFAULT 0 CHECK (frozen IN (0, 1)),
				CHECK (settled + reserved <= ${TRIAL_CAP})
			) STRICT;
			CREATE TABLE IF NOT EXISTS attempts (
				id TEXT PRIMARY KEY,
				operation TEXT NOT NULL,
				request_fingerprint TEXT,
				maximum INTEGER NOT NULL CHECK (maximum > 0),
				charge INTEGER CHECK (charge BETWEEN 0 AND maximum),
				state TEXT NOT NULL CHECK (state IN ('reserved','held','settled')),
				started_at INTEGER NOT NULL
			) STRICT;
			CREATE INDEX IF NOT EXISTS attempts_recent ON attempts (started_at DESC);
			CREATE INDEX IF NOT EXISTS attempts_active ON attempts (started_at)
				WHERE state = 'reserved';
			CREATE TABLE IF NOT EXISTS demo_identity (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				code_hash TEXT,
				code_expires INTEGER NOT NULL,
				tries INTEGER NOT NULL DEFAULT 0,
				login_hash TEXT
			) STRICT;
			CREATE TABLE IF NOT EXISTS demo_sessions (
				token_hash TEXT PRIMARY KEY,
				expires_at INTEGER NOT NULL
			) STRICT;
		`);
		const attemptColumns = this.sql.exec<{ name: string }>("PRAGMA table_info(attempts)").toArray();
		if (!attemptColumns.some(({ name }) => name === "request_fingerprint")) {
			this.sql.exec("ALTER TABLE attempts ADD COLUMN request_fingerprint TEXT");
		}
	}

	private get sql() {
		return this.ctx.storage.sql;
	}

	private totals(guest: boolean) {
		// An instance ID is a guest bearer capability only for ledgers without a signup identity.
		return this.sql.exec<Totals>(
			`SELECT settled, reserved, frozen FROM totals
			 WHERE id = 1 AND (? = 0 OR NOT EXISTS (SELECT 1 FROM demo_identity))`,
			guest ? 1 : 0,
		).toArray()[0];
	}

	private attempt(id: string) {
		return this.sql.exec<AttemptRow>("SELECT * FROM attempts WHERE id = ?", id).toArray()[0];
	}

	private active(activeSince: number) {
		return this.sql.exec<{ count: number; amount: number }>(
			`SELECT count(*) AS count, coalesce(sum(maximum), 0) AS amount
			 FROM attempts WHERE state = 'reserved' AND started_at > ?`,
			activeSince,
		).one();
	}

	initialize() {
		this.sql.exec("INSERT OR IGNORE INTO totals (id) VALUES (1)");
	}

	stageSignup(codeHash: string, expiresAt: number) {
		this.sql.exec("INSERT INTO demo_identity (id, code_hash, code_expires) VALUES (1, ?, ?)", codeHash, expiresAt);
	}

	activateSignup(codeHash: string, loginHash: string, sessionHash: string, sessionExpiresAt: number) {
		return this.ctx.storage.transactionSync(() => {
			const consumed = this.sql.exec(
				`UPDATE demo_identity SET code_hash = NULL, login_hash = ?
				 WHERE id = 1 AND code_hash = ? AND code_expires > ? AND tries < 5 RETURNING id`,
				loginHash, codeHash, Date.now(),
			).toArray();
			if (!consumed.length) {
				this.sql.exec("UPDATE demo_identity SET tries = tries + 1 WHERE code_hash IS NOT NULL AND tries < 5");
				return false;
			}
			this.initialize();
			this.addDemoSession(sessionHash, sessionExpiresAt);
			return true;
		});
	}

	loginDemo(loginHash: string, sessionHash: string, expiresAt: number) {
		return this.ctx.storage.transactionSync(() => {
			const valid = this.sql.exec("SELECT id FROM demo_identity WHERE id = 1 AND login_hash = ?", loginHash)
				.toArray().length > 0;
			if (!valid) return false;
			this.addDemoSession(sessionHash, expiresAt);
			return true;
		});
	}

	private addDemoSession(sessionHash: string, expiresAt: number) {
		this.sql.exec("DELETE FROM demo_sessions WHERE expires_at <= ?", Date.now());
		this.sql.exec("INSERT INTO demo_sessions (token_hash, expires_at) VALUES (?, ?)", sessionHash, expiresAt);
	}

	hasDemoSession(sessionHash: string) {
		return this.sql.exec("SELECT 1 FROM demo_sessions WHERE token_hash = ? AND expires_at > ?", sessionHash, Date.now())
			.toArray().length > 0;
	}

	endDemoSession(sessionHash: string) {
		this.sql.exec("DELETE FROM demo_sessions WHERE token_hash = ?", sessionHash);
	}

	snapshot(guest = false) {
		const totals = this.totals(guest);
		if (!totals) return null;

		const activeSince = Date.now() - ACTIVE_WINDOW_MS;
		const active = this.active(activeSince);
		return {
			cap: TRIAL_CAP,
			settled: totals.settled,
			reserved: totals.reserved,
			held: totals.reserved - active.amount,
			available: TRIAL_CAP - totals.settled - totals.reserved,
			inFlight: active.count,
			frozen: Boolean(totals.frozen),
			attempts: this.sql.exec<AttemptRow>(
				"SELECT * FROM attempts ORDER BY started_at DESC, rowid DESC LIMIT 12",
			).toArray().map((attempt) => displayAttempt(attempt, activeSince)),
		};
	}

	readAttempt(id: string) {
		const prior = this.attempt(id);
		return prior ? displayAttempt(prior, Date.now() - ACTIVE_WINDOW_MS) : null;
	}

	reserve(id: string, operation: string, maximum: number, guest = false, fingerprint: string | null = null) {
		if (!Number.isSafeInteger(maximum) || maximum <= 0) throw new Error("Invalid reservation");

		return this.ctx.storage.transactionSync(() => {
			const totals = this.totals(guest);
			if (!totals) return { status: "account_not_found" } as const;

			const now = Date.now();
			const activeSince = now - ACTIVE_WINDOW_MS;
			const prior = this.attempt(id);
			if (prior) {
				if (prior.operation !== operation || prior.request_fingerprint !== fingerprint) {
					return { status: "idempotency_conflict" } as const;
				}
				return { status: "replay", attempt: displayAttempt(prior, activeSince) } as const;
			}
			if (totals.frozen) return { status: "ledger_frozen" } as const;
			if (maximum > TRIAL_CAP - totals.settled - totals.reserved) {
				return { status: "insufficient_credits" } as const;
			}
			if (this.active(activeSince).count >= MAX_IN_FLIGHT) {
				return { status: "too_many_in_flight" } as const;
			}

			this.sql.exec(
				`INSERT INTO attempts (id, operation, maximum, state, started_at, request_fingerprint)
				 VALUES (?, ?, ?, 'reserved', ?, ?)`,
				id, operation, maximum, now, fingerprint,
			);
			this.sql.exec("UPDATE totals SET reserved = reserved + ? WHERE id = 1", maximum);
			return { status: "admitted" } as const;
		});
	}

	settle(id: string, charge: number) {
		return this.ctx.storage.transactionSync(() => {
			const attempt = this.attempt(id);
			if (!attempt) return "unknown_attempt" as const;
			if (attempt.state === "settled") {
				return charge === attempt.charge ? "settled" : "conflicting_settlement";
			}
			if (!Number.isSafeInteger(charge) || charge < 0 || charge > attempt.maximum) {
				return "outside_reservation" as const;
			}
			this.sql.exec("UPDATE attempts SET state = 'settled', charge = ? WHERE id = ?", charge, id);
			this.sql.exec(
				"UPDATE totals SET reserved = reserved - ?, settled = settled + ? WHERE id = 1",
				attempt.maximum, charge,
			);
			return "settled" as const;
		});
	}

	hold(id: string, freeze = false) {
		this.ctx.storage.transactionSync(() => {
			this.sql.exec("UPDATE attempts SET state = 'held' WHERE id = ? AND state = 'reserved'", id);
			if (freeze) this.sql.exec("UPDATE totals SET frozen = 1 WHERE id = 1");
		});
	}
}

export type LedgerSnapshot = NonNullable<ReturnType<TrialLedger["snapshot"]>>;
