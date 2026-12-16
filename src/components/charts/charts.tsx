/**
 * Lightweight inline-SVG charts (D11) — minimalist, theme-aware via
 * the design tokens, no chart library. Every chart also states its
 * numbers in text (legend / value labels / aria-label), so nothing
 * is conveyed by colour alone. Empty data renders a plain message,
 * never a broken chart. Shared: the faculty attendance page (owned
 * elsewhere) can reuse AttendanceBreakdownChart as-is.
 */
import type { AttendanceBreakdown, GpaPoint, GradeCount } from "./chart-data";

const ACCENT = "var(--accent)";
const DANGER = "var(--danger)";
const LATE = "#D97706"; // amber bar fill; readable on light and dark surfaces
const GRID = "var(--border)";
const LABEL = "var(--text-muted)";
const VALUE = "var(--text)";

function ChartCard({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section className="rounded-xl border border-line bg-surface p-6" aria-label={title}>
      <h2 className="type-base font-semibold text-fg">{title}</h2>
      <div className="mt-4">{children}</div>
    </section>
  );
}

/** GPA by semester — vertical bars on the 0-4 scale. */
export function GpaBySemesterChart({ points }: { points: GpaPoint[] }) {
  if (points.length === 0) {
    return (
      <ChartCard title="GPA by semester">
        <p className="type-sm text-muted">No semester GPA to show yet.</p>
      </ChartCard>
    );
  }
  const w = 560;
  const h = 220;
  const padL = 32;
  const padB = 36;
  const padT = 24;
  const plotW = w - padL - 12;
  const plotH = h - padB - padT;
  const slot = plotW / points.length;
  const barW = Math.min(56, slot * 0.55);
  const y = (gpa: number) => padT + plotH * (1 - gpa / 4);
  const summary = points.map((p) => `${p.label}: ${p.gpa.toFixed(2)}`).join(", ");
  return (
    <ChartCard title="GPA by semester">
      <svg
        viewBox={`0 0 ${w} ${h}`}
        className="w-full"
        role="img"
        aria-label={`GPA by semester. ${summary}`}
      >
        {[0, 2, 4].map((tick) => (
          <g key={tick}>
            <line x1={padL} x2={w - 12} y1={y(tick)} y2={y(tick)} stroke={GRID} strokeWidth="1" />
            <text x={padL - 6} y={y(tick) + 4} textAnchor="end" fontSize="11" fill={LABEL}>
              {tick.toFixed(1)}
            </text>
          </g>
        ))}
        {points.map((p, i) => {
          const cx = padL + slot * i + slot / 2;
          return (
            <g key={`${p.label}-${i}`}>
              <rect
                x={cx - barW / 2}
                y={y(p.gpa)}
                width={barW}
                height={Math.max(2, padT + plotH - y(p.gpa))}
                rx="3"
                fill={ACCENT}
              />
              <text x={cx} y={y(p.gpa) - 6} textAnchor="middle" fontSize="12" fontWeight="600" fill={VALUE}>
                {p.gpa.toFixed(2)}
              </text>
              <text x={cx} y={h - 12} textAnchor="middle" fontSize="11" fill={LABEL}>
                {p.label.length > 18 ? `${p.label.slice(0, 17)}…` : p.label}
              </text>
            </g>
          );
        })}
      </svg>
    </ChartCard>
  );
}

/** Grade distribution — horizontal bars with counts. */
export function GradeDistributionChart({
  counts,
  title = "Grade distribution",
}: {
  counts: GradeCount[];
  title?: string;
}) {
  if (counts.length === 0) {
    return (
      <ChartCard title={title}>
        <p className="type-sm text-muted">No grades to show yet.</p>
      </ChartCard>
    );
  }
  const max = Math.max(...counts.map((c) => c.count));
  const summary = counts.map((c) => `${c.grade}: ${c.count}`).join(", ");
  return (
    <ChartCard title={title}>
      <ul className="space-y-2" aria-label={`${title}. ${summary}`}>
        {counts.map((c) => (
          <li key={c.grade} className="flex items-center gap-3 type-sm">
            <span className="w-8 shrink-0 font-medium text-fg">{c.grade}</span>
            <span className="h-4 flex-1 overflow-hidden rounded bg-sunken">
              <span
                className="block h-full rounded"
                style={{
                  width: `${max > 0 ? (c.count / max) * 100 : 0}%`,
                  background: c.grade === "F" ? DANGER : ACCENT,
                }}
              />
            </span>
            <span className="w-10 shrink-0 text-right tabular-nums text-muted">{c.count}</span>
          </li>
        ))}
      </ul>
    </ChartCard>
  );
}

/** Present / late / absent — one stacked bar plus a text legend. */
export function AttendanceBreakdownChart({ data }: { data: AttendanceBreakdown }) {
  if (data.total === 0) {
    return (
      <ChartCard title="Attendance breakdown">
        <p className="type-sm text-muted">No classes recorded yet.</p>
      </ChartCard>
    );
  }
  const segments = [
    { label: "Present", count: data.present, color: ACCENT },
    { label: "Late", count: data.late, color: LATE },
    { label: "Absent", count: data.absent, color: DANGER },
  ].filter((s) => s.count > 0);
  const summary = segments.map((s) => `${s.label} ${s.count}`).join(", ");
  return (
    <ChartCard title="Attendance breakdown">
      <div
        className="flex h-6 w-full overflow-hidden rounded-md border border-line"
        role="img"
        aria-label={`Attendance breakdown: ${summary}, out of ${data.total} classes.`}
      >
        {segments.map((s) => (
          <div
            key={s.label}
            style={{ width: `${(s.count / data.total) * 100}%`, background: s.color }}
          />
        ))}
      </div>
      <ul className="mt-4 flex flex-wrap gap-x-6 gap-y-2 type-sm">
        {[
          { label: "Present", count: data.present, color: ACCENT },
          { label: "Late", count: data.late, color: LATE },
          { label: "Absent", count: data.absent, color: DANGER },
        ].map((s) => (
          <li key={s.label} className="flex items-center gap-2">
            <span className="inline-block h-3 w-3 rounded-sm" style={{ background: s.color }} aria-hidden="true" />
            <span className="text-fg">{s.label}</span>
            <span className="tabular-nums text-muted">
              {s.count} ({Math.round((s.count / data.total) * 1000) / 10}%)
            </span>
          </li>
        ))}
      </ul>
      {data.attendedPct !== null ? (
        <p className="mt-3 type-sm text-muted">
          Attended (present or late):{" "}
          <strong className="text-fg tabular-nums">{data.attendedPct}%</strong> of {data.total}{" "}
          recorded classes.
        </p>
      ) : null}
    </ChartCard>
  );
}
