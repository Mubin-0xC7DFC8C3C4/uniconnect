import { Link } from "@tanstack/react-router";
import {
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  GraduationCap,
  Menu,
  Moon,
  Sun,
  Users,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { EmptyState } from "@/components/empty-state";
import { fetchPublicCatalog, type PublicCatalog } from "@/lib/catalog/client";
import { useAppStore } from "@/lib/store";
import { resolvedTheme, type ThemeChoice } from "@/lib/theme";

type CatalogStatus = "loading" | "ready" | "error";

function useResolvedTheme(theme: ThemeChoice) {
  const [value, setValue] = useState<"light" | "dark">("light");
  useEffect(() => {
    const read = () => setValue(resolvedTheme(theme));
    read();
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener("change", read);
    return () => media.removeEventListener("change", read);
  }, [theme]);
  return value;
}

function personInitials(name: string): string {
  return name
    .split(" ")
    .filter((part) => !part.endsWith("."))
    .slice(0, 2)
    .map((p) => p[0])
    .join("");
}

export function LandingPage() {
  const theme = useAppStore((state) => state.theme);
  const setTheme = useAppStore((state) => state.setTheme);
  const resolved = useResolvedTheme(theme);

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [expandedFacultyIndex, setExpandedFacultyIndex] = useState<number | null>(0);
  const [catalog, setCatalog] = useState<PublicCatalog | null>(null);
  const [catalogStatus, setCatalogStatus] = useState<CatalogStatus>("loading");
  const courseScrollerRef = useRef<HTMLDivElement | null>(null);

  const loadCatalog = () => {
    setCatalogStatus("loading");
    fetchPublicCatalog()
      .then((data) => {
        setCatalog(data);
        setCatalogStatus("ready");
      })
      .catch(() => {
        setCatalogStatus("error");
      });
  };

  useEffect(() => {
    loadCatalog();
  }, []);

  const counts = catalog?.counts;
  const allCountsZero =
    counts !== undefined &&
    counts.departments === 0 &&
    counts.courses === 0 &&
    counts.faculty === 0 &&
    counts.publishedItems === 0;

  function scrollToSection(sectionId: string) {
    setMobileMenuOpen(false);
    const el = document.getElementById(sectionId);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  function scrollCourses(direction: "left" | "right") {
    const node = courseScrollerRef.current;
    if (!node) return;
    const distance = direction === "left" ? -340 : 340;
    node.scrollBy({ left: distance, behavior: "smooth" });
  }

  return (
    <div className="min-h-dvh bg-bg text-fg">
      {/* =========================================================
          1. HERO + TRANSPARENT TOP NAVBAR
         ========================================================= */}
      <div className="relative overflow-hidden border-b border-line">
        {/* University Campus Background Image */}
        <div aria-hidden className="pointer-events-none absolute inset-x-0 top-14 bottom-0 z-0">
          <img
            src="/university-bg.jpg"
            alt=""
            className="h-full w-full object-cover object-top opacity-90 dark:opacity-65"
          />
          <div className="absolute inset-0 bg-gradient-to-r from-bg via-bg/75 to-transparent" />
          <div className="absolute inset-0 bg-gradient-to-t from-bg via-transparent to-transparent" />
        </div>

        <header className="relative z-20 border-b border-line/60 bg-bg/45 backdrop-blur-md">
          <div className="container-app flex items-center justify-between gap-4 px-4 py-3.5 md:px-8">
            <Link to="/" className="flex items-center gap-3">
              <span className="inline-flex size-9 items-center justify-center border border-line bg-surface/85 font-semibold tracking-tight text-fg r-sm">
                U
              </span>
              <span className="type-sm font-medium text-fg">UniConnect</span>
            </Link>

            <nav aria-label="Landing Navigation" className="hidden items-center gap-6 md:flex">
              <button
                type="button"
                onClick={() => scrollToSection("about")}
                className="type-sm text-muted transition-ui hover:text-fg"
              >
                About Us
              </button>
              <button
                type="button"
                onClick={() => scrollToSection("courses")}
                className="type-sm text-muted transition-ui hover:text-fg"
              >
                Course
              </button>
              <button
                type="button"
                onClick={() => scrollToSection("instructors")}
                className="type-sm text-muted transition-ui hover:text-fg"
              >
                Instructor
              </button>

              <div className="h-4 w-px bg-line" aria-hidden />

              <button
                type="button"
                onClick={() => setTheme(resolved === "dark" ? "light" : "dark")}
                className="inline-flex size-9 items-center justify-center r-md text-muted hover:bg-sunken/80 hover:text-fg"
                aria-label={resolved === "dark" ? "Switch to light theme" : "Switch to dark theme"}
              >
                {resolved === "dark" ? <Sun size={17} strokeWidth={1.75} /> : <Moon size={17} strokeWidth={1.75} />}
              </button>

              <Link
                to="/login"
                className="inline-flex h-10 items-center justify-center border border-line bg-surface/85 px-4 type-sm font-medium text-fg r-md transition-ui hover:bg-sunken"
              >
                Log in
              </Link>
              <Link
                to="/register"
                className="inline-flex h-10 items-center justify-center bg-fg px-4 type-sm font-medium text-bg r-md transition-ui hover:opacity-90"
              >
                Sign up
              </Link>
            </nav>

            <div className="flex items-center gap-2 md:hidden">
              <button
                type="button"
                onClick={() => setTheme(resolved === "dark" ? "light" : "dark")}
                className="inline-flex size-10 items-center justify-center r-md hover:bg-sunken/80"
                aria-label="Toggle theme"
              >
                {resolved === "dark" ? <Sun size={18} strokeWidth={1.75} /> : <Moon size={18} strokeWidth={1.75} />}
              </button>
              <button
                type="button"
                onClick={() => setMobileMenuOpen((v) => !v)}
                className="inline-flex size-10 items-center justify-center r-md hover:bg-sunken/80"
                aria-label="Toggle menu"
              >
                {mobileMenuOpen ? <X size={18} /> : <Menu size={18} />}
              </button>
            </div>
          </div>

          {mobileMenuOpen ? (
            <div className="border-t border-line bg-surface px-4 py-4 md:hidden">
              <div className="flex flex-col gap-3">
                <button
                  type="button"
                  onClick={() => scrollToSection("about")}
                  className="py-1.5 text-left type-sm text-fg"
                >
                  About Us
                </button>
                <button
                  type="button"
                  onClick={() => scrollToSection("courses")}
                  className="py-1.5 text-left type-sm text-fg"
                >
                  Course
                </button>
                <button
                  type="button"
                  onClick={() => scrollToSection("instructors")}
                  className="py-1.5 text-left type-sm text-fg"
                >
                  Instructor
                </button>
                <div className="mt-2 flex gap-2 border-t border-line pt-3">
                  <Link
                    to="/login"
                    className="inline-flex h-10 flex-1 items-center justify-center border border-line bg-surface px-4 type-sm font-medium text-fg r-md"
                  >
                    Log in
                  </Link>
                  <Link
                    to="/register"
                    className="inline-flex h-10 flex-1 items-center justify-center bg-fg px-4 type-sm font-medium text-bg r-md"
                  >
                    Sign up
                  </Link>
                </div>
              </div>
            </div>
          ) : null}
        </header>

        <section className="relative z-10 container-app flex min-h-[32rem] flex-col justify-center px-4 py-14 md:px-8 md:py-20">
          <div className="max-w-2xl py-6">
            <h1 className="type-4xl font-semibold tracking-tight text-fg">
              Excellence in academic organisation.
            </h1>
            <p className="measure mt-5 type-base text-muted">
              Manage your semester courses, daily class schedules, faculty advisories, and academic
              transcripts seamlessly from anywhere.
            </p>
            {catalog?.session ? (
              <p className="mt-4 type-sm text-muted">
                Current session: {catalog.session.name} · {catalog.session.term} {catalog.session.year}
              </p>
            ) : null}

            <div className="mt-8 flex flex-wrap items-center gap-3">
              <Link
                to="/login"
                className="inline-flex h-11 items-center justify-center bg-fg px-6 type-sm font-medium text-bg r-md transition-ui hover:opacity-90"
              >
                Log in
              </Link>
              <Link
                to="/register"
                className="inline-flex h-11 items-center justify-center border border-line bg-surface/85 px-6 type-sm font-medium text-fg backdrop-blur-sm r-md transition-ui hover:bg-sunken"
              >
                Sign up
              </Link>
            </div>
          </div>
        </section>
      </div>

      {/* =========================================================
          2. ABOUT US SECTION ("UniConnect at a glance")
         ========================================================= */}
      <section id="about" className="scroll-mt-20 border-b border-line bg-bg py-16 md:py-24">
        <div className="container-app px-4 md:px-8">
          <div className="mx-auto max-w-2xl text-center">
            <p className="type-label">About Us</p>
            <h2 className="mt-2 type-2xl text-fg">UniConnect at a glance</h2>
            <p className="mt-3 type-base text-muted">
              Built as a focused academic hub connecting students, faculty instructors, and departmental schedules in
              one structured environment.
            </p>
          </div>

          <div className="mt-12 grid items-center gap-10 md:grid-cols-2">
            <div className="border border-line bg-sunken p-8 r-lg">
              <div className="flex items-center gap-3 text-fg">
                <GraduationCap size={26} strokeWidth={1.75} />
                <span className="type-label text-muted">Academic Workspace</span>
              </div>
              <h3 className="mt-4 type-xl text-fg">Structured learning for every semester</h3>
              <p className="mt-3 type-sm text-muted">
                From daily class routines and sessional labs to faculty announcements and exam calendars, UniConnect
                keeps essential university workflows clear and distraction-free.
              </p>
              <div className="mt-6 grid grid-cols-2 gap-3 border-t border-line pt-6">
                <div className="border border-line bg-surface p-3.5 r-md">
                  <BookOpen size={18} className="text-fg" />
                  <p className="mt-2 type-sm font-medium text-fg">Course Catalogue</p>
                  <p className="mt-0.5 type-xs text-muted">Credit &amp; syllabus tracking</p>
                </div>
                <div className="border border-line bg-surface p-3.5 r-md">
                  <Users size={18} className="text-fg" />
                  <p className="mt-2 type-sm font-medium text-fg">Faculty Mentorship</p>
                  <p className="mt-0.5 type-xs text-muted">Direct instructor updates</p>
                </div>
              </div>
            </div>

            {catalogStatus === "loading" ? (
              <p className="type-sm text-muted" role="status">
                Loading catalogue figures…
              </p>
            ) : catalogStatus === "error" ? (
              <div>
                <p className="type-sm text-muted">
                  Catalogue figures could not be loaded. Please try again.
                </p>
                <button
                  type="button"
                  onClick={loadCatalog}
                  className="mt-4 inline-flex h-10 items-center justify-center border border-line bg-surface px-4 type-sm font-medium text-fg r-md transition-ui hover:bg-sunken"
                >
                  Try again
                </button>
              </div>
            ) : counts ? (
              <div>
                <dl className="divide-y divide-line border-y border-line">
                  <div className="py-5">
                    <dt className="type-2xl tabular-nums text-fg">{counts.departments}</dt>
                    <dd className="mt-1 type-sm text-muted">Departments in the catalogue</dd>
                  </div>
                  <div className="py-5">
                    <dt className="type-2xl tabular-nums text-fg">{counts.courses}</dt>
                    <dd className="mt-1 type-sm text-muted">Courses offered in the current session</dd>
                  </div>
                  <div className="py-5">
                    <dt className="type-2xl tabular-nums text-fg">{counts.faculty}</dt>
                    <dd className="mt-1 type-sm text-muted">Approved faculty members</dd>
                  </div>
                  <div className="py-5">
                    <dt className="type-2xl tabular-nums text-fg">{counts.publishedItems}</dt>
                    <dd className="mt-1 type-sm text-muted">Published routines and results</dd>
                  </div>
                </dl>
                {allCountsZero ? (
                  <p className="mt-4 type-sm text-muted">
                    Catalogue data is still being added — check back soon.
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      </section>

      {/* =========================================================
          3. COURSES SECTION
         ========================================================= */}
      <section id="courses" className="scroll-mt-20 border-b border-line bg-surface py-16 md:py-24">
        <div className="container-app px-4 md:px-8">
          <div className="flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
            <div>
              <p className="type-label">Curriculum</p>
              <h2 className="mt-1 type-2xl text-fg">Courses</h2>
              {catalog?.session ? (
                <p className="mt-1 type-sm text-muted">
                  {catalog.session.name} · {catalog.session.term} {catalog.session.year}
                </p>
              ) : null}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => scrollCourses("left")}
                className="inline-flex size-10 items-center justify-center border border-line bg-bg text-fg r-md transition-ui hover:bg-sunken"
                aria-label="Scroll courses left"
              >
                <ChevronLeft size={18} />
              </button>
              <button
                type="button"
                onClick={() => scrollCourses("right")}
                className="inline-flex size-10 items-center justify-center border border-line bg-bg text-fg r-md transition-ui hover:bg-sunken"
                aria-label="Scroll courses right"
              >
                <ChevronRight size={18} />
              </button>
            </div>
          </div>

          {catalogStatus === "loading" ? (
            <p className="mt-8 type-sm text-muted" role="status">
              Loading courses…
            </p>
          ) : catalogStatus === "error" ? (
            <div className="mt-8">
              <EmptyState
                title="Courses could not be loaded"
                body="Something went wrong while loading the course catalogue. Please try again."
              />
              <button
                type="button"
                onClick={loadCatalog}
                className="mt-4 inline-flex h-10 items-center justify-center border border-line bg-bg px-4 type-sm font-medium text-fg r-md transition-ui hover:bg-sunken"
              >
                Try again
              </button>
            </div>
          ) : catalog && catalog.courses.length === 0 ? (
            <div className="mt-8">
              <EmptyState
                title="No courses published yet"
                body="The course catalogue is empty for now. New offerings will appear here once they are published."
              />
            </div>
          ) : catalog ? (
            <div
              ref={courseScrollerRef}
              className="mt-8 flex snap-x snap-mandatory gap-5 overflow-x-auto pb-2 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            >
              {catalog.courses.map((course) => {
                const detailParts: string[] = [];
                if (course.credit !== null) {
                  detailParts.push(`${course.credit} credit${course.credit === 1 ? "" : "s"}`);
                }
                if (course.type) {
                  detailParts.push(course.type);
                }
                const termLine =
                  course.sessionName ?? (detailParts.length > 0 ? detailParts.join(" · ") : "Session to be confirmed");
                return (
                  <article
                    key={course.code}
                    className="flex w-72 shrink-0 snap-start flex-col justify-between border border-line bg-bg p-5 r-lg transition-ui hover:border-fg/40"
                  >
                    <div>
                      <div className="flex h-36 flex-col justify-between border border-line bg-sunken p-4 r-md">
                        <span className="w-fit border border-line bg-surface px-2.5 py-1 type-xs font-medium text-fg r-sm">
                          {course.code}
                        </span>
                        <p className="type-xs text-muted">{termLine}</p>
                      </div>

                      <h3 className="mt-4 type-base font-medium text-fg">{course.title}</h3>
                      {course.department ? (
                        <p className="mt-1.5 type-xs text-muted">{course.department}</p>
                      ) : null}
                      {detailParts.length > 0 ? (
                        <p className="mt-1 type-xs text-muted">{detailParts.join(" · ")}</p>
                      ) : null}
                    </div>

                    <div className="mt-5 border-t border-line pt-3">
                      <p className="type-xs text-faint">Faculty</p>
                      <p className="mt-0.5 type-sm text-fg">
                        {course.facultyName ?? "Faculty assignment pending"}
                      </p>
                      {course.facultyDesignation ? (
                        <p className="mt-0.5 type-xs text-muted">{course.facultyDesignation}</p>
                      ) : null}
                    </div>
                  </article>
                );
              })}

              <Link
                to="/login"
                className="group flex w-64 shrink-0 snap-start flex-col items-center justify-center border border-dashed border-line bg-sunken/70 p-6 text-center r-lg transition-ui hover:border-fg hover:bg-sunken"
              >
                <span className="inline-flex size-12 items-center justify-center border border-line bg-surface text-fg r-pill transition-ui group-hover:translate-x-1">
                  <ArrowRight size={20} strokeWidth={1.75} />
                </span>
                <span className="mt-4 type-base font-medium text-fg">Show All Courses</span>
                <span className="mt-1 type-xs text-muted">Sign in to view full catalogue</span>
              </Link>
            </div>
          ) : null}
        </div>
      </section>

      {/* =========================================================
          4. INSTRUCTOR SPOTLIGHT SECTION
         ========================================================= */}
      <section
        id="instructors"
        className="scroll-mt-20 border-b border-line bg-[#14140F] py-16 text-[#F5F4F0] md:py-24"
      >
        <div className="container-app px-4 md:px-8">
          <div className="mx-auto max-w-2xl text-center">
            <p className="type-label text-[#A9A69C]">Faculty Directory</p>
            <h2 className="mt-2 type-2xl text-[#F5F4F0]">Instructor spotlight</h2>
            <p className="mt-3 type-base text-[#A9A69C]">
              We enable students to unlock their academic potential with structured courses and dedicated faculty
              instructors.
            </p>
          </div>

          {catalogStatus === "loading" ? (
            <p className="mx-auto mt-10 max-w-3xl type-sm text-[#A9A69C]" role="status">
              Loading faculty directory…
            </p>
          ) : catalogStatus === "error" ? (
            <div className="mx-auto mt-10 max-w-3xl">
              <p className="type-sm text-[#A9A69C]">
                The faculty directory could not be loaded. Please try again.
              </p>
              <button
                type="button"
                onClick={loadCatalog}
                className="mt-4 inline-flex h-10 items-center justify-center border border-white/20 bg-white/10 px-4 type-sm font-medium text-[#F5F4F0] r-md transition-ui hover:bg-[#F5F4F0] hover:text-[#14140F]"
              >
                Try again
              </button>
            </div>
          ) : catalog && catalog.faculty.length === 0 ? (
            <div className="mx-auto mt-10 max-w-3xl border border-dashed border-white/20 px-4 py-8 r-md">
              <p className="type-sm font-medium text-[#F5F4F0]">No faculty members listed yet</p>
              <p className="mt-2 max-w-prose type-sm text-[#A9A69C]">
                Approved faculty members will appear here once they join the platform.
              </p>
            </div>
          ) : catalog ? (
            <>
              <div className="mx-auto mt-10 flex max-w-3xl flex-col gap-3">
                {catalog.faculty.map((person, index) => {
                  const isOpen = expandedFacultyIndex === index;
                  const subtitle = [person.designation, person.department]
                    .filter((part): part is string => part !== null && part !== "")
                    .join(" · ");

                  return (
                    <div key={`${person.name}-${index}`} className="overflow-hidden border border-line bg-surface text-fg r-md">
                      <button
                        type="button"
                        onClick={() => setExpandedFacultyIndex(isOpen ? null : index)}
                        aria-expanded={isOpen}
                        className="flex w-full items-center justify-between gap-4 px-5 py-4 text-left transition-ui hover:bg-sunken/60"
                      >
                        <div className="flex items-center gap-4">
                          <span className="inline-flex size-11 shrink-0 items-center justify-center border border-line bg-sunken type-sm font-medium text-fg r-md">
                            {personInitials(person.name)}
                          </span>
                          <div>
                            <p className="type-base font-medium text-fg">{person.name}</p>
                            {subtitle ? <p className="type-xs text-muted">{subtitle}</p> : null}
                          </div>
                        </div>
                        <ChevronDown
                          size={18}
                          className={`shrink-0 text-muted transition-transform duration-200 ${isOpen ? "rotate-180" : ""}`}
                        />
                      </button>

                      {isOpen ? (
                        <div className="border-t border-line bg-bg px-5 py-4">
                          {person.coursesTaught.length > 0 ? (
                            <p className="type-xs text-faint">
                              <strong className="font-medium text-fg">Courses:</strong>{" "}
                              {person.coursesTaught.join(", ")}
                            </p>
                          ) : (
                            <p className="type-sm text-muted">No courses listed yet.</p>
                          )}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>

              <div className="mt-12 flex justify-center">
                <Link
                  to="/login"
                  className="group inline-flex h-11 items-center gap-2 border border-white/20 bg-white/10 px-6 type-sm font-medium text-[#F5F4F0] r-pill transition-ui hover:bg-[#F5F4F0] hover:text-[#14140F]"
                >
                  <span>Show all instructors</span>
                  <ArrowUpRight
                    size={16}
                    strokeWidth={1.75}
                    className="transition-transform duration-200 group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
                  />
                </Link>
              </div>
            </>
          ) : null}
        </div>
      </section>

      {/* =========================================================
          5. FOOTER
         ========================================================= */}
      <footer className="border-t border-white/10 bg-[#14140F] py-14 text-[#A9A69C] md:py-16">
        <div className="container-app flex flex-col justify-between gap-8 px-4 sm:flex-row sm:items-center md:px-8">
          <div className="space-y-2">
            <div className="flex items-center gap-2.5">
              <span className="inline-flex size-7 items-center justify-center border border-white/15 bg-white/10 type-xs font-semibold text-[#F5F4F0] r-sm">
                U
              </span>
              <span className="type-sm font-medium text-[#F5F4F0]">UniConnect</span>
            </div>
            <p className="type-xs text-[#A9A69C]">
              © 2026 UniConnect · Metropolitan University Student Academic Portal.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-6">
            <button
              type="button"
              onClick={() => scrollToSection("about")}
              className="type-sm font-medium text-[#F5F4F0] transition-ui hover:text-[#A9A69C]"
            >
              About Us
            </button>
          </div>
        </div>
      </footer>
    </div>
  );
}
