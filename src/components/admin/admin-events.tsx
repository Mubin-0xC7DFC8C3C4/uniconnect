/**
 * Events & notices Admin (migration 0033).
 *
 * The single Admin CRUD + publish workflow for the campus events and
 * notices that the public landing page and the student Events /
 * Notices pages consume. Items start as drafts and are invisible
 * everywhere until explicitly published; publishing, unpublishing
 * (back to draft), archiving and deleting are separate, audited
 * actions. There is no second store: this list, the landing page and
 * the student pages all read the same `events_news` table.
 */
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { SelectInput, TextArea, TextInput } from "@/components/ui/field";
import { formatDateLabel } from "@/lib/format";
import {
  createAdminEventsNews,
  deleteAdminEventsNews,
  fetchAdminEventsNews,
  setAdminEventsNewsStatus,
  updateAdminEventsNews,
  type AdminEventNewsRow,
  type EventNewsInput,
  type EventNewsKind,
  type EventNewsStatus,
} from "@/lib/events-news/client";

function statusBadge(status: EventNewsStatus): string {
  switch (status) {
    case "published":
      return "border-emerald-500/30 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400";
    case "archived":
      return "border-line bg-sunken text-muted";
    default:
      return "border-amber-500/30 bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-400";
  }
}

/** datetime-local value (YYYY-MM-DDTHH:mm) from an ISO string. */
function toLocalInput(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface FormState {
  kind: EventNewsKind;
  title: string;
  body: string;
  category: string;
  venue: string;
  startsAt: string;
  endsAt: string;
}

const EMPTY_FORM: FormState = {
  kind: "notice",
  title: "",
  body: "",
  category: "",
  venue: "",
  startsAt: "",
  endsAt: "",
};

function formFromRow(row: AdminEventNewsRow): FormState {
  return {
    kind: row.kind,
    title: row.title,
    body: row.body,
    category: row.category ?? "",
    venue: row.venue ?? "",
    startsAt: toLocalInput(row.startsAt),
    endsAt: toLocalInput(row.endsAt),
  };
}

function formToInput(form: FormState): EventNewsInput {
  return {
    kind: form.kind,
    title: form.title,
    body: form.body,
    category: form.category.trim() || null,
    venue: form.venue.trim() || null,
    startsAt: form.startsAt ? new Date(form.startsAt).toISOString() : null,
    endsAt: form.endsAt ? new Date(form.endsAt).toISOString() : null,
  };
}

export function AdminEventsPage() {
  const [items, setItems] = useState<AdminEventNewsRow[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [kindFilter, setKindFilter] = useState<"all" | EventNewsKind>("all");
  const [statusFilter, setStatusFilter] = useState<"all" | EventNewsStatus>("all");
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<AdminEventNewsRow | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<AdminEventNewsRow | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchAdminEventsNews();
      setItems(res.items);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Could not load events and notices.";
      setError(message);
      toast.error(message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function openCreate() {
    setEditing(null);
    setForm(EMPTY_FORM);
    setFormOpen(true);
  }

  function openEdit(row: AdminEventNewsRow) {
    setEditing(row);
    setForm(formFromRow(row));
    setFormOpen(true);
  }

  async function saveForm() {
    if (!form.title.trim()) {
      toast.error("A title is required.");
      return;
    }
    setSaving(true);
    try {
      const input = formToInput(form);
      if (editing) {
        await updateAdminEventsNews(editing.id, input);
        toast.success("Saved.");
      } else {
        await createAdminEventsNews(input);
        toast.success("Draft created. Publish it when it is ready to go public.");
      }
      setFormOpen(false);
      await load();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Could not save.");
    } finally {
      setSaving(false);
    }
  }

  async function changeStatus(row: AdminEventNewsRow, status: EventNewsStatus) {
    try {
      await setAdminEventsNewsStatus(row.id, status);
      toast.success(
        status === "published"
          ? "Published — it is now visible on the landing page and student portal."
          : status === "archived"
            ? "Archived — it is no longer public."
            : "Moved back to draft — it is no longer public.",
      );
      await load();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Could not change status.");
    }
  }

  async function removeRow(row: AdminEventNewsRow) {
    try {
      await deleteAdminEventsNews(row.id);
      toast.success("Deleted.");
      setConfirmDelete(null);
      await load();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Could not delete.");
    }
  }

  const visible = (items ?? []).filter(
    (item) =>
      (kindFilter === "all" || item.kind === kindFilter) &&
      (statusFilter === "all" || item.status === statusFilter),
  );

  return (
    <div className="flex flex-col gap-8">
      <PageHeader
        kicker="Admin · Communications"
        title="Events & notices"
        lede="Publish campus events and notices to the landing page and the student portal. Drafts stay private until you publish them."
        actions={
          <Button onClick={openCreate}>New event or notice</Button>
        }
      />

      <div className="flex flex-wrap gap-2">
        <SelectInput
          aria-label="Filter by kind"
          value={kindFilter}
          onChange={(event) => setKindFilter(event.target.value as "all" | EventNewsKind)}
        >
          <option value="all">All kinds</option>
          <option value="event">Events</option>
          <option value="notice">Notices</option>
        </SelectInput>
        <SelectInput
          aria-label="Filter by status"
          value={statusFilter}
          onChange={(event) => setStatusFilter(event.target.value as "all" | EventNewsStatus)}
        >
          <option value="all">All statuses</option>
          <option value="draft">Draft</option>
          <option value="published">Published</option>
          <option value="archived">Archived</option>
        </SelectInput>
      </div>

      {loading ? (
        <p className="type-sm text-muted">Loading events and notices…</p>
      ) : error || !items ? (
        <EmptyState title="Events and notices could not be loaded." body={error ?? "Try again shortly."} />
      ) : visible.length === 0 ? (
        <EmptyState
          title={items.length === 0 ? "No events or notices yet." : "Nothing matches these filters."}
          body={
            items.length === 0
              ? "Create the first event or notice. It stays a private draft until you publish it."
              : "Try a different kind or status filter."
          }
        />
      ) : (
        <ul className="divide-y divide-line border-y border-line">
          {visible.map((item) => (
            <li key={item.id} className="py-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="type-xs text-faint">
                    {item.kind === "event" ? "Event" : "Notice"}
                    {item.category ? ` · ${item.category}` : ""}
                    {item.startsAt ? ` · ${formatDateLabel(item.startsAt)}` : ""}
                    {item.venue ? ` · ${item.venue}` : ""}
                  </p>
                  <p className="mt-1 type-base font-medium text-fg">{item.title}</p>
                  {item.body ? <p className="mt-1 line-clamp-2 type-sm text-muted">{item.body}</p> : null}
                  <p className="mt-2 type-xs text-faint">
                    {item.status === "published" && item.publishedAt
                      ? `Published ${formatDateLabel(item.publishedAt)}`
                      : `Created ${item.createdAt ? formatDateLabel(item.createdAt) : "—"}`}
                  </p>
                </div>
                <span
                  className={`inline-block shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] font-medium capitalize ${statusBadge(item.status)}`}
                >
                  {item.status}
                </span>
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                <Button variant="secondary" onClick={() => openEdit(item)}>
                  Edit
                </Button>
                {item.status !== "published" ? (
                  <Button variant="secondary" onClick={() => void changeStatus(item, "published")}>
                    Publish
                  </Button>
                ) : null}
                {item.status === "published" ? (
                  <Button variant="secondary" onClick={() => void changeStatus(item, "draft")}>
                    Unpublish
                  </Button>
                ) : null}
                {item.status !== "archived" ? (
                  <Button variant="secondary" onClick={() => void changeStatus(item, "archived")}>
                    Archive
                  </Button>
                ) : (
                  <Button variant="secondary" onClick={() => void changeStatus(item, "draft")}>
                    Restore to draft
                  </Button>
                )}
                <Button variant="secondary" onClick={() => setConfirmDelete(item)}>
                  Delete
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}

      <Modal open={formOpen} onOpenChange={setFormOpen} title={editing ? "Edit event or notice" : "New event or notice"}>
        <div className="flex flex-col gap-4">
          <label className="flex flex-col gap-1.5">
            <span className="type-label">Kind</span>
            <SelectInput
              value={form.kind}
              onChange={(event) => setForm((f) => ({ ...f, kind: event.target.value as EventNewsKind }))}
            >
              <option value="notice">Notice</option>
              <option value="event">Event</option>
            </SelectInput>
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="type-label">Title</span>
            <TextInput
              value={form.title}
              onChange={(event) => setForm((f) => ({ ...f, title: event.target.value }))}
              placeholder="e.g. Midterm routine published"
              maxLength={200}
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="type-label">Body</span>
            <TextArea
              value={form.body}
              onChange={(event) => setForm((f) => ({ ...f, body: event.target.value }))}
              placeholder="What should students know?"
              rows={5}
              maxLength={20000}
            />
          </label>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="flex flex-col gap-1.5">
              <span className="type-label">Category (optional)</span>
              <TextInput
                value={form.category}
                onChange={(event) => setForm((f) => ({ ...f, category: event.target.value }))}
                placeholder="e.g. Academic"
                maxLength={80}
              />
            </label>
            <label className="flex flex-col gap-1.5">
              <span className="type-label">Venue (optional, events)</span>
              <TextInput
                value={form.venue}
                onChange={(event) => setForm((f) => ({ ...f, venue: event.target.value }))}
                placeholder="e.g. CSE Lab 3"
                maxLength={200}
              />
            </label>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="flex flex-col gap-1.5">
              <span className="type-label">Starts (optional, events)</span>
              <TextInput
                type="datetime-local"
                value={form.startsAt}
                onChange={(event) => setForm((f) => ({ ...f, startsAt: event.target.value }))}
              />
            </label>
            <label className="flex flex-col gap-1.5">
              <span className="type-label">Ends (optional, events)</span>
              <TextInput
                type="datetime-local"
                value={form.endsAt}
                onChange={(event) => setForm((f) => ({ ...f, endsAt: event.target.value }))}
              />
            </label>
          </div>
          <p className="type-xs text-muted">
            {editing
              ? "Saving keeps the current status — a published item stays published with the new text."
              : "New items start as drafts and are invisible to students and the public until you publish them."}
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setFormOpen(false)}>
              Cancel
            </Button>
            <Button onClick={() => void saveForm()} disabled={saving || !form.title.trim()}>
              {saving ? "Saving…" : editing ? "Save changes" : "Create draft"}
            </Button>
          </div>
        </div>
      </Modal>

      <Modal open={confirmDelete !== null} onOpenChange={(open) => !open && setConfirmDelete(null)} title="Delete this item?">
        <p className="type-sm text-muted">
          {confirmDelete ? `“${confirmDelete.title}” will be permanently deleted from the public and student views.` : ""}
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="secondary" onClick={() => setConfirmDelete(null)}>
            Cancel
          </Button>
          <Button onClick={() => confirmDelete && void removeRow(confirmDelete)}>Delete</Button>
        </div>
      </Modal>
    </div>
  );
}
