import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { handleUpdateSkillPresentation } from '@/lib/skill-presentations-handler';

export const PUT: APIRoute = async ({ params, request }) => {
	return handleUpdateSkillPresentation(request, params.slug, env);
};
