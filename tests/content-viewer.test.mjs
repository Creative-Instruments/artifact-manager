import test from 'node:test';
import assert from 'node:assert/strict';
import { handleContentRequest, applyViewerSecurityHeaders } from '../src/lib/content-viewer.ts';
import { hashPresentationPassword } from '../src/lib/presentation-password.ts';

function createMockEnv(options = {}) {
	const presentations = options.presentations ?? {};
	const r2Objects = options.r2Objects ?? {};
	return {
		...(options.vars ?? {}),
		DB: {
			prepare() {
				return {
					bind(slug) {
						return {
							async first() {
								if (options.throwDbError) {
									throw new Error('D1 connection timeout');
								}
								return presentations[slug] ?? null;
							},
						};
					},
				};
			},
		},
		BUCKET: {
			async get(key) {
				options.onR2Get?.(key);
				const obj = r2Objects[key];
				if (!obj) return null;
				return {
					body: obj.body,
					httpMetadata: obj.httpMetadata,
					etag: obj.etag,
					httpEtag: obj.httpEtag,
				};
			},
		},
	};
}

test('serves public presentation at /content/{slug}/ from R2 index.html with SAMEORIGIN and quoted ETag', async () => {
	const env = createMockEnv({
		presentations: {
			'demo-deck': { username: null, password: null },
		},
		r2Objects: {
			'content/demo-deck/index.html': {
				body: '<html>Public Deck</html>',
				httpMetadata: { contentType: 'text/html' },
				etag: 'raw-etag',
				httpEtag: '"raw-etag"',
			},
		},
	});

	const rawRes = await handleContentRequest(
		new Request('https://decks.example.com/content/demo-deck/'),
		env
	);
	const res = applyViewerSecurityHeaders(rawRes);
	assert.equal(res.status, 200);
	assert.equal(await res.text(), '<html>Public Deck</html>');
	assert.equal(res.headers.get('ETag'), '"raw-etag"');
	assert.equal(res.headers.get('X-Frame-Options'), 'SAMEORIGIN');
	assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
	assert.equal(res.headers.get('Referrer-Policy'), 'strict-origin-when-cross-origin');
});

test('authenticates protected presentation with Basic Auth (including colons in password) and rejects bad credentials', async () => {
	const pw = 'p@ss:word:with:colons!1A';
	const storedHash = await hashPresentationPassword(pw);
	const env = createMockEnv({
		vars: { ORG_NAME: 'Acme Studio' },
		presentations: {
			secret: { username: 'client', password: storedHash },
		},
		r2Objects: {
			'content/secret/index.html': {
				body: '<html>Secret Deck</html>',
				httpMetadata: { contentType: 'text/html' },
			},
		},
	});

	const unauthRes = await handleContentRequest(
		new Request('https://decks.example.com/content/secret/index.html'),
		env
	);
	assert.equal(unauthRes.status, 401);
	assert.equal(unauthRes.headers.get('WWW-Authenticate'), 'Basic realm="Protected Content"');
	const unauthHtml = await unauthRes.text();
	assert.match(unauthHtml, /<span class="brand-text">Acme Studio<\/span>/);
	assert.doesNotMatch(unauthHtml, /<span class="brand-text">Presentation Manager<\/span>/);

	const badBase64Res = await handleContentRequest(
		new Request('https://decks.example.com/content/secret/index.html', {
			headers: { Authorization: 'Basic !!!invalid!!!' },
		}),
		env
	);
	assert.equal(badBase64Res.status, 401);

	const okRes = await handleContentRequest(
		new Request('https://decks.example.com/content/secret/index.html', {
			headers: { Authorization: `Basic ${btoa(`client:${pw}`)}` },
		}),
		env
	);
	assert.equal(okRes.status, 200);
	assert.equal(await okRes.text(), '<html>Secret Deck</html>');
});

test('locks presentation (401) when username is set in D1 but password is null or empty ("Needs password" state)', async () => {
	const env = createMockEnv({
		presentations: {
			halfsetup: { username: 'client', password: null },
		},
		r2Objects: {
			'content/halfsetup/index.html': { body: '<html>Should Not Leak</html>' },
		},
	});

	const res = await handleContentRequest(
		new Request('https://decks.example.com/content/halfsetup/index.html'),
		env
	);
	assert.equal(res.status, 401);
	assert.equal(res.headers.get('WWW-Authenticate'), 'Basic realm="Protected Content"');
});

test('rejects percent-encoded path traversal with 400 before querying R2 and returns 503 on D1 error', async () => {
	let r2Queried = false;
	const env = createMockEnv({
		presentations: {
			publicdeck: { username: null, password: null },
		},
		onR2Get() {
			r2Queried = true;
		},
	});

	const traversalRes = await handleContentRequest(
		new Request('https://decks.example.com/content/publicdeck/..%2fsecret/index.html'),
		env
	);
	assert.equal(traversalRes.status, 400);
	assert.equal(r2Queried, false);

	const dbErrEnv = createMockEnv({ throwDbError: true });
	const dbErrRes = await handleContentRequest(
		new Request('https://decks.example.com/content/publicdeck/index.html'),
		dbErrEnv
	);
	assert.equal(dbErrRes.status, 503);
});

test('returns 410 Gone with branded expired HTML and Cache-Control: no-store for expired public root and sub-assets without querying R2', async () => {
	let r2Queried = false;
	const env = createMockEnv({
		vars: { ORG_NAME: 'Acme Studio' },
		presentations: {
			'expired-deck': {
				username: null,
				password: null,
				expires_at: '2020-01-01T00:00:00.000Z',
			},
		},
		r2Objects: {
			'content/expired-deck/index.html': { body: '<html>Expired Deck</html>' },
			'content/expired-deck/assets/slide.png': { body: 'png-bytes' },
		},
		onR2Get() {
			r2Queried = true;
		},
	});

	for (const reqPath of ['/content/expired-deck/', '/content/expired-deck/assets/slide.png']) {
		const res = await handleContentRequest(new Request(`https://decks.example.com${reqPath}`), env);
		assert.equal(res.status, 410);
		assert.equal(res.headers.get('Cache-Control'), 'no-store');
		assert.match(res.headers.get('Content-Type') ?? '', /text\/html/);
		const html = await res.text();
		assert.match(html, /Presentation Expired/);
		assert.match(html, /Acme Studio/);
		assert.equal(r2Queried, false);
	}
});

test('serves future-expiring presentation with Cache-Control: private, no-store', async () => {
	const futureIso = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
	const env = createMockEnv({
		presentations: {
			'active-deck': {
				username: null,
				password: null,
				expires_at: futureIso,
			},
		},
		r2Objects: {
			'content/active-deck/index.html': {
				body: '<html>Active Deck</html>',
				httpMetadata: { contentType: 'text/html', cacheControl: 'public, max-age=3600' },
			},
		},
	});

	const res = await handleContentRequest(
		new Request('https://decks.example.com/content/active-deck/'),
		env
	);
	assert.equal(res.status, 200);
	assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
	assert.equal(await res.text(), '<html>Active Deck</html>');
});

test('protected expired presentation returns 401 when unauthenticated and 410 when authenticated without querying R2', async () => {
	const pw = 'StrongPass!123';
	const storedHash = await hashPresentationPassword(pw);
	let r2Queried = false;
	const env = createMockEnv({
		presentations: {
			'secret-expired': {
				username: 'client',
				password: storedHash,
				expires_at: '2020-01-01T00:00:00.000Z',
			},
		},
		r2Objects: {
			'content/secret-expired/index.html': { body: '<html>Secret Expired</html>' },
		},
		onR2Get() {
			r2Queried = true;
		},
	});

	const unauthRes = await handleContentRequest(
		new Request('https://decks.example.com/content/secret-expired/'),
		env
	);
	assert.equal(unauthRes.status, 401);
	assert.equal(r2Queried, false);

	const authRes = await handleContentRequest(
		new Request('https://decks.example.com/content/secret-expired/', {
			headers: { Authorization: `Basic ${btoa(`client:${pw}`)}` },
		}),
		env
	);
	assert.equal(authRes.status, 410);
	assert.equal(r2Queried, false);
});

test('corrupted expires_at timestamp in D1 fails closed with 410 without querying R2', async () => {
	let r2Queried = false;
	const env = createMockEnv({
		presentations: {
			'corrupt-deck': {
				username: null,
				password: null,
				expires_at: 'invalid-date',
			},
		},
		r2Objects: {
			'content/corrupt-deck/index.html': { body: '<html>Should Not Serve</html>' },
		},
		onR2Get() {
			r2Queried = true;
		},
	});

	const res = await handleContentRequest(
		new Request('https://decks.example.com/content/corrupt-deck/'),
		env
	);
	assert.equal(res.status, 410);
	assert.equal(r2Queried, false);
});
