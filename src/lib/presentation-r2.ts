import { normalizeContentRelativePath } from './r2-path.ts';

/** Guardrails for Skill API JSON payloads (Worker request body limits still apply). */
export const SKILL_API_MAX_FILES = 200;
export const SKILL_API_MAX_DECODED_BYTES_PER_FILE = 15 * 1024 * 1024;
export const SKILL_API_MAX_TOTAL_DECODED_BYTES = 15 * 1024 * 1024;
export const SKILL_API_MAX_REQUEST_BYTES = 22 * 1024 * 1024;
export const SKILL_API_MAX_KEY_BYTES = 1024;

/** Maximum single-file upload size via the admin multipart endpoint (50 MiB). */
export const ADMIN_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;

const UTF8_ENCODER = new TextEncoder();

export type SkillPresentationFileInput = {
	path: string;
	contentType?: string;
	data: string;
};

function contentPrefix(slug: string): string {
	return `content/${slug}/`;
}

/** List all keys under `content/{slug}/` and delete (paginated). */
export async function deleteAllUnderContentPrefix(bucket: R2Bucket, slug: string): Promise<void> {
	const prefix = contentPrefix(slug);
	let cursor: string | undefined;
	for (;;) {
		const page = await bucket.list({ prefix, cursor });
		for (const obj of page.objects) {
			await bucket.delete(obj.key);
		}
		if (!page.truncated) break;
		cursor = page.cursor;
	}
}

function estimateBase64DecodedBytes(cleaned: string): number {
	const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
	return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
}

function decodeBase64File(
	data: string,
	maxFileBytes: number,
	maxRemainingBytes: number
):
	| { ok: true; bytes: Uint8Array }
	| { ok: false; reason: 'invalid' | 'file_too_large' | 'total_too_large' } {
	const cleaned = data.replace(/[\t\n\f\r ]+/g, '');
	if (cleaned.length === 0) return { ok: true, bytes: new Uint8Array(0) };

	const estimatedBytes = estimateBase64DecodedBytes(cleaned);
	if (estimatedBytes > maxFileBytes) return { ok: false, reason: 'file_too_large' };
	if (estimatedBytes > maxRemainingBytes) return { ok: false, reason: 'total_too_large' };

	try {
		const binary = atob(cleaned);
		const out = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) {
			out[i] = binary.charCodeAt(i);
		}
		return { ok: true, bytes: out };
	} catch {
		return { ok: false, reason: 'invalid' };
	}
}

export type PutFilesError = {
	kind: 'bad_path' | 'bad_base64' | 'too_many_files' | 'file_too_large';
	detail: string;
};

export type PreparedPresentationFile = {
	key: string;
	bytes: Uint8Array;
	httpMetadata?: { contentType: string };
};

export type PreparePresentationFilesResult =
	| { ok: true; files: PreparedPresentationFile[] }
	| { ok: false; error: PutFilesError };

/** Purely validates paths, key lengths, duplicates, size budgets, and base64 before any D1 or R2 mutation. */
export function preparePresentationFiles(
	slug: string,
	files: SkillPresentationFileInput[]
): PreparePresentationFilesResult {
	if (files.length > SKILL_API_MAX_FILES) {
		return {
			ok: false,
			error: {
				kind: 'too_many_files',
				detail: `At most ${SKILL_API_MAX_FILES} files per request.`,
			},
		};
	}
	const base = contentPrefix(slug);
	const seenKeys = new Set<string>();
	const prepared: PreparedPresentationFile[] = [];
	let totalDecodedBytes = 0;

	for (const f of files) {
		const rel = normalizeContentRelativePath(f.path);
		if (rel === null) {
			return {
				ok: false,
				error: { kind: 'bad_path', detail: `Invalid path: ${JSON.stringify(f.path)}` },
			};
		}
		const key = `${base}${rel}`;
		if (UTF8_ENCODER.encode(key).length > SKILL_API_MAX_KEY_BYTES) {
			return {
				ok: false,
				error: {
					kind: 'bad_path',
					detail: `Object key exceeds ${SKILL_API_MAX_KEY_BYTES} UTF-8 bytes for path ${JSON.stringify(rel)}.`,
				},
			};
		}
		if (seenKeys.has(key)) {
			return {
				ok: false,
				error: {
					kind: 'bad_path',
					detail: `Duplicate file path: ${JSON.stringify(rel)}.`,
				},
			};
		}
		seenKeys.add(key);

		const remainingBudget = SKILL_API_MAX_TOTAL_DECODED_BYTES - totalDecodedBytes;
		const decoded = decodeBase64File(
			f.data,
			SKILL_API_MAX_DECODED_BYTES_PER_FILE,
			remainingBudget
		);
		if (!decoded.ok) {
			if (decoded.reason === 'file_too_large') {
				return {
					ok: false,
					error: {
						kind: 'file_too_large',
						detail: `Decoded file exceeds ${SKILL_API_MAX_DECODED_BYTES_PER_FILE} bytes for path ${JSON.stringify(rel)}.`,
					},
				};
			}
			if (decoded.reason === 'total_too_large') {
				return {
					ok: false,
					error: {
						kind: 'file_too_large',
						detail: `Total decoded files exceed ${SKILL_API_MAX_TOTAL_DECODED_BYTES} bytes.`,
					},
				};
			}
			return {
				ok: false,
				error: {
					kind: 'bad_base64',
					detail: `Invalid base64 for path ${JSON.stringify(rel)}.`,
				},
			};
		}
		totalDecodedBytes += decoded.bytes.length;

		const httpMetadata =
			typeof f.contentType === 'string' && f.contentType.trim().length > 0
				? { contentType: f.contentType.trim() }
				: undefined;
		prepared.push({ key, bytes: decoded.bytes, httpMetadata });
	}
	return { ok: true, files: prepared };
}

/** Writes already-validated files to R2. Caller must clear prefix first for full replace. */
export async function writePreparedPresentationFiles(
	bucket: R2Bucket,
	files: PreparedPresentationFile[]
): Promise<void> {
	for (const f of files) {
		await bucket.put(
			f.key,
			f.bytes,
			f.httpMetadata ? { httpMetadata: f.httpMetadata } : undefined
		);
	}
}
