/**
 * Faculty API client (Phase 2 Stage A).
 *
 * Adapted from the Faculty module's frontend/src/lib/api.ts. In
 * UniConnect the browser is authenticated by the host's session cookie,
 * so requests use `credentials: "include"` and no auth header. The
 * module's `x-dev-user` header and demo login are NOT shipped: there is
 * no dev-user concept in UniConnect and demo Classroom data must never
 * appear in production.
 *
 * All calls go to `/api/faculty` (mounted by Stage B — see
 * hidden_files/stage-b-integration-notes.md).
 */
import { useCallback, useEffect, useState } from "react";

export const FACULTY_API_BASE = "/api/faculty";

export class FacultyApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : "Something went wrong";
}

export async function facultyApi<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${FACULTY_API_BASE}${path}`, {
    method,
    credentials: "include",
    headers: body !== undefined ? { "content-type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  if (!res.ok) {
    const err = (json?.error ?? {}) as Record<string, unknown>;
    throw new FacultyApiError(
      res.status,
      typeof err.code === "string" ? err.code : "ERROR",
      typeof err.message === "string" ? err.message : `Request failed (${res.status})`,
    );
  }
  return json as T;
}

export const facultyGet = <T = unknown>(path: string) => facultyApi<T>("GET", path);
export const facultyPost = <T = unknown>(path: string, body?: unknown) =>
  facultyApi<T>("POST", path, body);
export const facultyPut = <T = unknown>(path: string, body?: unknown) =>
  facultyApi<T>("PUT", path, body);
export const facultyPatch = <T = unknown>(path: string, body?: unknown) =>
  facultyApi<T>("PATCH", path, body);

export async function facultyDownload(path: string, fallbackName: string): Promise<void> {
  const res = await fetch(`${FACULTY_API_BASE}${path}`, { credentials: "include" });
  if (!res.ok) {
    const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const err = (j?.error ?? {}) as Record<string, unknown>;
    throw new FacultyApiError(
      res.status,
      typeof err.code === "string" ? err.code : "ERROR",
      typeof err.message === "string" ? err.message : "Download failed",
    );
  }
  const cd = res.headers.get("content-disposition") ?? "";
  const name = /filename="([^"]+)"/.exec(cd)?.[1] ?? fallbackName;
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export interface LoadState<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
  reload: () => Promise<void>;
}

/** Minimal data loader (mirrors the module's useLoad). */
export function useFacultyLoad<T>(fn: () => Promise<T>, deps: unknown[]): LoadState<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await fn());
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { data, error, loading, reload };
}

export function fmtDate(value: string | null | undefined): string {
  if (!value) return "—";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleString();
}
