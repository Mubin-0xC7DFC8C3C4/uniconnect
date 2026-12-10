/**
 * Mount glue for the Faculty module API (Phase 2 Stage A).
 *
 * Adapts a web `Request` to the module's framework-agnostic
 * `handle(rawRequest)` and maps the `ApiResponse` back to a `Response`.
 * Mounted at `/api/faculty` — the module's `handle()` expects the mount
 * prefix already removed from `path`.
 *
 * Auth comes from the host's verified Better Auth session (cookie or
 * bearer token) via UniConnectAuthAdapter — never from body/query/
 * headers. CSRF is enforced in depth by the module router (Origin must
 * match the app origin on non-GET requests); the host route must ALSO
 * apply its own CSRF/same-site check when it is registered (Stage B
 * integration note).
 *
 * This file is intentionally NOT a route: registering it touches
 * src/routes/*, which is in the Phase 1 push delta. Stage B registers
 * it (see hidden_files/stage-b-integration-notes.md).
 */
import type { RawRequest } from "./adapters/interfaces.ts";
import { createUniConnectFacultyApi } from "./adapters.ts";
import type { Deps } from "./services/context.ts";

export const FACULTY_API_PREFIX = "/api/faculty";

export interface FacultyMount {
  handle(request: Request): Promise<Response>;
  googleConfigured: boolean;
}

export function createFacultyMount(
  overrides: Partial<Deps> & {
    env?: Record<string, string | undefined>;
    auth?: import("./adapters/interfaces.ts").AuthAdapter;
  } = {},
): FacultyMount {
  const api = createUniConnectFacultyApi(overrides);
  return {
    googleConfigured: api.googleConfigured,
    async handle(request: Request): Promise<Response> {
      const url = new URL(request.url);
      let path = url.pathname;
      if (path.startsWith(FACULTY_API_PREFIX)) path = path.slice(FACULTY_API_PREFIX.length) || "/";
      const query: Record<string, string> = {};
      url.searchParams.forEach((v, k) => {
        query[k] = v;
      });
      const headers: Record<string, string | undefined> = {};
      request.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      let body: unknown;
      const contentType = request.headers.get("content-type") ?? "";
      if (request.method !== "GET" && request.method !== "HEAD") {
        const text = await request.text();
        if (text) {
          if (contentType.toLowerCase().includes("application/json")) {
            try {
              body = JSON.parse(text);
            } catch {
              return Response.json(
                { error: { code: "VALIDATION_FAILED", message: "Request body must be valid JSON" } },
                { status: 400 },
              );
            }
          } else {
            body = text;
          }
        }
      }
      const raw: RawRequest = {
        method: request.method,
        path,
        query,
        headers,
        body,
        ip: request.headers.get("x-forwarded-for")?.split(",")[0]?.trim(),
      };
      const res = await api.handle(raw);
      if (res.redirect) {
        return new Response(null, { status: res.status, headers: { location: res.redirect } });
      }
      if (res.csv) {
        return new Response(res.csv.csv, {
          status: res.status,
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": `attachment; filename="${res.csv.filename}"`,
            // NEW-2 (P-9 final review): CSV downloads must not be cached
            // — the XLSX branch already sets no-store below; the CSV
            // branch was missing it.
            "cache-control": "no-store",
          },
        });
      }
      if (res.xlsx) {
        return new Response(res.xlsx.buffer as unknown as BodyInit, {
          status: res.status,
          headers: {
            "content-type":
              "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "content-disposition": `attachment; filename="${res.xlsx.filename}"`,
            "cache-control": "no-store",
          },
        });
      }
      return Response.json(res.json ?? {}, { status: res.status });
    },
  };
}
