import { useEffect, useMemo, useState } from "react";
import { fetchMyCourses, type MyCourse, type MyCourses } from "@/lib/catalog/client";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";
import { TextInput } from "@/components/ui/field";
import { cn } from "@/lib/cn";

export function CoursesPage({ initialCourseId }: { initialCourseId?: string }) {
  const [data, setData] = useState<MyCourses | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [selectedCode, setSelectedCode] = useState<string | null>(initialCourseId ?? null);

  useEffect(() => {
    let cancelled = false;
    fetchMyCourses()
      .then((res) => {
        if (cancelled) return;
        setData(res);
        if (initialCourseId && res.courses.some((course) => course.code === initialCourseId)) {
          setSelectedCode(initialCourseId);
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Could not load your courses.");
      });
    return () => {
      cancelled = true;
    };
  }, [initialCourseId]);

  const filtered = useMemo(() => {
    const courses = data?.courses ?? [];
    const needle = query.trim().toLowerCase();
    if (!needle) return courses;
    return courses.filter((course) =>
      `${course.code} ${course.title} ${course.facultyName ?? ""}`.toLowerCase().includes(needle),
    );
  }, [query, data]);

  const selected =
    filtered.find((course) => course.code === selectedCode) ??
    data?.courses.find((course) => course.code === selectedCode) ??
    filtered[0] ??
    null;

  return (
    <div className="flex flex-col gap-8">
      <PageHeader
        kicker="Academic Catalog"
        title="Courses"
        lede="The courses you are enrolled in for the current academic session, with faculty assignments and credit weighting."
      />
      {error ? (
        <EmptyState
          title="Your courses could not be loaded."
          body={`Please try again later. (${error})`}
        />
      ) : data === null ? (
        <p className="type-sm text-muted">Loading your courses…</p>
      ) : !data.enrolled || data.courses.length === 0 ? (
        <EmptyState
          title="You are not enrolled in any courses yet."
          body="Once the university enrols you in a section for the current session, your courses will appear here."
        />
      ) : (
        <div className="grid items-start gap-8 lg:grid-cols-[18rem_minmax(0,1fr)]">
          <div>
            <p className="type-sm text-muted">
              {data.courses.length} {data.courses.length === 1 ? "course" : "courses"} ·{" "}
              {data.totalCredits} total credits
            </p>
            <label htmlFor="course-search" className="mt-4 block type-label">
              Filter
            </label>
            <TextInput
              id="course-search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Code, title, or instructor"
              className="mt-2"
            />
            <ul className="mt-4 border-t border-line" role="listbox" aria-label="Courses">
              {filtered.length === 0 ? (
                <li className="py-4 type-sm text-muted">No courses match your filter.</li>
              ) : (
                filtered.map((course) => {
                  const active = selected?.code === course.code;
                  return (
                    <li key={course.code}>
                      <button
                        type="button"
                        role="option"
                        aria-selected={active}
                        onClick={() => setSelectedCode(course.code)}
                        className={cn(
                          "flex min-h-11 w-full flex-col items-start border-b border-line py-3 text-left",
                          active ? "text-fg" : "text-muted hover:text-fg",
                        )}
                      >
                        <span className="type-sm font-medium">{course.title}</span>
                        <span className="type-xs">{course.code}</span>
                      </button>
                    </li>
                  );
                })
              )}
            </ul>
          </div>
          {selected ? <CourseDetail course={selected} /> : null}
        </div>
      )}
    </div>
  );
}

function CourseDetail({ course }: { course: MyCourse }) {
  return (
    <article>
      <p className="type-label">{course.code}</p>
      <h2 className="mt-2 type-xl text-fg">{course.title}</h2>
      <dl className="mt-6 grid gap-px bg-line sm:grid-cols-2">
        <Meta label="Credits" value={course.credit === null ? "Not recorded" : String(course.credit)} />
        <Meta label="Section" value={course.sectionName ?? "Not assigned"} />
        <Meta label="Instructor" value={course.facultyName ?? "Faculty assignment pending"} />
        <Meta label="Format" value={course.type} />
        <Meta label="Department" value={course.department ?? "Not recorded"} />
        <Meta label="Session" value={course.sessionName ?? "Not recorded"} />
        <Meta label="Semester" value={course.semesterName ?? "Not recorded"} />
        <Meta label="Batch" value={course.batchNo === null ? "Not recorded" : String(course.batchNo)} />
        <Meta label="Room" value={course.room ?? "Not assigned"} />
      </dl>
      <p className="mt-6 type-sm text-muted">
        Weekly meeting times and the syllabus outline are not published for this course yet.
      </p>
    </article>
  );
}

function Meta({ label, value }: { label: string; value: string }) {
  return (
    <div className="bg-bg px-4 py-4">
      <dt className="type-label">{label}</dt>
      <dd className="mt-2 type-sm font-medium text-fg">{value}</dd>
    </div>
  );
}
