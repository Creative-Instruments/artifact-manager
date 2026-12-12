import test from 'node:test';
import assert from 'node:assert/strict';
import {
	EXPIRATION_PRESETS,
	isPresentationExpired,
	resolveExpirationSelection,
	resolveExpirationFormData,
	parseSkillExpiresAt,
	formatUtcDateInputValue,
	formatExpirationDisplay,
} from '../src/lib/presentation-expiration.ts';

test('EXPIRATION_PRESETS includes none, 24h, 7d, 30d, 90d, and custom in order', () => {
	assert.deepEqual(
		EXPIRATION_PRESETS.map((p) => p.value),
		['none', '24h', '7d', '30d', '90d', 'custom']
	);
});

test('resolveExpirationSelection defaults to none and computes exact durations for presets', () => {
	const now = new Date('2026-06-01T12:00:00.000Z');

	assert.deepEqual(resolveExpirationSelection({ preset: undefined }, now), {
		ok: true,
		expiresAt: null,
	});
	assert.deepEqual(resolveExpirationSelection({ preset: '' }, now), {
		ok: true,
		expiresAt: null,
	});
	assert.deepEqual(resolveExpirationSelection({ preset: 'none' }, now), {
		ok: true,
		expiresAt: null,
	});
	assert.deepEqual(resolveExpirationSelection({ preset: '24h' }, now), {
		ok: true,
		expiresAt: '2026-06-02T12:00:00.000Z',
	});
	assert.deepEqual(resolveExpirationSelection({ preset: '7d' }, now), {
		ok: true,
		expiresAt: '2026-06-08T12:00:00.000Z',
	});
	assert.deepEqual(resolveExpirationSelection({ preset: '30d' }, now), {
		ok: true,
		expiresAt: '2026-07-01T12:00:00.000Z',
	});
	assert.deepEqual(resolveExpirationSelection({ preset: '90d' }, now), {
		ok: true,
		expiresAt: '2026-08-30T12:00:00.000Z',
	});
});

test('resolveExpirationSelection handles custom calendar dates with timezone offsets and validation', () => {
	const now = new Date('2026-06-01T12:00:00.000Z');

	// UTC (offset 0)
	assert.deepEqual(
		resolveExpirationSelection({ preset: 'custom', customDate: '2026-12-31', tzOffsetMinutes: 0 }, now),
		{ ok: true, expiresAt: '2026-12-31T23:59:59.999Z' }
	);

	// UTC-5 (getTimezoneOffset() === 300): local 23:59:59.999 is +5h in UTC
	assert.deepEqual(
		resolveExpirationSelection({ preset: 'custom', customDate: '2026-12-31', tzOffsetMinutes: 300 }, now),
		{ ok: true, expiresAt: '2027-01-01T04:59:59.999Z' }
	);

	// UTC+9 (getTimezoneOffset() === -540): local 23:59:59.999 is -9h in UTC
	assert.deepEqual(
		resolveExpirationSelection({ preset: 'custom', customDate: '2026-12-31', tzOffsetMinutes: -540 }, now),
		{ ok: true, expiresAt: '2026-12-31T14:59:59.999Z' }
	);

	// Out-of-range tzOffset falls back to 0 (UTC)
	assert.deepEqual(
		resolveExpirationSelection({ preset: 'custom', customDate: '2026-12-31', tzOffsetMinutes: 9999 }, now),
		{ ok: true, expiresAt: '2026-12-31T23:59:59.999Z' }
	);

	// Missing date
	const missing = resolveExpirationSelection({ preset: 'custom', customDate: '' }, now);
	assert.equal(missing.ok, false);

	// Bad format
	const badFmt = resolveExpirationSelection({ preset: 'custom', customDate: '12/31/2026' }, now);
	assert.equal(badFmt.ok, false);

	// Invalid calendar date (Feb 31 must not roll over to March)
	const invalidCal = resolveExpirationSelection({ preset: 'custom', customDate: '2026-02-31' }, now);
	assert.equal(invalidCal.ok, false);

	// Past date
	const past = resolveExpirationSelection({ preset: 'custom', customDate: '2026-05-31', tzOffsetMinutes: 0 }, now);
	assert.equal(past.ok, false);

	// Unknown preset
	const unknown = resolveExpirationSelection({ preset: '1y' }, now);
	assert.equal(unknown.ok, false);
});

test('isPresentationExpired handles null, future, exact boundary, past, and malformed dates (fail closed)', () => {
	const now = new Date('2026-06-01T12:00:00.000Z');
	assert.equal(isPresentationExpired(null, now), false);
	assert.equal(isPresentationExpired(undefined, now), false);
	assert.equal(isPresentationExpired('   ', now), false);
	assert.equal(isPresentationExpired('2026-06-01T12:00:00.001Z', now), false);
	assert.equal(isPresentationExpired('2026-06-01T12:00:00.000Z', now), true);
	assert.equal(isPresentationExpired('2026-05-01T00:00:00.000Z', now), true);
	assert.equal(isPresentationExpired('not-a-date', now), true);
});

test('parseSkillExpiresAt validates optional, null, YYYY-MM-DD, and ISO-8601 values', () => {
	const now = new Date('2026-06-01T12:00:00.000Z');

	assert.deepEqual(parseSkillExpiresAt(undefined, now), {
		ok: true,
		provided: false,
		expiresAt: null,
	});
	assert.deepEqual(parseSkillExpiresAt(null, now), {
		ok: true,
		provided: true,
		expiresAt: null,
	});
	assert.deepEqual(parseSkillExpiresAt('', now), {
		ok: true,
		provided: true,
		expiresAt: null,
	});
	assert.deepEqual(parseSkillExpiresAt('2026-12-31', now), {
		ok: true,
		provided: true,
		expiresAt: '2026-12-31T23:59:59.999Z',
	});
	assert.deepEqual(parseSkillExpiresAt('2026-07-15T18:30:00+02:00', now), {
		ok: true,
		provided: true,
		expiresAt: '2026-07-15T16:30:00.000Z',
	});

	assert.equal(parseSkillExpiresAt('2026-05-01', now).ok, false);
	assert.equal(parseSkillExpiresAt('2026-05-01T00:00:00Z', now).ok, false);
	assert.equal(parseSkillExpiresAt(12345, now).ok, false);
});

test('resolveExpirationFormData and formatting helpers work end-to-end', () => {
	const now = new Date('2026-06-01T12:00:00.000Z');
	const fd = new FormData();
	fd.set('expiration_preset', '7d');
	assert.deepEqual(resolveExpirationFormData(fd, now), {
		ok: true,
		expiresAt: '2026-06-08T12:00:00.000Z',
	});

	assert.equal(formatUtcDateInputValue('2026-12-31T23:59:59.999Z'), '2026-12-31');
	assert.equal(formatUtcDateInputValue(null), '');
	assert.equal(formatExpirationDisplay(null), 'None');
	assert.match(formatExpirationDisplay('2026-12-31T12:00:00.000Z'), /Dec 31, 2026/);
});
