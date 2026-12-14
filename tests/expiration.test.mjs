import test from 'node:test';
import assert from 'node:assert/strict';
import {
	EXPIRATION_PRESETS,
	DEFAULT_EXPIRATION_PRESETS,
	normalizeDefaultExpirationPreset,
	resolveDefaultExpirationTimestamp,
	loadDefaultExpirationSetting,
	saveDefaultExpirationSetting,
	isPresentationExpired,
	resolveExpirationSelection,
	resolveExpirationFormData,
	parseSkillExpiresAt,
	formatUtcDateInputValue,
	formatExpirationDisplay,
} from '../src/lib/presentation-expiration.ts';
import { saveBrandingSettings } from '../src/lib/branding.ts';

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

test('DEFAULT_EXPIRATION_PRESETS excludes custom and starts with none', () => {
	assert.deepEqual(
		DEFAULT_EXPIRATION_PRESETS.map((p) => p.value),
		['none', '24h', '7d', '30d', '90d']
	);
});

test('normalizeDefaultExpirationPreset validates presets and rejects custom or unknown values', () => {
	assert.equal(normalizeDefaultExpirationPreset(null), 'none');
	assert.equal(normalizeDefaultExpirationPreset(undefined), 'none');
	assert.equal(normalizeDefaultExpirationPreset('   '), 'none');
	assert.equal(normalizeDefaultExpirationPreset('none'), 'none');
	assert.equal(normalizeDefaultExpirationPreset('24h'), '24h');
	assert.equal(normalizeDefaultExpirationPreset(' 7d '), '7d');
	assert.equal(normalizeDefaultExpirationPreset('30d'), '30d');
	assert.equal(normalizeDefaultExpirationPreset('90d'), '90d');
	assert.equal(normalizeDefaultExpirationPreset('custom'), null);
	assert.equal(normalizeDefaultExpirationPreset('1y'), null);
	assert.equal(normalizeDefaultExpirationPreset(123), null);
});

test('resolveDefaultExpirationTimestamp and resolveExpirationSelection honor site-wide defaultPreset', () => {
	const now = new Date('2026-06-01T12:00:00.000Z');
	assert.equal(resolveDefaultExpirationTimestamp('none', now), null);
	assert.equal(resolveDefaultExpirationTimestamp('24h', now), '2026-06-02T12:00:00.000Z');
	assert.equal(resolveDefaultExpirationTimestamp('7d', now), '2026-06-08T12:00:00.000Z');
	assert.equal(resolveDefaultExpirationTimestamp('30d', now), '2026-07-01T12:00:00.000Z');
	assert.equal(resolveDefaultExpirationTimestamp('90d', now), '2026-08-30T12:00:00.000Z');

	// Omitted preset uses defaultPreset
	assert.deepEqual(
		resolveExpirationSelection({ preset: undefined, defaultPreset: '30d' }, now),
		{ ok: true, expiresAt: '2026-07-01T12:00:00.000Z' }
	);
	assert.deepEqual(
		resolveExpirationFormData(new FormData(), now, '7d'),
		{ ok: true, expiresAt: '2026-06-08T12:00:00.000Z' }
	);

	// Explicit 'none' overrides non-none defaultPreset
	const explicitNone = new FormData();
	explicitNone.set('expiration_preset', 'none');
	assert.deepEqual(resolveExpirationFormData(explicitNone, now, '30d'), {
		ok: true,
		expiresAt: null,
	});
});

test('loadDefaultExpirationSetting and saveDefaultExpirationSetting preserve branding and handle errors safely', async () => {
	assert.equal(await loadDefaultExpirationSetting(undefined), 'none');

	const failingDb = {
		prepare() {
			throw new Error('no such column: default_expiration');
		},
	};
	assert.equal(await loadDefaultExpirationSetting(failingDb), 'none');

	let storedRow = null;
	const db = {
		prepare(sql) {
			if (/SELECT default_expiration FROM settings WHERE id = 1/i.test(sql)) {
				return {
					async first() {
						return storedRow ? { default_expiration: storedRow.default_expiration ?? null } : null;
					},
				};
			}
			if (/SELECT \* FROM settings WHERE id = 1/i.test(sql)) {
				return {
					async first() {
						return storedRow ? { ...storedRow } : null;
					},
				};
			}
			if (/INSERT INTO settings \(\s*id,\s*default_expiration,\s*updated_at/is.test(sql)) {
				return {
					bind(defaultExpiration, updatedAt) {
						return {
							async run() {
								storedRow = {
									...(storedRow ?? { id: 1 }),
									default_expiration: defaultExpiration,
									updated_at: updatedAt,
								};
							},
						};
					},
				};
			}
			if (/INSERT INTO settings/i.test(sql)) {
				return {
					bind(
						appName,
						orgName,
						orgUrl,
						logoUrl,
						faviconUrl,
						heroTitle,
						heroSubtitle,
						publicContentBaseUrl,
						updatedAt
					) {
						return {
							async run() {
								storedRow = {
									...(storedRow ?? { id: 1 }),
									app_name: appName,
									org_name: orgName,
									org_url: orgUrl,
									logo_url: logoUrl,
									favicon_url: faviconUrl,
									hero_title: heroTitle,
									hero_subtitle: heroSubtitle,
									public_content_base_url: publicContentBaseUrl,
									updated_at: updatedAt,
								};
							},
						};
					},
				};
			}
			throw new Error(`Unexpected SQL: ${sql}`);
		},
	};

	// Empty settings table defaults to 'none'
	assert.equal(await loadDefaultExpirationSetting(db), 'none');

	// Invalid preset rejected
	const bad = await saveDefaultExpirationSetting(db, 'custom');
	assert.equal(bad.ok, false);
	const bad2 = await saveDefaultExpirationSetting(db, '1y');
	assert.equal(bad2.ok, false);

	// Save branding first, then save default expiration, then update branding again
	const brandingForm = new FormData();
	brandingForm.set('app_name', 'Acme Decks');
	const brandingRes = await saveBrandingSettings(db, undefined, brandingForm);
	assert.equal(brandingRes.ok, true);

	const save30d = await saveDefaultExpirationSetting(db, '30d');
	assert.deepEqual(save30d, { ok: true, defaultExpiration: '30d' });
	assert.equal(await loadDefaultExpirationSetting(db), '30d');
	assert.equal(storedRow.app_name, 'Acme Decks');

	// Subsequent branding save preserves default_expiration
	const brandingForm2 = new FormData();
	brandingForm2.set('app_name', 'Acme Decks v2');
	const brandingRes2 = await saveBrandingSettings(db, undefined, brandingForm2);
	assert.equal(brandingRes2.ok, true);
	assert.equal(await loadDefaultExpirationSetting(db), '30d');
	assert.equal(storedRow.app_name, 'Acme Decks v2');

	// Saving 'none' stores null in D1 and loads back as 'none'
	const saveNone = await saveDefaultExpirationSetting(db, 'none');
	assert.deepEqual(saveNone, { ok: true, defaultExpiration: 'none' });
	assert.equal(storedRow.default_expiration, null);
	assert.equal(await loadDefaultExpirationSetting(db), 'none');

	// Invalid value in D1 falls back to 'none'
	storedRow.default_expiration = 'corrupted';
	assert.equal(await loadDefaultExpirationSetting(db), 'none');
});
