import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
	SKILL_API_MAX_DECODED_BYTES_PER_FILE,
	SKILL_API_MAX_FILES,
	SKILL_API_MAX_KEY_BYTES,
	SKILL_API_MAX_REQUEST_BYTES,
	SKILL_API_MAX_TOTAL_DECODED_BYTES,
	preparePresentationFiles,
	writePreparedPresentationFiles,
} from '../src/lib/presentation-r2.ts';
import { verifyPresentationPassword } from '../src/lib/presentation-password.ts';
import {
	handleCreateSkillPresentation,
	handleUpdateSkillPresentation,
} from '../src/lib/skill-presentations-handler.ts';
import {
	parseCreateSkillPresentationBody,
	parseUpdateSkillPresentationBody,
} from '../src/lib/skill-presentations-payload.ts';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const execFileAsync = promisify(execFile);
const TEST_TOKEN = 'test-skill-api-token-0123456789';

async function createSqliteD1() {
	const sqlite = new DatabaseSync(':memory:');
	const migrations = [
		'migrations/0001_init.sql',
		'migrations/0002_search_indexing.sql',
		'migrations/0003_artifact_expiration.sql',
	];
	for (const rel of migrations) {
		sqlite.exec(await readFile(path.join(rootDir, rel), 'utf8'));
	}

	const executedSql = [];
	const db = {
		prepare(sql) {
			const query = sqlite.prepare(sql);
			let bound = [];
			const stmt = {
				bind(...values) {
					bound = values;
					return stmt;
				},
				async first() {
					executedSql.push(sql);
					return query.get(...bound) ?? null;
				},
				async run() {
					executedSql.push(sql);
					const res = query.run(...bound);
					return { success: true, meta: { changes: res.changes } };
				},
			};
			return stmt;
		},
	};

	return { sqlite, db, executedSql };
}

function createMockR2Bucket(initialObjects = {}) {
	const objects = new Map();
	for (const [key, value] of Object.entries(initialObjects)) {
		const bytes = value instanceof Uint8Array ? value : new TextEncoder().encode(String(value));
		objects.set(key, { bytes, httpMetadata: undefined });
	}

	const ops = [];
	const bucket = {
		async list({ prefix = '' } = {}) {
			ops.push({ op: 'list', prefix });
			const matched = [];
			for (const key of objects.keys()) {
				if (key.startsWith(prefix)) {
					matched.push({ key });
				}
			}
			return { objects: matched, truncated: false };
		},
		async put(key, value, options) {
			ops.push({ op: 'put', key });
			const bytes = value instanceof Uint8Array ? new Uint8Array(value) : new TextEncoder().encode(String(value));
			objects.set(key, { bytes, httpMetadata: options?.httpMetadata });
		},
		async delete(key) {
			ops.push({ op: 'delete', key });
			objects.delete(key);
		},
	};

	return { bucket, objects, ops };
}

function makeSkillRequest(method, pathname, body) {
	return new Request(`https://example.com${pathname}`, {
		method,
		headers: {
			Authorization: `Bearer ${TEST_TOKEN}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify(body),
	});
}

function b64(text) {
	return Buffer.from(text, 'utf8').toString('base64');
}

function readText(objects, key) {
	const entry = objects.get(key);
	return entry ? new TextDecoder().decode(entry.bytes) : null;
}

test('PUT with omitted access preserves existing username and password hash in SQLite while updating name, uploaded_at, and R2 files', async () => {
	const { sqlite, db, executedSql } = await createSqliteD1();
	const { bucket, objects } = createMockR2Bucket();
	try {
		const env = { DB: db, BUCKET: bucket, SKILL_API_TOKEN: TEST_TOKEN };

		const createRes = await handleCreateSkillPresentation(
			makeSkillRequest('POST', '/admin/api/v1/skill/presentations', {
				slug: 'client-deck',
				name: 'Original Deck',
				access: {
					mode: 'protected',
					publicUsername: 'client-team',
					visitorPassword: 'StrongPassword123!',
				},
				files: [
					{ path: 'index.html', contentType: 'text/html', data: b64('<h1>v1</h1>') },
					{ path: 'old.txt', contentType: 'text/plain', data: b64('stale') },
				],
			}),
			env
		);
		assert.equal(createRes.status, 201);
		assert.deepEqual(await createRes.json(), {
			ok: true,
			slug: 'client-deck',
			name: 'Original Deck',
			expiresAt: null,
		});

		const beforeRow = sqlite.prepare('SELECT * FROM presentations WHERE slug = ?').get('client-deck');
		assert.equal(beforeRow.username, 'client-team');
		assert.equal(
			await verifyPresentationPassword('StrongPassword123!', beforeRow.password),
			true
		);

		sqlite
			.prepare("UPDATE presentations SET uploaded_at = '2020-01-01T00:00:00.000Z' WHERE slug = ?")
			.run('client-deck');
		executedSql.length = 0;

		const updateRes = await handleUpdateSkillPresentation(
			makeSkillRequest('PUT', '/admin/api/v1/skill/presentations/client-deck', {
				name: 'Updated Deck',
				files: [{ path: 'index.html', contentType: 'text/html', data: b64('<h1>v2</h1>') }],
			}),
			'client-deck',
			env
		);
		assert.equal(updateRes.status, 200);
		assert.deepEqual(await updateRes.json(), {
			ok: true,
			slug: 'client-deck',
			name: 'Updated Deck',
			expiresAt: null,
		});

		const afterRow = sqlite.prepare('SELECT * FROM presentations WHERE slug = ?').get('client-deck');
		assert.equal(afterRow.name, 'Updated Deck');
		assert.equal(afterRow.username, 'client-team');
		assert.equal(afterRow.password, beforeRow.password);
		assert.notEqual(afterRow.uploaded_at, '2020-01-01T00:00:00.000Z');
		assert.equal(
			await verifyPresentationPassword('StrongPassword123!', afterRow.password),
			true
		);

		const updateSql = executedSql.find((s) => s.startsWith('UPDATE presentations'));
		assert.equal(updateSql, 'UPDATE presentations SET name = ?, uploaded_at = ? WHERE slug = ?');

		assert.equal(readText(objects, 'content/client-deck/index.html'), '<h1>v2</h1>');
		assert.equal(objects.has('content/client-deck/old.txt'), false);
	} finally {
		sqlite.close();
	}
});

test('PUT with explicit access: null returns 400 and leaves DB and R2 untouched', async () => {
	const { sqlite, db } = await createSqliteD1();
	const { bucket, objects, ops } = createMockR2Bucket({
		'content/protected-deck/index.html': '<h1>keep me</h1>',
	});
	try {
		sqlite
			.prepare(
				'INSERT INTO presentations (slug, name, username, password, uploaded_at) VALUES (?, ?, ?, ?, ?)'
			)
			.run('protected-deck', 'Original Name', 'viewer', 'pbkdf2$hash', '2026-01-01T00:00:00.000Z');

		const res = await handleUpdateSkillPresentation(
			makeSkillRequest('PUT', '/admin/api/v1/skill/presentations/protected-deck', {
				name: 'Should Not Save',
				access: null,
				files: [{ path: 'index.html', data: b64('<h1>new</h1>') }],
			}),
			'protected-deck',
			{ DB: db, BUCKET: bucket, SKILL_API_TOKEN: TEST_TOKEN }
		);

		assert.equal(res.status, 400);
		assert.deepEqual(await res.json(), { error: 'access must be an object.' });

		const row = sqlite.prepare('SELECT * FROM presentations WHERE slug = ?').get('protected-deck');
		assert.equal(row.name, 'Original Name');
		assert.equal(row.username, 'viewer');
		assert.equal(row.password, 'pbkdf2$hash');
		assert.equal(row.uploaded_at, '2026-01-01T00:00:00.000Z');
		assert.equal(readText(objects, 'content/protected-deck/index.html'), '<h1>keep me</h1>');
		assert.equal(ops.length, 0);
	} finally {
		sqlite.close();
	}
});

test('PUT with explicit access switches between protected and public modes as before', async () => {
	const { sqlite, db } = await createSqliteD1();
	const { bucket, objects } = createMockR2Bucket();
	try {
		const env = { DB: db, BUCKET: bucket, SKILL_API_TOKEN: TEST_TOKEN };

		const createRes = await handleCreateSkillPresentation(
			makeSkillRequest('POST', '/admin/api/v1/skill/presentations', {
				slug: 'mode-deck',
				name: 'Mode Deck',
				access: { mode: 'public' },
				files: [{ path: 'index.html', data: b64('v1') }],
			}),
			env
		);
		assert.equal(createRes.status, 201);

		const protectRes = await handleUpdateSkillPresentation(
			makeSkillRequest('PUT', '/admin/api/v1/skill/presentations/mode-deck', {
				name: 'Mode Deck Protected',
				access: {
					mode: 'protected',
					publicUsername: 'acme-review',
					visitorPassword: 'AnotherStrongPassword123!',
				},
				files: [{ path: 'index.html', data: b64('v2') }],
			}),
			'mode-deck',
			env
		);
		assert.equal(protectRes.status, 200);
		const protectedRow = sqlite.prepare('SELECT * FROM presentations WHERE slug = ?').get('mode-deck');
		assert.equal(protectedRow.name, 'Mode Deck Protected');
		assert.equal(protectedRow.username, 'acme-review');
		assert.equal(
			await verifyPresentationPassword('AnotherStrongPassword123!', protectedRow.password),
			true
		);

		const publicRes = await handleUpdateSkillPresentation(
			makeSkillRequest('PUT', '/admin/api/v1/skill/presentations/mode-deck', {
				name: 'Mode Deck Public',
				access: { mode: 'public' },
				files: [{ path: 'index.html', data: b64('v3') }],
			}),
			'mode-deck',
			env
		);
		assert.equal(publicRes.status, 200);
		const publicRow = sqlite.prepare('SELECT * FROM presentations WHERE slug = ?').get('mode-deck');
		assert.equal(publicRow.name, 'Mode Deck Public');
		assert.equal(publicRow.username, null);
		assert.equal(publicRow.password, null);
		assert.equal(readText(objects, 'content/mode-deck/index.html'), 'v3');
	} finally {
		sqlite.close();
	}
});

test('POST without access still fails with 400 and writes nothing to D1 or R2', async () => {
	const { sqlite, db } = await createSqliteD1();
	const { bucket, objects, ops } = createMockR2Bucket();
	try {
		const res = await handleCreateSkillPresentation(
			makeSkillRequest('POST', '/admin/api/v1/skill/presentations', {
				slug: 'missing-access',
				name: 'Missing Access',
				files: [{ path: 'index.html', data: b64('<h1>hi</h1>') }],
			}),
			{ DB: db, BUCKET: bucket, SKILL_API_TOKEN: TEST_TOKEN }
		);
		assert.equal(res.status, 400);
		assert.deepEqual(await res.json(), { error: 'access must be an object.' });
		assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM presentations').get().count, 0);
		assert.equal(objects.size, 0);
		assert.equal(ops.length, 0);
	} finally {
		sqlite.close();
	}
});

test('PUT validates full file manifest before mutating D1 or deleting R2 objects (bad path, bad base64, oversized file, too many files)', async () => {
	const oversizedBase64 = Buffer.alloc(SKILL_API_MAX_DECODED_BYTES_PER_FILE + 1).toString('base64');
	const tooManyFiles = Array.from({ length: SKILL_API_MAX_FILES + 1 }, (_, i) => ({
		path: `f-${i}.txt`,
		data: b64('x'),
	}));

	const cases = [
		{
			label: 'bad path on second file',
			files: [
				{ path: 'index.html', data: b64('<h1>valid first</h1>') },
				{ path: '../evil', data: b64('nope') },
			],
			expectedStatus: 400,
			expectedErrorPattern: /Invalid path/,
		},
		{
			label: 'bad base64 on second file',
			files: [
				{ path: 'index.html', data: b64('<h1>valid first</h1>') },
				{ path: 'broken.txt', data: '!!!not-valid-base64!!!' },
			],
			expectedStatus: 400,
			expectedErrorPattern: /Invalid base64/,
		},
		{
			label: 'oversized file on second file',
			files: [
				{ path: 'index.html', data: b64('<h1>valid first</h1>') },
				{ path: 'huge.bin', data: oversizedBase64 },
			],
			expectedStatus: 413,
			expectedErrorPattern: /exceeds/,
		},
		{
			label: 'too many files',
			files: tooManyFiles,
			expectedStatus: 400,
			expectedErrorPattern: /At most/,
		},
	];

	for (const tc of cases) {
		const { sqlite, db } = await createSqliteD1();
		const { bucket, objects, ops } = createMockR2Bucket({
			'content/live-deck/index.html': '<h1>existing live deck</h1>',
			'content/live-deck/assets/logo.svg': '<svg></svg>',
		});
		try {
			sqlite
				.prepare(
					'INSERT INTO presentations (slug, name, username, password, uploaded_at) VALUES (?, ?, ?, ?, ?)'
				)
				.run('live-deck', 'Live Deck', 'client-user', 'pbkdf2$keephash', '2026-02-01T12:00:00.000Z');

			const res = await handleUpdateSkillPresentation(
				makeSkillRequest('PUT', '/admin/api/v1/skill/presentations/live-deck', {
					name: 'Corrupted Update Attempt',
					access: { mode: 'public' },
					files: tc.files,
				}),
				'live-deck',
				{ DB: db, BUCKET: bucket, SKILL_API_TOKEN: TEST_TOKEN }
			);

			assert.equal(res.status, tc.expectedStatus, tc.label);
			const payload = await res.json();
			assert.match(payload.error, tc.expectedErrorPattern, tc.label);

			const row = sqlite.prepare('SELECT * FROM presentations WHERE slug = ?').get('live-deck');
			assert.equal(row.name, 'Live Deck', tc.label);
			assert.equal(row.username, 'client-user', tc.label);
			assert.equal(row.password, 'pbkdf2$keephash', tc.label);
			assert.equal(row.uploaded_at, '2026-02-01T12:00:00.000Z', tc.label);

			assert.equal(
				readText(objects, 'content/live-deck/index.html'),
				'<h1>existing live deck</h1>',
				tc.label
			);
			assert.equal(
				readText(objects, 'content/live-deck/assets/logo.svg'),
				'<svg></svg>',
				tc.label
			);
			assert.equal(objects.size, 2, tc.label);
			assert.equal(ops.length, 0, `${tc.label}: R2 must not be touched on rejected PUT`);
		} finally {
			sqlite.close();
		}
	}
});

test('POST validates full file manifest before inserting into D1 or writing to R2', async () => {
	const oversizedBase64 = Buffer.alloc(SKILL_API_MAX_DECODED_BYTES_PER_FILE + 1).toString('base64');

	const cases = [
		{
			label: 'bad path',
			files: [
				{ path: 'index.html', data: b64('<h1>ok</h1>') },
				{ path: '../escape.html', data: b64('bad') },
			],
			expectedStatus: 400,
		},
		{
			label: 'bad base64',
			files: [
				{ path: 'index.html', data: b64('<h1>ok</h1>') },
				{ path: 'bad.txt', data: '***invalid***' },
			],
			expectedStatus: 400,
		},
		{
			label: 'file too large',
			files: [{ path: 'huge.bin', data: oversizedBase64 }],
			expectedStatus: 413,
		},
	];

	for (const tc of cases) {
		const { sqlite, db } = await createSqliteD1();
		const { bucket, objects, ops } = createMockR2Bucket();
		try {
			const res = await handleCreateSkillPresentation(
				makeSkillRequest('POST', '/admin/api/v1/skill/presentations', {
					slug: 'new-deck',
					name: 'New Deck',
					access: { mode: 'public' },
					files: tc.files,
				}),
				{ DB: db, BUCKET: bucket, SKILL_API_TOKEN: TEST_TOKEN }
			);

			assert.equal(res.status, tc.expectedStatus, tc.label);
			assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM presentations').get().count, 0, tc.label);
			assert.equal(objects.size, 0, tc.label);
			assert.equal(ops.length, 0, `${tc.label}: R2 must not be touched on rejected POST`);
		} finally {
			sqlite.close();
		}
	}
});

test('preparePresentationFiles validates all files before writePreparedPresentationFiles writes to R2', async () => {
	const preparedOk = preparePresentationFiles('demo', [
		{ path: '/index.html', contentType: ' text/html ', data: b64('<h1>ok</h1>') },
		{ path: 'empty.txt', data: '' },
	]);
	assert.equal(preparedOk.ok, true);
	if (preparedOk.ok) {
		assert.equal(preparedOk.files.length, 2);
		assert.equal(preparedOk.files[0].key, 'content/demo/index.html');
		assert.deepEqual(preparedOk.files[0].httpMetadata, { contentType: 'text/html' });
		assert.equal(preparedOk.files[1].key, 'content/demo/empty.txt');
		assert.equal(preparedOk.files[1].bytes.length, 0);
		assert.equal(preparedOk.files[1].httpMetadata, undefined);

		const { bucket, objects } = createMockR2Bucket();
		await writePreparedPresentationFiles(bucket, preparedOk.files);
		assert.equal(readText(objects, 'content/demo/index.html'), '<h1>ok</h1>');
		assert.equal(readText(objects, 'content/demo/empty.txt'), '');
	}

	const preparedErr = preparePresentationFiles('demo', [
		{ path: 'index.html', data: b64('<h1>first</h1>') },
		{ path: '../bad', data: b64('nope') },
	]);
	assert.equal(preparedErr.ok, false);
	if (!preparedErr.ok) {
		assert.equal(preparedErr.error.kind, 'bad_path');
	}
});

test('PUT requires files array and rejects omitted files or files: null; POST defaults omitted files to [] and rejects files: null', async () => {
	const { sqlite, db } = await createSqliteD1();
	const { bucket, objects, ops } = createMockR2Bucket({
		'content/keep-deck/index.html': '<h1>do not wipe</h1>',
	});
	try {
		sqlite
			.prepare(
				'INSERT INTO presentations (slug, name, username, password, uploaded_at) VALUES (?, ?, ?, ?, ?)'
			)
			.run('keep-deck', 'Keep Deck', 'u1', 'p1', '2026-01-01T00:00:00.000Z');
		const env = { DB: db, BUCKET: bucket, SKILL_API_TOKEN: TEST_TOKEN };

		// PUT with omitted files -> 400, DB & R2 untouched
		const putOmitted = await handleUpdateSkillPresentation(
			makeSkillRequest('PUT', '/admin/api/v1/skill/presentations/keep-deck', {
				name: 'Renamed Without Files',
			}),
			'keep-deck',
			env
		);
		assert.equal(putOmitted.status, 400);
		assert.deepEqual(await putOmitted.json(), { error: 'files must be an array.' });

		// PUT with explicit files: null -> 400, DB & R2 untouched
		const putNull = await handleUpdateSkillPresentation(
			makeSkillRequest('PUT', '/admin/api/v1/skill/presentations/keep-deck', {
				name: 'Renamed Null Files',
				files: null,
			}),
			'keep-deck',
			env
		);
		assert.equal(putNull.status, 400);
		assert.deepEqual(await putNull.json(), { error: 'files must be an array.' });

		const keepRow = sqlite.prepare('SELECT * FROM presentations WHERE slug = ?').get('keep-deck');
		assert.equal(keepRow.name, 'Keep Deck');
		assert.equal(readText(objects, 'content/keep-deck/index.html'), '<h1>do not wipe</h1>');
		assert.equal(ops.length, 0);

		// POST with explicit files: null -> 400, nothing written
		const postNull = await handleCreateSkillPresentation(
			makeSkillRequest('POST', '/admin/api/v1/skill/presentations', {
				slug: 'post-null-files',
				name: 'Post Null Files',
				access: { mode: 'public' },
				files: null,
			}),
			env
		);
		assert.equal(postNull.status, 400);
		assert.deepEqual(await postNull.json(), { error: 'files must be an array.' });
		assert.equal(
			sqlite.prepare('SELECT slug FROM presentations WHERE slug = ?').get('post-null-files'),
			undefined
		);
		assert.equal(ops.length, 0);

		// POST with omitted files still succeeds and defaults to []
		const postOmitted = await handleCreateSkillPresentation(
			makeSkillRequest('POST', '/admin/api/v1/skill/presentations', {
				slug: 'post-omitted-files',
				name: 'Post Omitted Files',
				access: { mode: 'public' },
			}),
			env
		);
		assert.equal(postOmitted.status, 201);
	} finally {
		sqlite.close();
	}
});

test('PUT and POST reject full R2 keys exceeding 1024 UTF-8 bytes (including multi-byte UTF-8) before mutating D1 or R2', async () => {
	const slug = 'key-len-deck';
	const prefixBytes = Buffer.byteLength(`content/${slug}/`, 'utf8');
	const exactLimitAsciiPath = 'a'.repeat(SKILL_API_MAX_KEY_BYTES - prefixBytes);
	const overLimitAsciiPath = 'a'.repeat(SKILL_API_MAX_KEY_BYTES - prefixBytes + 1);
	// 350 3-byte UTF-8 chars = 1,050 UTF-8 bytes (> 1,024) while JS string length is only 350
	const overLimitUtf8Path = '\u2603'.repeat(350);

	assert.equal(
		preparePresentationFiles(slug, [{ path: exactLimitAsciiPath, data: b64('ok') }]).ok,
		true
	);

	for (const badPath of [overLimitAsciiPath, overLimitUtf8Path]) {
		const { sqlite, db } = await createSqliteD1();
		const { bucket, objects, ops } = createMockR2Bucket({
			[`content/${slug}/index.html`]: '<h1>existing</h1>',
		});
		try {
			sqlite
				.prepare(
					'INSERT INTO presentations (slug, name, username, password, uploaded_at) VALUES (?, ?, ?, ?, ?)'
				)
				.run(slug, 'Existing', 'u1', 'p1', '2026-01-01T00:00:00.000Z');
			const env = { DB: db, BUCKET: bucket, SKILL_API_TOKEN: TEST_TOKEN };

			const putRes = await handleUpdateSkillPresentation(
				makeSkillRequest('PUT', `/admin/api/v1/skill/presentations/${slug}`, {
					name: 'Overlong Key Update',
					files: [
						{ path: 'index.html', data: b64('<h1>new</h1>') },
						{ path: badPath, data: b64('x') },
					],
				}),
				slug,
				env
			);
			assert.equal(putRes.status, 400);
			assert.match((await putRes.json()).error, /1024 UTF-8 bytes/);
			assert.equal(sqlite.prepare('SELECT name FROM presentations WHERE slug = ?').get(slug).name, 'Existing');
			assert.equal(readText(objects, `content/${slug}/index.html`), '<h1>existing</h1>');
			assert.equal(ops.length, 0);

			const postRes = await handleCreateSkillPresentation(
				makeSkillRequest('POST', '/admin/api/v1/skill/presentations', {
					slug: 'new-overlong',
					name: 'New Overlong',
					access: { mode: 'public' },
					files: [{ path: badPath, data: b64('x') }],
				}),
				env
			);
			assert.equal(postRes.status, 400);
			assert.match((await postRes.json()).error, /1024 UTF-8 bytes/);
			assert.equal(
				sqlite.prepare('SELECT slug FROM presentations WHERE slug = ?').get('new-overlong'),
				undefined
			);
			assert.equal(ops.length, 0);
		} finally {
			sqlite.close();
		}
	}
});

test('PUT and POST reject duplicate normalized file paths before mutating D1 or R2', async () => {
	const duplicateCases = [
		[
			{ path: 'index.html', data: b64('<h1>a</h1>') },
			{ path: '/index.html', data: b64('<h1>b</h1>') },
		],
		[
			{ path: 'assets/logo.svg', data: b64('<svg>1</svg>') },
			{ path: 'assets\\logo.svg', data: b64('<svg>2</svg>') },
		],
	];

	for (const files of duplicateCases) {
		const { sqlite, db } = await createSqliteD1();
		const { bucket, objects, ops } = createMockR2Bucket({
			'content/dup-deck/index.html': '<h1>original</h1>',
		});
		try {
			sqlite
				.prepare(
					'INSERT INTO presentations (slug, name, username, password, uploaded_at) VALUES (?, ?, ?, ?, ?)'
				)
				.run('dup-deck', 'Original', 'u1', 'p1', '2026-01-01T00:00:00.000Z');
			const env = { DB: db, BUCKET: bucket, SKILL_API_TOKEN: TEST_TOKEN };

			const putRes = await handleUpdateSkillPresentation(
				makeSkillRequest('PUT', '/admin/api/v1/skill/presentations/dup-deck', {
					name: 'Dup Update',
					files,
				}),
				'dup-deck',
				env
			);
			assert.equal(putRes.status, 400);
			assert.match((await putRes.json()).error, /Duplicate file path/);
			assert.equal(sqlite.prepare('SELECT name FROM presentations WHERE slug = ?').get('dup-deck').name, 'Original');
			assert.equal(readText(objects, 'content/dup-deck/index.html'), '<h1>original</h1>');
			assert.equal(ops.length, 0);

			const postRes = await handleCreateSkillPresentation(
				makeSkillRequest('POST', '/admin/api/v1/skill/presentations', {
					slug: 'dup-new',
					name: 'Dup New',
					access: { mode: 'public' },
					files,
				}),
				env
			);
			assert.equal(postRes.status, 400);
			assert.match((await postRes.json()).error, /Duplicate file path/);
			assert.equal(
				sqlite.prepare('SELECT slug FROM presentations WHERE slug = ?').get('dup-new'),
				undefined
			);
			assert.equal(ops.length, 0);
		} finally {
			sqlite.close();
		}
	}
});

test('PUT and POST enforce aggregate 15 MiB decoded budget, pre-decode length check, and 22 MiB raw request body cap', async () => {
	// Pre-decode check: an oversized invalid-char payload is rejected with file_too_large before atob()
	const preDecodeErr = preparePresentationFiles('demo', [
		{ path: 'big.bin', data: '!'.repeat(21_000_000) },
	]);
	assert.equal(preDecodeErr.ok, false);
	if (!preDecodeErr.ok) {
		assert.equal(preDecodeErr.error.kind, 'file_too_large');
	}

	// Two 8 MiB valid base64 files: each <= 15 MiB, combined JSON ~21.3 MiB (< 22 MiB),
	// combined decoded 16 MiB (> 15 MiB aggregate limit) -> 413 without mutating D1 or R2
	const eightMiBBase64 = 'A'.repeat(11_184_811) + '=';
	const twoLargeFiles = [
		{ path: 'part1.bin', data: eightMiBBase64 },
		{ path: 'part2.bin', data: eightMiBBase64 },
	];

	const { sqlite, db } = await createSqliteD1();
	const { bucket, objects, ops } = createMockR2Bucket({
		'content/budget-deck/index.html': '<h1>original</h1>',
	});
	try {
		sqlite
			.prepare(
				'INSERT INTO presentations (slug, name, username, password, uploaded_at) VALUES (?, ?, ?, ?, ?)'
			)
			.run('budget-deck', 'Original', 'u1', 'p1', '2026-01-01T00:00:00.000Z');
		const env = { DB: db, BUCKET: bucket, SKILL_API_TOKEN: TEST_TOKEN };

		const putAggRes = await handleUpdateSkillPresentation(
			makeSkillRequest('PUT', '/admin/api/v1/skill/presentations/budget-deck', {
				name: 'Too Big Total',
				files: twoLargeFiles,
			}),
			'budget-deck',
			env
		);
		assert.equal(putAggRes.status, 413);
		assert.match(
			(await putAggRes.json()).error,
			new RegExp(`Total decoded files exceed ${SKILL_API_MAX_TOTAL_DECODED_BYTES}`)
		);
		assert.equal(sqlite.prepare('SELECT name FROM presentations WHERE slug = ?').get('budget-deck').name, 'Original');
		assert.equal(readText(objects, 'content/budget-deck/index.html'), '<h1>original</h1>');
		assert.equal(ops.length, 0);

		const postAggRes = await handleCreateSkillPresentation(
			makeSkillRequest('POST', '/admin/api/v1/skill/presentations', {
				slug: 'budget-new',
				name: 'Budget New',
				access: { mode: 'public' },
				files: twoLargeFiles,
			}),
			env
		);
		assert.equal(postAggRes.status, 413);
		assert.equal(
			sqlite.prepare('SELECT slug FROM presentations WHERE slug = ?').get('budget-new'),
			undefined
		);
		assert.equal(ops.length, 0);

		// Raw request body cap via Content-Length header
		const clReq = new Request('https://example.com/admin/api/v1/skill/presentations', {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${TEST_TOKEN}`,
				'Content-Type': 'application/json',
				'Content-Length': String(SKILL_API_MAX_REQUEST_BYTES + 1),
			},
			body: '{}',
		});
		const clRes = await handleCreateSkillPresentation(clReq, env);
		assert.equal(clRes.status, 413);
		assert.match((await clRes.json()).error, /Request body exceeds/);

		// Raw request body cap via streamed chunks without Content-Length header
		const oneMiBChunk = new Uint8Array(1024 * 1024);
		let emitted = 0;
		const oversizedStream = new ReadableStream({
			pull(controller) {
				if (emitted < 25) {
					emitted++;
					controller.enqueue(oneMiBChunk);
				} else {
					controller.close();
				}
			},
		});
		const streamReq = new Request(
			'https://example.com/admin/api/v1/skill/presentations/budget-deck',
			{
				method: 'PUT',
				headers: {
					Authorization: `Bearer ${TEST_TOKEN}`,
					'Content-Type': 'application/json',
				},
				body: oversizedStream,
				duplex: 'half',
			}
		);
		const streamRes = await handleUpdateSkillPresentation(streamReq, 'budget-deck', env);
		assert.equal(streamRes.status, 413);
		assert.match((await streamRes.json()).error, /Request body exceeds/);
		assert.equal(ops.length, 0);
	} finally {
		sqlite.close();
	}
});

test('PUT returns 404 without touching R2 when UPDATE affects 0 rows (concurrent delete)', async () => {
	const { bucket, objects, ops } = createMockR2Bucket({
		'content/raced-deck/index.html': '<h1>should not delete</h1>',
	});
	const dbZeroChanges = {
		prepare() {
			const stmt = {
				bind() {
					return stmt;
				},
				async run() {
					return { success: true, meta: { changes: 0 } };
				},
			};
			return stmt;
		},
	};

	const res = await handleUpdateSkillPresentation(
		makeSkillRequest('PUT', '/admin/api/v1/skill/presentations/raced-deck', {
			name: 'Raced Update',
			files: [{ path: 'index.html', data: b64('<h1>new</h1>') }],
		}),
		'raced-deck',
		{ DB: dbZeroChanges, BUCKET: bucket, SKILL_API_TOKEN: TEST_TOKEN }
	);
	assert.equal(res.status, 404);
	assert.deepEqual(await res.json(), { error: 'Presentation not found.' });
	assert.equal(readText(objects, 'content/raced-deck/index.html'), '<h1>should not delete</h1>');
	assert.equal(ops.length, 0);
});

test('preparePresentationFiles allows exact 15 MiB decoded total (including == and = padding) and rejects 15 MiB + 1 byte', () => {
	// 5,000,002 bytes (== padding) + 5,000,000 bytes (= padding) + 5,728,638 bytes (unpadded) = exact 15 MiB
	const padTwoBase64 = 'A'.repeat(6_666_670) + '==';
	const padOneBase64 = 'A'.repeat(6_666_667) + '=';
	const unpaddedBase64 = 'A'.repeat(7_638_184);

	const exactOk = preparePresentationFiles('exact-budget', [
		{ path: 'a.bin', data: padTwoBase64 },
		{ path: 'b.bin', data: padOneBase64 },
		{ path: 'c.bin', data: unpaddedBase64 },
	]);
	assert.equal(exactOk.ok, true);
	if (exactOk.ok) {
		const total = exactOk.files.reduce((sum, f) => sum + f.bytes.length, 0);
		assert.equal(total, SKILL_API_MAX_TOTAL_DECODED_BYTES);
	}

	const overByOne = preparePresentationFiles('exact-budget', [
		{ path: 'a.bin', data: padTwoBase64 },
		{ path: 'b.bin', data: padOneBase64 },
		{ path: 'c.bin', data: unpaddedBase64 },
		{ path: 'd.bin', data: 'AA==' },
	]);
	assert.equal(overByOne.ok, false);
	if (!overByOne.ok) {
		assert.equal(overByOne.error.kind, 'file_too_large');
		assert.match(overByOne.error.detail, new RegExp(`Total decoded files exceed ${SKILL_API_MAX_TOTAL_DECODED_BYTES}`));
	}
});

test('oversized streamed body invokes cancel() and still returns 413 even when reader.cancel() rejects', async () => {
	const { sqlite, db } = await createSqliteD1();
	const { bucket, ops } = createMockR2Bucket();
	try {
		const oneMiBChunk = new Uint8Array(1024 * 1024);
		let cancelCalled = false;
		const rejectingCancelStream = new ReadableStream({
			pull(controller) {
				controller.enqueue(oneMiBChunk);
			},
			cancel() {
				cancelCalled = true;
				return Promise.reject(new Error('underlying cancel failure'));
			},
		});

		const req = new Request('https://example.com/admin/api/v1/skill/presentations', {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${TEST_TOKEN}`,
				'Content-Type': 'application/json',
			},
			body: rejectingCancelStream,
			duplex: 'half',
		});

		const res = await handleCreateSkillPresentation(req, {
			DB: db,
			BUCKET: bucket,
			SKILL_API_TOKEN: TEST_TOKEN,
		});
		assert.equal(res.status, 413);
		assert.equal(cancelCalled, true);
		assert.match((await res.json()).error, /Request body exceeds/);
		assert.equal(ops.length, 0);
	} finally {
		sqlite.close();
	}
});

test('streamed JSON body split across 10,000 tiny chunks (including multi-byte UTF-8) parses cleanly', async () => {
	const { sqlite, db } = await createSqliteD1();
	const { bucket, objects } = createMockR2Bucket();
	try {
		const payloadBytes = new TextEncoder().encode(
			JSON.stringify({
				slug: 'chunked-deck',
				name: 'Chunked Deck \u2603\u{1F680} ' + 'x'.repeat(10_000),
				access: { mode: 'public' },
				files: [{ path: 'index.html', contentType: 'text/html', data: b64('<h1>chunked</h1>') }],
			})
		);
		assert.ok(payloadBytes.byteLength > 10_000);

		let offset = 0;
		const tinyChunkStream = new ReadableStream({
			pull(controller) {
				if (offset >= payloadBytes.byteLength) {
					controller.close();
					return;
				}
				controller.enqueue(payloadBytes.subarray(offset, offset + 1));
				offset += 1;
			},
		});

		const req = new Request('https://example.com/admin/api/v1/skill/presentations', {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${TEST_TOKEN}`,
				'Content-Type': 'application/json',
			},
			body: tinyChunkStream,
			duplex: 'half',
		});

		const res = await handleCreateSkillPresentation(req, {
			DB: db,
			BUCKET: bucket,
			SKILL_API_TOKEN: TEST_TOKEN,
		});
		assert.equal(res.status, 201);
		const json = await res.json();
		assert.equal(json.ok, true);
		assert.equal(json.slug, 'chunked-deck');
		assert.match(json.name, /^Chunked Deck \u2603\u{1F680} x{10000}$/u);
		assert.equal(readText(objects, 'content/chunked-deck/index.html'), '<h1>chunked</h1>');
	} finally {
		sqlite.close();
	}
});

test('parseUpdateSkillPresentationBody omits access when absent, rejects access: null, and parseCreateSkillPresentationBody requires access', async () => {
	const omittedUpdate = await parseUpdateSkillPresentationBody({
		name: 'Updated Name',
		files: [],
	});
	assert.equal(omittedUpdate.ok, true);
	if (omittedUpdate.ok) {
		assert.equal(omittedUpdate.value.access, undefined);
	}

	const explicitUndefinedUpdate = await parseUpdateSkillPresentationBody({
		name: 'Updated Name',
		access: undefined,
		files: [],
	});
	assert.equal(explicitUndefinedUpdate.ok, true);
	if (explicitUndefinedUpdate.ok) {
		assert.equal(explicitUndefinedUpdate.value.access, undefined);
	}

	const nullUpdate = await parseUpdateSkillPresentationBody({
		name: 'Updated Name',
		access: null,
		files: [],
	});
	assert.equal(nullUpdate.ok, false);
	if (!nullUpdate.ok) {
		assert.equal(nullUpdate.error, 'access must be an object.');
	}

	const omittedCreate = await parseCreateSkillPresentationBody({
		slug: 'demo',
		name: 'Demo',
		files: [],
	});
	assert.equal(omittedCreate.ok, false);
	if (!omittedCreate.ok) {
		assert.equal(omittedCreate.error, 'access must be an object.');
	}
});

test('POST duplicate slug returns 409 and PUT missing slug returns 404 without touching R2', async () => {
	const { sqlite, db } = await createSqliteD1();
	const { bucket, objects, ops } = createMockR2Bucket({
		'content/existing-deck/index.html': '<h1>original</h1>',
	});
	try {
		sqlite
			.prepare(
				'INSERT INTO presentations (slug, name, username, password, uploaded_at) VALUES (?, ?, ?, ?, ?)'
			)
			.run('existing-deck', 'Existing', 'u1', 'p1', '2026-01-01T00:00:00.000Z');
		const env = { DB: db, BUCKET: bucket, SKILL_API_TOKEN: TEST_TOKEN };

		const dupRes = await handleCreateSkillPresentation(
			makeSkillRequest('POST', '/admin/api/v1/skill/presentations', {
				slug: 'existing-deck',
				name: 'Duplicate',
				access: { mode: 'public' },
				files: [{ path: 'index.html', data: b64('<h1>overwrite</h1>') }],
			}),
			env
		);
		assert.equal(dupRes.status, 409);
		assert.equal(readText(objects, 'content/existing-deck/index.html'), '<h1>original</h1>');
		assert.equal(ops.length, 0);

		const missingRes = await handleUpdateSkillPresentation(
			makeSkillRequest('PUT', '/admin/api/v1/skill/presentations/no-such-deck', {
				name: 'Missing',
				files: [{ path: 'index.html', data: b64('<h1>hi</h1>') }],
			}),
			'no-such-deck',
			env
		);
		assert.equal(missingRes.status, 404);
		assert.equal(ops.length, 0);
	} finally {
		sqlite.close();
	}
});

test('update_presentation.js omits access by default and preserves sandboxing checks', async () => {
	const scriptPath = path.join(rootDir, 'skills/presentations-manager/scripts/update_presentation.js');
	const src = fs.readFileSync(scriptPath, 'utf8');
	assert.doesNotMatch(src, /mode:\s*['"]public['"]/);
	assert.match(src, /O_NOFOLLOW/);
	assert.match(src, /fstatSync/);
	assert.match(src, /Path traversal blocked/);

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'presentations-update-script-'));
	let receivedMethod = null;
	let receivedUrl = null;
	let receivedBody = null;
	let receivedAuth = null;

	const server = http.createServer((req, res) => {
		const chunks = [];
		req.on('data', (c) => chunks.push(c));
		req.on('end', () => {
			receivedMethod = req.method;
			receivedUrl = req.url;
			receivedAuth = req.headers.authorization;
			receivedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ ok: true, slug: 'demo-deck', name: 'Demo Deck' }));
		});
	});

	try {
		fs.writeFileSync(path.join(tmpDir, 'index.html'), '<h1>Hello</h1>', 'utf8');
		await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
		const addr = server.address();
		const origin = `http://127.0.0.1:${addr.port}`;

		await execFileAsync(process.execPath, [scriptPath, 'demo-deck', 'Demo Deck', 'index.html'], {
			cwd: tmpDir,
			env: {
				PATH: process.env.PATH ?? '',
				PRESENTATIONS_MANAGER_ORIGIN: origin,
				PRESENTATIONS_SKILL_API_TOKEN: TEST_TOKEN,
			},
		});

		assert.equal(receivedMethod, 'PUT');
		assert.equal(receivedUrl, '/admin/api/v1/skill/presentations/demo-deck');
		assert.equal(receivedAuth, `Bearer ${TEST_TOKEN}`);
		assert.equal(receivedBody.name, 'Demo Deck');
		assert.equal(Object.prototype.hasOwnProperty.call(receivedBody, 'access'), false);
		assert.deepEqual(receivedBody.files, [
			{ path: 'index.html', data: b64('<h1>Hello</h1>'), contentType: 'text/html' },
		]);
	} finally {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('POST applies site-wide default expiration when expiresAt is omitted and honors explicit expiresAt or null', async () => {
	const { sqlite, db } = await createSqliteD1();
	const { bucket } = createMockR2Bucket();
	try {
		sqlite
			.prepare("INSERT INTO settings (id, default_expiration, updated_at) VALUES (1, '7d', ?)")
			.run('2026-01-01T00:00:00.000Z');
		const env = { DB: db, BUCKET: bucket, SKILL_API_TOKEN: TEST_TOKEN };

		const defaultRes = await handleCreateSkillPresentation(
			makeSkillRequest('POST', '/admin/api/v1/skill/presentations', {
				slug: 'default-exp',
				name: 'Default Exp',
				access: { mode: 'public' },
				files: [],
			}),
			env
		);
		assert.equal(defaultRes.status, 201);
		const defaultBody = await defaultRes.json();
		assert.ok(typeof defaultBody.expiresAt === 'string' && defaultBody.expiresAt.length > 0);
		const defaultRow = sqlite
			.prepare('SELECT expires_at FROM presentations WHERE slug = ?')
			.get('default-exp');
		assert.equal(defaultRow.expires_at, defaultBody.expiresAt);

		const nullRes = await handleCreateSkillPresentation(
			makeSkillRequest('POST', '/admin/api/v1/skill/presentations', {
				slug: 'no-exp',
				name: 'No Exp',
				access: { mode: 'public' },
				expiresAt: null,
				files: [],
			}),
			env
		);
		assert.equal(nullRes.status, 201);
		const nullBody = await nullRes.json();
		assert.equal(nullBody.expiresAt, null);
		assert.equal(
			sqlite.prepare('SELECT expires_at FROM presentations WHERE slug = ?').get('no-exp').expires_at,
			null
		);

		const futureIso = new Date(Date.now() + 14 * 86_400_000).toISOString();
		const explicitRes = await handleCreateSkillPresentation(
			makeSkillRequest('POST', '/admin/api/v1/skill/presentations', {
				slug: 'explicit-exp',
				name: 'Explicit Exp',
				access: { mode: 'public' },
				expiresAt: futureIso,
				files: [],
			}),
			env
		);
		assert.equal(explicitRes.status, 201);
		const explicitBody = await explicitRes.json();
		assert.equal(explicitBody.expiresAt, futureIso);
		assert.equal(
			sqlite.prepare('SELECT expires_at FROM presentations WHERE slug = ?').get('explicit-exp')
				.expires_at,
			futureIso
		);
	} finally {
		sqlite.close();
	}
});

test('PUT preserves, updates, and clears expires_at independently of access and leaves expires_at untouched on validation failure', async () => {
	const { sqlite, db, executedSql } = await createSqliteD1();
	const { bucket } = createMockR2Bucket();
	try {
		const env = { DB: db, BUCKET: bucket, SKILL_API_TOKEN: TEST_TOKEN };
		const initialExp = new Date(Date.now() + 7 * 86_400_000).toISOString();
		const updatedExp = new Date(Date.now() + 30 * 86_400_000).toISOString();

		const createRes = await handleCreateSkillPresentation(
			makeSkillRequest('POST', '/admin/api/v1/skill/presentations', {
				slug: 'exp-deck',
				name: 'Exp Deck',
				access: {
					mode: 'protected',
					publicUsername: 'reviewer',
					visitorPassword: 'StrongPassword123!',
				},
				expiresAt: initialExp,
				files: [{ path: 'index.html', data: b64('<h1>v1</h1>') }],
			}),
			env
		);
		assert.equal(createRes.status, 201);
		const beforeRow = sqlite.prepare('SELECT * FROM presentations WHERE slug = ?').get('exp-deck');
		assert.equal(beforeRow.expires_at, initialExp);

		// 1. Omitting both access and expiresAt preserves both
		executedSql.length = 0;
		const preserveRes = await handleUpdateSkillPresentation(
			makeSkillRequest('PUT', '/admin/api/v1/skill/presentations/exp-deck', {
				name: 'Exp Deck v2',
				files: [{ path: 'index.html', data: b64('<h1>v2</h1>') }],
			}),
			'exp-deck',
			env
		);
		assert.equal(preserveRes.status, 200);
		assert.deepEqual(await preserveRes.json(), {
			ok: true,
			slug: 'exp-deck',
			name: 'Exp Deck v2',
			expiresAt: initialExp,
		});
		const afterPreserve = sqlite.prepare('SELECT * FROM presentations WHERE slug = ?').get('exp-deck');
		assert.equal(afterPreserve.expires_at, initialExp);
		assert.equal(afterPreserve.username, 'reviewer');
		assert.equal(afterPreserve.password, beforeRow.password);
		assert.equal(
			executedSql.find((s) => s.startsWith('UPDATE presentations')),
			'UPDATE presentations SET name = ?, uploaded_at = ? WHERE slug = ?'
		);

		// 2. Updating expiresAt while omitting access preserves credentials
		const updateExpRes = await handleUpdateSkillPresentation(
			makeSkillRequest('PUT', '/admin/api/v1/skill/presentations/exp-deck', {
				name: 'Exp Deck v3',
				expiresAt: updatedExp,
				files: [{ path: 'index.html', data: b64('<h1>v3</h1>') }],
			}),
			'exp-deck',
			env
		);
		assert.equal(updateExpRes.status, 200);
		assert.deepEqual(await updateExpRes.json(), {
			ok: true,
			slug: 'exp-deck',
			name: 'Exp Deck v3',
			expiresAt: updatedExp,
		});
		const afterUpdateExp = sqlite.prepare('SELECT * FROM presentations WHERE slug = ?').get('exp-deck');
		assert.equal(afterUpdateExp.expires_at, updatedExp);
		assert.equal(afterUpdateExp.username, 'reviewer');
		assert.equal(afterUpdateExp.password, beforeRow.password);

		// 3. Invalid manifest leaves expires_at untouched
		const rejectedRes = await handleUpdateSkillPresentation(
			makeSkillRequest('PUT', '/admin/api/v1/skill/presentations/exp-deck', {
				name: 'Bad Update',
				expiresAt: null,
				files: [{ path: '../escape.html', data: b64('bad') }],
			}),
			'exp-deck',
			env
		);
		assert.equal(rejectedRes.status, 400);
		assert.equal(
			sqlite.prepare('SELECT expires_at FROM presentations WHERE slug = ?').get('exp-deck').expires_at,
			updatedExp
		);

		// 4. Clearing expiresAt with explicit null while omitting access preserves credentials
		const clearExpRes = await handleUpdateSkillPresentation(
			makeSkillRequest('PUT', '/admin/api/v1/skill/presentations/exp-deck', {
				name: 'Exp Deck v4',
				expiresAt: null,
				files: [{ path: 'index.html', data: b64('<h1>v4</h1>') }],
			}),
			'exp-deck',
			env
		);
		assert.equal(clearExpRes.status, 200);
		assert.deepEqual(await clearExpRes.json(), {
			ok: true,
			slug: 'exp-deck',
			name: 'Exp Deck v4',
			expiresAt: null,
		});
		const afterClear = sqlite.prepare('SELECT * FROM presentations WHERE slug = ?').get('exp-deck');
		assert.equal(afterClear.expires_at, null);
		assert.equal(afterClear.username, 'reviewer');
		assert.equal(afterClear.password, beforeRow.password);
	} finally {
		sqlite.close();
	}
});
