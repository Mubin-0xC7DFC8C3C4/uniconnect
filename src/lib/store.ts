import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import {
  defaultProfile,
  emptyProfile,
  seedComplaints,
  type Complaint,
  type ComplaintCategory,
  type DemoProfile,
} from "@/data/demo";
import { isDemoDataEnabled } from "@/lib/demo-data";
import { THEME_STORAGE_KEY, type ThemeChoice } from "@/lib/theme";

export type NotifPrefs = {
  academic: boolean;
  routine: boolean;
  announcements: boolean;
  events: boolean;
  results: boolean;
};

const defaultPrefs: NotifPrefs = {
  academic: true,
  routine: true,
  announcements: true,
  events: true,
  results: true,
};

type Content = {
  /**
   * In-memory cache ONLY: true after the backend has confirmed a session
   * (login page, after Better Auth + the session gate) and false after
   * sign-out. It is NEVER persisted (see `partialize` below) and NEVER an
   * independent gate — route guards re-check the verified backend session
   * on every navigation (`src/routes/_app.tsx`, `src/routes/admin/index.tsx`).
   * A stale `true` restored from an older browser's storage is forced back
   * to false on rehydrate (see `merge` below).
   */
  signedIn: boolean;
  theme: ThemeChoice;
  profile: DemoProfile;
  readNoticeIds: string[];
  readNotificationIds: string[];
  complaints: Complaint[];
  registrations: string[];
  prefs: NotifPrefs;
};

const defaultContent = (): Content => ({
  signedIn: false,
  theme: "system",
  profile: defaultProfile,
  readNoticeIds: [],
  readNotificationIds: [],
  complaints: seedComplaints,
  registrations: [],
  prefs: defaultPrefs,
});

type Store = Content & {
  hydrated: boolean;
  setHydrated: () => void;
  signIn: () => void;
  signOut: () => void;
  setTheme: (theme: ThemeChoice) => void;
  updateProfile: (patch: Partial<DemoProfile>) => void;
  markNoticeRead: (id: string) => void;
  markNotificationRead: (id: string) => void;
  markNotificationsRead: (ids: string[]) => void;
  addComplaint: (input: { category: ComplaintCategory; subject: string; description: string }) => void;
  withdrawComplaint: (id: string) => void;
  toggleRegistration: (eventId: string) => void;
  updateComplaintStatus: (id: string, status: Complaint["status"]) => void;
  deleteComplaint: (id: string) => void;
  setPrefs: (patch: Partial<NotifPrefs>) => void;
  resetDemo: () => void;
};

const memoryStorage = {
  getItem: () => null,
  setItem: () => undefined,
  removeItem: () => undefined,
};

export const useAppStore = create<Store>()(
  persist(
    (set) => ({
      ...defaultContent(),
      hydrated: false,
      setHydrated: () => set({ hydrated: true }),
      signIn: () => set({ signedIn: true }),
      signOut: () => set({ signedIn: false }),
      setTheme: (theme) => set({ theme }),
      updateProfile: (patch) => set((state) => ({ profile: { ...state.profile, ...patch } })),
      markNoticeRead: (id) =>
        set((state) => ({
          readNoticeIds: state.readNoticeIds.includes(id)
            ? state.readNoticeIds
            : [...state.readNoticeIds, id],
        })),
      markNotificationRead: (id) =>
        set((state) => ({
          readNotificationIds: state.readNotificationIds.includes(id)
            ? state.readNotificationIds
            : [...state.readNotificationIds, id],
        })),
      markNotificationsRead: (ids) =>
        set((state) => ({
          readNotificationIds: Array.from(new Set([...state.readNotificationIds, ...ids])),
        })),
      addComplaint: (input) =>
        set((state) => ({
          complaints: [
            {
              id: `local-${Date.now()}`,
              category: input.category,
              subject: input.subject.trim(),
              description: input.description.trim(),
              createdAt: new Date().toISOString(),
              status: "pending",
              source: "you",
            },
            ...state.complaints,
          ],
        })),
      withdrawComplaint: (id) =>
        set((state) => ({
          complaints: state.complaints.filter(
            (item) => !(item.id === id && item.source === "you" && item.status === "pending"),
          ),
        })),
      toggleRegistration: (eventId) =>
        set((state) => ({
          registrations: state.registrations.includes(eventId)
            ? state.registrations.filter((id) => id !== eventId)
            : [...state.registrations, eventId],
        })),
      updateComplaintStatus: (id, status) =>
        set((state) => ({
          complaints: state.complaints.map((item) =>
            item.id === id ? { ...item, status } : item,
          ),
        })),
      deleteComplaint: (id) =>
        set((state) => ({
          complaints: state.complaints.filter((item) => item.id !== id),
        })),
      setPrefs: (patch) => set((state) => ({ prefs: { ...state.prefs, ...patch } })),
      resetDemo: () =>
        set((state) => ({
          ...defaultContent(),
          theme: state.theme,
          signedIn: state.signedIn,
        })),
    }),
    {
      name: THEME_STORAGE_KEY,
      skipHydration: true,
      storage: createJSONStorage(() =>
        typeof window === "undefined" ? memoryStorage : localStorage,
      ),
      merge: (persistedState, currentState) => {
        const persisted = (persistedState as Partial<Content>) ?? {};
        const isLegacyProfile =
          persisted.profile?.name === "Rahim Ahmed" ||
          persisted.profile?.studentId === "DEMO-2022-0148";

        // Stream C (demo gating): when demo data is OFF, a seed profile
        // persisted in localStorage by an earlier dev session must NOT
        // survive — the store starts blank instead.
        if (!isDemoDataEnabled()) {
          return { ...currentState, ...persisted, profile: emptyProfile, signedIn: false };
        }
        return {
          ...currentState,
          ...persisted,
          // `signedIn` is never persisted (see `partialize`): an older
          // browser may still hold a stored `true` — never restore it, or
          // a signed-out visitor would look signed in until a route guard
          // bounced them. The session gate re-establishes it after login.
          signedIn: false,
          profile: isLegacyProfile || !persisted.profile ? defaultProfile : persisted.profile,
        };
      },
      partialize: (state) => ({
        // NOTE: `signedIn` is deliberately NOT persisted — it is only an
        // in-memory cache of a backend-confirmed session.
        theme: state.theme,
        profile: state.profile,
        readNoticeIds: state.readNoticeIds,
        readNotificationIds: state.readNotificationIds,
        complaints: state.complaints,
        registrations: state.registrations,
        prefs: state.prefs,
      }),
    },
  ),
);