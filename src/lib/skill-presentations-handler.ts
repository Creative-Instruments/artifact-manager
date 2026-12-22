import {
	loadDefaultExpirationSetting,
	resolveDefaultExpirationTimestamp,
} from './presentation-expiration.ts';
import {
	SKILL_API_MAX_REQUEST_BYTES,
	deleteAllUnderContentPrefix,
	preparePresentationFiles,
	writePreparedPresentationFiles,
} from './presentation-r2.ts';
import {
	httpStatusForPutFilesError,
	requireSkillJsonRequest,
	skillApiJson,
} from './skill-api-request.ts';
import {
	parseCreateSkillPresentationBody,
	parseUpdateSkillPresentationBody,
} from './skill-presentations-payload.ts';
import { isAllowedSlugParam } from './slug-username.ts';

export type SkillPresentationsEnv = {
	DB: D1Database;
	BUCKET: R2Bucket;
	SKILL_API_TOKEN?: string;
};

type ReadJsonBodyResult = { ok: true; value: unknown } | { ok: false; response: Response };

async function readSkillJsonBody(
	request: Request,
	maxBytes: number = SKILL_API_MAX_REQUEST_BYTES
): Promise<ReadJsonBodyResult> {
	const contentLength = request.headers.get('Content-Length');
	if (contentLength !== null) {
		const trimmed = contentLength.trim();
		if (/^\d+$/.test(trimmed) && Number(trimmed) > maxBytes) {
			return {
				ok: false,
				response: skillApiJson({ error: `Request body exceeds ${maxBytes} bytes.` }, 413),
			};
		}
	}

	if (!request.body) {
		return {
			ok: false,
			response: skillApiJson({ error: 'Invalid JSON or request body too large.' }, 400),
		};
	}

	const reader = request.body.getReader();
	const decoder = new TextDecoder();
	let text = '';
	let totalBytes = 0;

	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			totalBytes += value.byteLength;
			if (totalBytes > maxBytes) {
				void reader.cancel().catch(() => {});
				return {
					ok: false,
					response: skillApiJson({ error: `Request body exceeds ${maxBytes} bytes.` }, 413),
				};
			}
			text += decoder.decode(value, { stream: true });
		}
		text += decoder.decode();
	} catch {
		return {
			ok: false,
			response: skillApiJson({ error: 'Invalid JSON or request body too large.' }, 400),
		};
	} finally {
		reader.releaseLock();
	}

	try {
		return { ok: true, value: JSON.parse(text) };
	} catch {
		return {
			ok: false,
			response: skillApiJson({ error: 'Invalid JSON or request body too large.' }, 400),
		};
	}
}

export async function handleCreateSkillPresentation(
	request: Request,
	env: SkillPresentationsEnv
): Promise<Response> {
	const gate = await requireSkillJsonRequest(request, env.SKILL_API_TOKEN);
	if (gate) return gate;

	const bodyResult = await readSkillJsonBody(request);
	if (!bodyResult.ok) return bodyResult.response;

	const parsed = await parseCreateSkillPresentationBody(bodyResult.value);
	if (!parsed.ok) {
		return skillApiJson({ error: parsed.error }, 400);
	}

	const { slug, name, access, expiresAt, expiresAtProvided, files } = parsed.value;
	const prepared = preparePresentationFiles(slug, files);
	if (!prepared.ok) {
		return skillApiJson(
			{ error: prepared.error.detail },
			httpStatusForPutFilesError(prepared.error)
		);
	}

	const db = env.DB;
	const bucket = env.BUCKET;

	const nowDate = new Date();
	const now = nowDate.toISOString();
	let effectiveExpiresAt = expiresAt;
	if (!expiresAtProvided) {
		const defaultPreset = await loadDefaultExpirationSetting(db);
		effectiveExpiresAt = resolveDefaultExpirationTimestamp(defaultPreset, nowDate);
	}

	try {
		await db
			.prepare(
				'INSERT INTO presentations (slug, name, username, password, uploaded_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)'
			)
			.bind(slug, name, access.username, access.passwordHash, now, effectiveExpiresAt)
			.run();
	} catch {
		return skillApiJson({ error: 'Presentation slug already exists.' }, 409);
	}

	await deleteAllUnderContentPrefix(bucket, slug);
	await writePreparedPresentationFiles(bucket, prepared.files);

	return skillApiJson({ ok: true, slug, name, expiresAt: effectiveExpiresAt }, 201);
}

export async function handleUpdateSkillPresentation(
	request: Request,
	slug: string | undefined,
	env: SkillPresentationsEnv
): Promise<Response> {
	const gate = await requireSkillJsonRequest(request, env.SKILL_API_TOKEN);
	if (gate) return gate;

	if (!slug || !isAllowedSlugParam(slug)) {
		return skillApiJson({ error: 'Invalid slug.' }, 400);
	}

	const bodyResult = await readSkillJsonBody(request);
	if (!bodyResult.ok) return bodyResult.response;

	const parsed = await parseUpdateSkillPresentationBody(bodyResult.value);
	if (!parsed.ok) {
		return skillApiJson({ error: parsed.error }, 400);
	}

	const { name, access, expiresAt, expiresAtProvided, files } = parsed.value;
	const prepared = preparePresentationFiles(slug, files);
	if (!prepared.ok) {
		return skillApiJson(
			{ error: prepared.error.detail },
			httpStatusForPutFilesError(prepared.error)
		);
	}

	const db = env.DB;
	const bucket = env.BUCKET;

	const now = new Date().toISOString();
	const setClauses = ['name = ?'];
	const bindings: unknown[] = [name];

	if (access !== undefined) {
		setClauses.push('username = ?', 'password = ?');
		bindings.push(access.username, access.passwordHash);
	}

	setClauses.push('uploaded_at = ?');
	bindings.push(now);

	if (expiresAtProvided) {
		setClauses.push('expires_at = ?');
		bindings.push(expiresAt);
	}

	bindings.push(slug);
	const updateResult = await db
		.prepare(`UPDATE presentations SET ${setClauses.join(', ')} WHERE slug = ?`)
		.bind(...bindings)
		.run();

	if (Number(updateResult?.meta?.changes ?? 0) === 0) {
		return skillApiJson({ error: 'Presentation not found.' }, 404);
	}

	let effectiveExpiresAt: string | null = expiresAt;
	if (!expiresAtProvided) {
		const row = await db
			.prepare('SELECT expires_at FROM presentations WHERE slug = ?')
			.bind(slug)
			.first<{ expires_at?: string | null }>();
		effectiveExpiresAt = row?.expires_at ?? null;
	}

	await deleteAllUnderContentPrefix(bucket, slug);
	await writePreparedPresentationFiles(bucket, prepared.files);

	return skillApiJson({ ok: true, slug, name, expiresAt: effectiveExpiresAt }, 200);
}
