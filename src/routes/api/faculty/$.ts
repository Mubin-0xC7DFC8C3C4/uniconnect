/**
 * Faculty API mount (`/api/faculty/**`).
 *
 * Thin wiring for `src/lib/faculty/mount.server.ts`
 * (`createFacultyMount`, prefix `/api/faculty`): every request is
 * forwarded to `mount.handle(request)` unchanged. Two CSRF layers:
 * - the HOST same-site check below (`checkSameSiteRequest` — the same
 *   guard `authMiddleware` applies to server functions, applied here
 *   explicitly to this route's `Request` because route handlers do not
 *   run through that middleware), which also covers scripted
 *   cross-site GETs;
 * - the MODULE router's own Origin check (non-GET requests must carry
 *   an Origin matching the app origin), enforced inside `mount.handle`.
 *
 * Auth comes from the host's verified Better Auth session (cookie or
 * bearer token) via `UniConnectAuthAdapter` — never from body/query/
 * headers. The handler logic lives in `handleFacultyApiRequest`
 * (exported for tests) so the route file itself stays a thin wiring
 * layer; tests inject a stub mount, production uses the shared mount
 * (created lazily, once — the adapters memoise the DB pool).
 */
import { createFileRoute } from "@tanstack/react-router";
import {
  checkSameSiteRequest,
  configuredPublicOrigin,
  CrossSiteRequestError,
  RENDER_ORIGIN,
} from "../../../lib/auth/isolation.server.ts";
import { createFacultyMount, type FacultyMount } from "../../../lib/faculty/mount.server.ts";

let sharedMount: FacultyMount | null = null;

function getSharedMount(): FacultyMount {
  sharedMount ??= createFacultyMount();
  return sharedMount;
}

/**
 * Host same-site check + mount forward. A scripted cross-site /
 * sibling request gets 403 `FORBIDDEN` before the mount sees it; the
 * mount's own Origin check is the second layer for non-GET requests.
 */
export async function handleFacultyApiRequest(
  request: Request,
  mount?: FacultyMount,
): Promise<Response> {
  try {
    const h = request.headers;
    checkSameSiteRequest({
      requestUrl: request.url,
      method: request.method,
      origin: h.get("origin"),
      referer: h.get("referer"),
      secFetchSite: h.get("sec-fetch-site"),
      secFetchMode: h.get("sec-fetch-mode"),
      secFetchDest: h.get("sec-fetch-dest"),
      configuredOrigin: configuredPublicOrigin(),
      deploymentOrigins: [RENDER_ORIGIN],
    });
  } catch (err) {
    if (err instanceof CrossSiteRequestError) {
      return Response.json(
        { error: { code: "FORBIDDEN", message: "Cross-site request blocked" } },
        { status: 403 },
      );
    }
    throw err;
  }
  return (mount ?? getSharedMount()).handle(request);
}

export const Route = createFileRoute("/api/faculty/$")({
  server: {
    handlers: {
      GET: ({ request }: { request: Request }) => handleFacultyApiRequest(request),
      POST: ({ request }: { request: Request }) => handleFacultyApiRequest(request),
      PUT: ({ request }: { request: Request }) => handleFacultyApiRequest(request),
      PATCH: ({ request }: { request: Request }) => handleFacultyApiRequest(request),
    },
  },
});
