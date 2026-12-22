import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { handleCreateSkillPresentation } from '@/lib/skill-presentations-handler';

export const POST: APIRoute = async ({ request }) => {
	return handleCreateSkillPresentation(request, env);
};
