import { AsyncLocalStorage } from 'node:async_hooks';

const ROBOTS_DIRECTIVES = 'noindex, nofollow';
const requestPolicy = new AsyncLocalStorage<boolean>();

export function runWithNoIndex<T>(enabled: boolean, render: () => T): T {
	return requestPolicy.run(enabled, render);
}

export function robotsMetaContent(): string | null {
	return requestPolicy.getStore() === true ? ROBOTS_DIRECTIVES : null;
}

export type NoIndexReadResult =
	| { ok: true; noIndex: boolean }
	| { ok: false; noIndex: true; error: string };

export async function readNoIndexSetting(db: Pick<D1Database, 'prepare'>): Promise<NoIndexReadResult> {
	try {
		const row = await db.prepare('SELECT noindex_enabled FROM settings WHERE id = 1')
			.first<{ noindex_enabled: number }>();
		return {
			ok: true,
			noIndex: row == null ? true : row.noindex_enabled !== 0,
		};
	} catch {
		// Preserve noindex if the settings database is unavailable.
		return {
			ok: false,
			noIndex: true,
			error: 'Could not read the search visibility setting from the database. Ensure all D1 migrations have been applied.',
		};
	}
}

export async function loadNoIndex(db: Pick<D1Database, 'prepare'>): Promise<boolean> {
	return (await readNoIndexSetting(db)).noIndex;
}

export async function saveNoIndex(db: Pick<D1Database, 'prepare'>, enabled: boolean): Promise<void> {
	const result = await db.prepare(
		'INSERT INTO settings (id, noindex_enabled) VALUES (1, ?) ' +
		'ON CONFLICT(id) DO UPDATE SET noindex_enabled = excluded.noindex_enabled'
	).bind(enabled ? 1 : 0).run();
	if (!result.success) {
		throw new Error('Could not save the search indexing setting.');
	}
}

export function withNoIndex(response: Response): Response {
	const decorated = new Response(response.body, response);
	decorated.headers.set('X-Robots-Tag', ROBOTS_DIRECTIVES);
	return decorated;
}

export function withAssetIndexing(asset: Response, noIndex: boolean): Response {
	const response = new Response(asset.body, asset);
	// Cached assets need to see policy changes even when their bytes have not changed.
	response.headers.set('Cache-Control', 'no-cache');
	response.headers.set('X-Robots-Tag', noIndex ? ROBOTS_DIRECTIVES : 'all');
	return response;
}
