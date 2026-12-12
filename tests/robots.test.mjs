import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

test('adds noindex to a streamed response without changing its body or existing headers', async () => {
	const { withNoIndex } = await import('../src/lib/robots.ts');
	const stream = new ReadableStream({
		start(controller) {
			controller.enqueue(new TextEncoder().encode('presentation bytes'));
			controller.close();
		},
	});
	const original = new Response(stream, {
		status: 401,
		headers: { 'Content-Type': 'text/html', 'WWW-Authenticate': 'Basic realm="Presentation"' },
	});
	const response = withNoIndex(original);

	assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, nofollow');
	assert.equal(response.status, 401);
	assert.equal(response.headers.get('WWW-Authenticate'), 'Basic realm="Presentation"');
	assert.equal(response.headers.get('Content-Type'), 'text/html');
	assert.equal(await response.text(), 'presentation bytes');
});

test('adds noindex to immutable redirects and bodyless responses', async () => {
	const { withNoIndex } = await import('../src/lib/robots.ts');
	const redirect = withNoIndex(Response.redirect('https://example.com/admin/login', 302));
	assert.equal(redirect.headers.get('X-Robots-Tag'), 'noindex, nofollow');
	assert.equal(redirect.headers.get('Location'), 'https://example.com/admin/login');

	const cached = withNoIndex(new Response(null, { status: 304, headers: { ETag: '"deck"' } }));
	assert.equal(cached.status, 304);
	assert.equal(cached.headers.get('ETag'), '"deck"');
	assert.equal(cached.headers.get('X-Robots-Tag'), 'noindex, nofollow');
	assert.equal(cached.body, null);
});

test('routes static assets through the Worker and allows crawlers to read noindex', async () => {
	const config = JSON.parse(await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
	assert.equal(config.assets?.run_worker_first, true);

	const robots = await readFile(new URL('../public/robots.txt', import.meta.url), 'utf8');
	assert.match(robots, /^User-agent: \*\r?\nAllow: \/\s*$/);
});

test('revalidates cached assets and explicitly replaces their old robots policy', async () => {
	const { withAssetIndexing } = await import('../src/lib/robots.ts');
	const first = withAssetIndexing(new Response('asset', {
		headers: { ETag: '"asset"', 'Cache-Control': 'public, max-age=31536000, immutable' },
	}), true);
	assert.equal(first.headers.get('Cache-Control'), 'no-cache');
	assert.equal(first.headers.get('X-Robots-Tag'), 'noindex, nofollow');
	assert.equal(first.headers.get('ETag'), '"asset"');

	const revalidated = withAssetIndexing(new Response(null, { status: 304 }), false);
	assert.equal(revalidated.status, 304);
	assert.equal(revalidated.headers.get('X-Robots-Tag'), 'all');
});

test('defaults search visibility to off (noindex enabled) and saves either setting without disturbing branding', async () => {
	const { loadNoIndex, readNoIndexSetting, saveNoIndex } = await import('../src/lib/robots.ts');
	const sqlite = new DatabaseSync(':memory:');
	try {
		sqlite.exec(await readFile(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'));
		sqlite.exec("INSERT INTO settings (id, app_name) VALUES (1, 'Existing brand')");
		const db = {
			prepare(sql) {
				const query = sqlite.prepare(sql);
				return {
					first: async () => query.get(),
					bind: (...values) => ({
						run: async () => ({ success: query.run(...values).changes === 1 }),
					}),
				};
			},
		};
		assert.equal(await loadNoIndex(db), true, 'failed reads keep noindex enabled');
		const beforeMigration = await readNoIndexSetting(db);
		assert.equal(beforeMigration.ok, false);
		assert.equal(beforeMigration.noIndex, true);

		sqlite.exec(await readFile(new URL('../migrations/0002_search_indexing.sql', import.meta.url), 'utf8'));
		assert.equal(await loadNoIndex(db), true, 'migrated settings default to noindex enabled');
		assert.deepEqual(await readNoIndexSetting(db), { ok: true, noIndex: true });

		sqlite.exec('DELETE FROM settings');
		assert.equal(await loadNoIndex(db), true, 'an empty settings table defaults search visibility to off');

		sqlite.exec(
			"INSERT INTO settings (id, app_name) VALUES (1, 'Fresh brand') " +
			'ON CONFLICT(id) DO UPDATE SET app_name = excluded.app_name'
		);
		assert.equal(await loadNoIndex(db), true, 'new branding rows default noindex_enabled to 1');

		await saveNoIndex(db, false);
		assert.equal(await loadNoIndex(db), false);
		assert.equal(sqlite.prepare('SELECT app_name FROM settings').get().app_name, 'Fresh brand');

		sqlite.exec(
			"INSERT INTO settings (id, app_name) VALUES (1, 'Updated brand') " +
			'ON CONFLICT(id) DO UPDATE SET app_name = excluded.app_name'
		);
		assert.equal(await loadNoIndex(db), false, 'updating branding preserves explicit search visibility on');

		await saveNoIndex(db, true);
		assert.equal(await loadNoIndex(db), true);

		sqlite.exec('DELETE FROM settings');
		await saveNoIndex(db, false);
		assert.equal(await loadNoIndex(db), false, 'an explicit opt-in is saved on fresh installs');
	} finally {
		sqlite.close();
	}
});

test('keeps indexing policy request-scoped during concurrent rendering', async () => {
	const { robotsMetaContent, runWithNoIndex } = await import('../src/lib/robots.ts');
	assert.equal(robotsMetaContent(), null);
	const both = await Promise.all([false, true].map(enabled => runWithNoIndex(enabled, async () => {
		await new Promise(resolve => setImmediate(resolve));
		return robotsMetaContent();
	})));
	assert.deepEqual(both, [null, 'noindex, nofollow']);
});
