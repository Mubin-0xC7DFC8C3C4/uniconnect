/** Thin typed client for the student's own profile/dashboard endpoints. */
import {
  getMyDashboard as getMyDashboardFn,
  getMyProfile as getMyProfileFn,
  type MyDashboard,
  type MyProfile,
} from "@/lib/student/functions";

export type { MyDashboard, MyProfile };

export function fetchMyProfile(): Promise<MyProfile> {
  return getMyProfileFn();
}

export function fetchMyDashboard(): Promise<MyDashboard> {
  return getMyDashboardFn();
}
