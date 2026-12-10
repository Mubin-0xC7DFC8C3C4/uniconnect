import { Building2, FileText, Lock, Mail, Users } from "lucide-react";
import { useEffect, useState } from "react";
import { fetchMyProfile, type MyProfile } from "@/lib/student/client";
import { formatDateLabel, initials } from "@/lib/format";
import { EmptyState } from "@/components/empty-state";

export function ProfilePage() {
  const [profile, setProfile] = useState<MyProfile | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchMyProfile()
      .then((res) => {
        if (cancelled) return;
        setProfile(res);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Could not load your profile.");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (error) {
    return (
      <EmptyState
        title="Your profile could not be loaded."
        body={`Please try again later. (${error})`}
      />
    );
  }

  if (profile === null) {
    return <p className="type-sm text-muted">Loading your profile…</p>;
  }

  const displayName = profile.name ?? "Student";
  const batchSection = [profile.batch, profile.section ? `Section ${profile.section}` : null]
    .filter(Boolean)
    .join(" · ");

  return (
    <div className="grid items-start gap-8 lg:grid-cols-[19rem_minmax(0,1fr)] lg:gap-10">
      {/* LEFT SIDEBAR: PROFILE IDENTITY (READ-ONLY) */}
      <aside className="flex flex-col gap-5">
        <div className="flex items-center gap-5 lg:flex-col lg:items-start">
          <div className="flex size-24 items-center justify-center border border-line bg-sunken type-2xl font-medium text-fg r-pill sm:size-28 lg:size-64 lg:text-5xl">
            {initials(displayName)}
          </div>
          <div className="lg:w-full">
            <h1 className="type-2xl font-medium text-fg">{displayName}</h1>
            <p className="mt-0.5 type-base text-muted">{profile.studentId ?? "Student ID not recorded"}</p>
          </div>
        </div>

        <ul className="space-y-2.5 border-t border-line pt-4 type-sm text-muted">
          <li className="flex items-center gap-2.5">
            <Building2 size={15} strokeWidth={1.75} className="shrink-0 text-faint" />
            <span className="truncate text-fg">{profile.department ?? "Department not recorded"}</span>
          </li>
          {batchSection ? (
            <li className="flex items-center gap-2.5">
              <Users size={15} strokeWidth={1.75} className="shrink-0 text-faint" />
              <span>{batchSection}</span>
            </li>
          ) : null}
          <li className="flex items-center gap-2.5">
            <Mail size={15} strokeWidth={1.75} className="shrink-0 text-faint" />
            <span className="truncate">{profile.email ?? "Email not recorded"}</span>
          </li>
        </ul>
      </aside>

      {/* RIGHT MAIN AREA: REGISTRAR RECORD */}
      <main className="flex flex-col gap-8">
        <section className="overflow-hidden border border-line bg-surface r-lg">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-sunken px-4 py-3 md:px-6">
            <div className="flex items-center gap-2 type-xs font-medium text-fg">
              <FileText size={14} strokeWidth={1.75} className="text-muted" />
              <span>{profile.studentId ?? "ACADEMIC_RECORD"}</span>
              <span className="text-faint">/</span>
              <span>ACADEMIC_RECORD.md</span>
            </div>
            <span className="inline-flex items-center gap-1.5 border border-line bg-surface px-2.5 py-0.5 text-[11px] font-medium text-muted r-pill">
              <Lock size={11} strokeWidth={1.75} />
              Registrar Locked
            </span>
          </div>

          <div className="p-5 md:p-6">
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-line pb-4">
              <div>
                <p className="type-label">Institutional Identity</p>
                <h2 className="mt-1 type-xl text-fg">{profile.department ?? "Department not recorded"}</h2>
              </div>
              <span className="type-xs text-muted">{profile.sessionName ?? ""}</span>
            </div>

            <dl className="mt-5 grid grid-cols-1 gap-x-6 gap-y-5 sm:grid-cols-2 md:grid-cols-3">
              <RecordField label="Department" value={profile.department ?? "Not recorded"} />
              <RecordField label="Batch" value={profile.batch ?? "Not recorded"} />
              <RecordField label="Section" value={profile.section ?? "Not recorded"} />
              <RecordField label="Student ID" value={profile.studentId ?? "Not recorded"} />
              <RecordField label="Email" value={profile.email ?? "Not recorded"} />
              <RecordField label="Session" value={profile.sessionName ?? "Not recorded"} />
              <RecordField label="Status" value={profile.status ?? "Not recorded"} />
              <RecordField
                label="Enrollment"
                value={profile.enrolled ? "Enrolled" : "Not enrolled"}
              />
              <RecordField
                label="Activated"
                value={profile.activatedAt ? formatDateLabel(profile.activatedAt) : "Not recorded"}
              />
            </dl>

            <p className="mt-6 border-t border-line pt-4 type-xs text-faint">
              Identity and enrollment records originate from the university registrar and cannot be modified here. If
              any detail is wrong, contact the university administration.
            </p>
          </div>
        </section>
      </main>
    </div>
  );
}

function RecordField({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="type-label">{label}</dt>
      <dd className="mt-1 type-sm font-medium text-fg">{value}</dd>
    </div>
  );
}
