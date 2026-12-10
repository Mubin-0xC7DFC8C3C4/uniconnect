/** Thin typed client for catalogue endpoints. */
import {
  getMyCourses as getMyCoursesFn,
  getPublicCatalog as getPublicCatalogFn,
  type MyCourses,
  type PublicCatalog,
} from "@/lib/catalog/functions";

export type { MyCourse, MyCourses, PublicCatalog, PublicCourse, PublicFaculty, PublicSession } from "@/lib/catalog/functions";

export function fetchPublicCatalog(): Promise<PublicCatalog> {
  return getPublicCatalogFn();
}

export function fetchMyCourses(): Promise<MyCourses> {
  return getMyCoursesFn();
}
