import { handle } from '@astrojs/cloudflare/handler';
import { loadNoIndex, runWithNoIndex, withAssetIndexing, withNoIndex } from './lib/robots.ts';

export default {
	async fetch(request, env, context) {
		// Preserve the asset lookup's method and validators without consuming an upload body.
		const assetRequest = new Request(request.url, { method: request.method, headers: request.headers });
		const [noIndex, asset] = await Promise.all([
			loadNoIndex(env.DB),
			env.ASSETS
				? env.ASSETS.fetch(assetRequest)
				: Promise.resolve(new Response(null, { status: 404 })),
		]);
		if (asset.status !== 404) {
			return withAssetIndexing(asset, noIndex);
		}
		const response = await runWithNoIndex(noIndex, () => handle(request, env, context));
		return noIndex ? withNoIndex(response) : response;
	},
} satisfies ExportedHandler<Env>;
