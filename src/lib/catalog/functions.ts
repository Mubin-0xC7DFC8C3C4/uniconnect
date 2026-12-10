/**
 * Client-safe `createServerFn` wrappers for the public catalogue and
 * the student's own courses. Handlers dynamically import the
 * server-only implementations. The catalogue read carries no auth
 * middleware (the landing page is public); the student read requires
 * a session (`authMiddleware`) and an `active` student profile
 * (checked inside the impl via `requireActiveStudent`).
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import type { MyCourses, PublicCatalog } from "./server";

export type { MyCourse, MyCourses, PublicCatalog, PublicCourse, PublicFaculty, PublicSession } from "./server";

async function catalogDb(): Promise<{
  query: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
}> {
  const { getSql } = await import("../db");
  const sql = await getSql();
  return { query: async (text, params = []) => sql.query(text, params) };
}

export const getPublicCatalog = createServerFn({ method: "GET" }).handler(
  async (): Promise<PublicCatalog> => {
    const { getPublicCatalogImpl } = await import("./server");
    return getPublicCatalogImpl({ db: await catalogDb() });
  },
);

export const getMyCourses = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<MyCourses> => {
    const { getMyCoursesImpl } = await import("./server");
    return getMyCoursesImpl(context.userId, { db: await catalogDb() });
  });
