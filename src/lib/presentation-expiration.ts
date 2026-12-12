export type ExpirationPreset = 'none' | '24h' | '7d' | '30d' | '90d' | 'custom';

export const EXPIRATION_PRESETS: ReadonlyArray<{ value: ExpirationPreset; label: string }> = [
	{ value: 'none', label: 'None (never expires)' },
	{ value: '24h', label: '24 hours' },
	{ value: '7d', label: '7 days' },
	{ value: '30d', label: '30 days' },
	{ value: '90d', label: '90 days' },
	{ value: 'custom', label: 'Exact date…' },
];

export type ResolveExpirationResult =
	| { ok: true; expiresAt: string | null }
	| { ok: false; error: string };

const PRESET_DURATIONS_MS: Record<Exclude<ExpirationPreset, 'none' | 'custom'>, number> = {
	'24h': 24 * 60 * 60 * 1000,
	'7d': 7 * 24 * 60 * 60 * 1000,
	'30d': 30 * 24 * 60 * 60 * 1000,
	'90d': 90 * 24 * 60 * 60 * 1000,
};

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Returns true if the presentation has a non-empty `expiresAt` timestamp that is
 * unparseable (fail-closed) or has reached/passed `now`.
 */
export function isPresentationExpired(
	expiresAt: string | null | undefined,
	now: Date = new Date()
): boolean {
	if (expiresAt == null) return false;
	const trimmed = expiresAt.trim();
	if (!trimmed) return false;
	const ms = Date.parse(trimmed);
	if (Number.isNaN(ms)) return true;
	return now.getTime() >= ms;
}

function parseTzOffsetMinutes(raw: number | string | null | undefined): number {
	if (raw == null || raw === '') return 0;
	const parsed = typeof raw === 'number' ? raw : Number(String(raw).trim());
	if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) return 0;
	if (parsed < -840 || parsed > 840) return 0;
	return parsed;
}

function resolveCustomDate(
	customDate: string | null | undefined,
	tzOffsetMinutes: number | string | null | undefined,
	now: Date
): ResolveExpirationResult {
	const raw = typeof customDate === 'string' ? customDate.trim() : '';
	const match = DATE_PATTERN.exec(raw);
	if (!match) {
		return { ok: false, error: 'Please select a valid calendar date.' };
	}

	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const check = new Date(Date.UTC(year, month - 1, day));
	if (
		check.getUTCFullYear() !== year ||
		check.getUTCMonth() !== month - 1 ||
		check.getUTCDate() !== day
	) {
		return { ok: false, error: 'Please select a valid calendar date.' };
	}

	const tzOffset = parseTzOffsetMinutes(tzOffsetMinutes);
	const ms = Date.UTC(year, month - 1, day, 23, 59, 59, 999) + tzOffset * 60_000;
	if (ms <= now.getTime()) {
		return {
			ok: false,
			error: 'Expiration date must be in the future. Choose a future date or select None.',
		};
	}

	return { ok: true, expiresAt: new Date(ms).toISOString() };
}

/**
 * Resolves a preset or custom calendar date selection into a UTC ISO-8601 timestamp or `null`.
 */
export function resolveExpirationSelection(
	input: {
		preset: string | null | undefined;
		customDate?: string | null;
		tzOffsetMinutes?: number | string | null;
	},
	now: Date = new Date()
): ResolveExpirationResult {
	const rawPreset = typeof input.preset === 'string' ? input.preset.trim() : '';
	const preset = rawPreset === '' ? 'none' : rawPreset;

	if (preset === 'none') {
		return { ok: true, expiresAt: null };
	}

	if (preset in PRESET_DURATIONS_MS) {
		const durationMs = PRESET_DURATIONS_MS[preset as keyof typeof PRESET_DURATIONS_MS];
		return { ok: true, expiresAt: new Date(now.getTime() + durationMs).toISOString() };
	}

	if (preset === 'custom') {
		return resolveCustomDate(input.customDate, input.tzOffsetMinutes, now);
	}

	return { ok: false, error: 'Invalid expiration option.' };
}

/**
 * Extracts expiration fields from a submitted `FormData` payload and resolves them.
 */
export function resolveExpirationFormData(
	formData: FormData,
	now: Date = new Date()
): ResolveExpirationResult {
	const presetRaw = formData.get('expiration_preset');
	const dateRaw = formData.get('expiration_date');
	const tzRaw = formData.get('tz_offset_minutes');

	return resolveExpirationSelection(
		{
			preset: typeof presetRaw === 'string' ? presetRaw : null,
			customDate: typeof dateRaw === 'string' ? dateRaw : null,
			tzOffsetMinutes: typeof tzRaw === 'string' ? tzRaw : null,
		},
		now
	);
}

/**
 * Validates and normalizes the optional `expiresAt` field on Skill API payloads.
 */
export function parseSkillExpiresAt(
	raw: unknown,
	now: Date = new Date()
): { ok: true; provided: boolean; expiresAt: string | null } | { ok: false; error: string } {
	if (raw === undefined) {
		return { ok: true, provided: false, expiresAt: null };
	}
	if (raw === null) {
		return { ok: true, provided: true, expiresAt: null };
	}
	if (typeof raw !== 'string') {
		return {
			ok: false,
			error: 'expiresAt must be an ISO-8601 timestamp, YYYY-MM-DD date, or null.',
		};
	}

	const trimmed = raw.trim();
	if (!trimmed) {
		return { ok: true, provided: true, expiresAt: null };
	}

	if (DATE_PATTERN.test(trimmed)) {
		const resolved = resolveExpirationSelection(
			{ preset: 'custom', customDate: trimmed, tzOffsetMinutes: 0 },
			now
		);
		if (!resolved.ok) return resolved;
		return { ok: true, provided: true, expiresAt: resolved.expiresAt };
	}

	const ms = Date.parse(trimmed);
	if (Number.isNaN(ms)) {
		return {
			ok: false,
			error: 'expiresAt must be an ISO-8601 timestamp, YYYY-MM-DD date, or null.',
		};
	}
	if (ms <= now.getTime()) {
		return {
			ok: false,
			error: 'expiresAt must be in the future.',
		};
	}

	return { ok: true, provided: true, expiresAt: new Date(ms).toISOString() };
}

/**
 * Returns the UTC `YYYY-MM-DD` portion of an ISO timestamp for `<input type="date">`, or `""`.
 */
export function formatUtcDateInputValue(isoString: string | null | undefined): string {
	if (!isoString) return '';
	const ms = Date.parse(isoString);
	if (Number.isNaN(ms)) return '';
	return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Formats an expiration timestamp for server-rendered admin tables/alerts, or `"None"`.
 */
export function formatExpirationDisplay(isoString: string | null | undefined): string {
	if (!isoString) return 'None';
	try {
		const d = new Date(isoString);
		if (Number.isNaN(d.getTime())) return 'None';
		return d.toLocaleDateString('en-US', {
			month: 'short',
			day: 'numeric',
			year: 'numeric',
		});
	} catch {
		return 'None';
	}
}
