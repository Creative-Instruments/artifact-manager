# Skill API Operations Runbook

Bearer-authenticated JSON API for creating presentations and fully replacing their R2 content. Same contract as [README.md](../README.md#skill-api-bearer-token); this page is for operators.

## Base URL (origin)

Use the deployed Worker hostname with **HTTPS**:

- **Production example**: `https://presentations.example.com`
- **Local dev**: whatever host `npx wrangler dev` prints (often `http://localhost:8787` or `http://localhost:4321`).

All Skill API paths are under `/admin/api/v1/skill/`.

## Secret: `SKILL_API_TOKEN`

The Worker reads **`SKILL_API_TOKEN`** from the environment (never commit it).

| Context | How to set |
| --- | --- |
| **Production / preview Workers** | `npx wrangler secret put SKILL_API_TOKEN` in this repo; paste the token when prompted. |
| **Local `wrangler dev`** | Add to **`.dev.vars`** in the project root (gitignored). Example: `SKILL_API_TOKEN=your-local-token` |

Treat the token like a production API key—only people or automation systems that may create or overwrite presentations should hold it.

## Rotation

1. Generate a new random token (e.g. `openssl rand -hex 32`).
2. `npx wrangler secret put SKILL_API_TOKEN` and paste the **new** value.
3. Update any automation or agent environment (`PRESENTATIONS_SKILL_API_TOKEN`) to the new value.

Old tokens stop working immediately once the secret is updated.

## What the token can do

Anyone with a valid Bearer token can:

- **Create** a new presentation (`POST /admin/api/v1/skill/presentations`).
- **Fully replace** an existing presentation’s metadata and **all** files under `content/{slug}/` (`PUT /admin/api/v1/skill/presentations/{slug}`).
- **Shared comments note:** Top-level paths starting with `__comments` are reserved for the Shared Comments API and rejected with `400`. Passing `"access": { "mode": "public" }` on a presentation that already has Shared Comments makes those existing comments readable to anyone with the link. Republishing via `PUT` preserves existing comments (and pins whose page ETag changed rematch by unique slide heading or display a `"Left on an earlier version"` badge). To allow `/comments-bar.js` to attach when Shared Comments are enabled in Admin, upload top-level HTML files as UTF-8 `text/html` without `Content-Encoding` or `Content-Disposition: attachment`, and if using a deck `<meta http-equiv="Content-Security-Policy">`, permit `'self'` for `script-src` and `connect-src`, plus `style-src 'unsafe-inline'` for the Shadow DOM stylesheet.

## Troubleshooting

| HTTP | Meaning |
| --- | --- |
| `503` | `SKILL_API_TOKEN` is not set on the Worker (configure secret or `.dev.vars`). |
| `401` | Missing `Authorization: Bearer`, wrong token, or malformed header. |
| `415` | Request `Content-Type` is not `application/json`. |

## Related docs

- Agent instructions: [skills/presentations-manager/SKILL.md](../skills/presentations-manager/SKILL.md)
