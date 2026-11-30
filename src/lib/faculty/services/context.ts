import type { AuditSink, Clock, Db, DirectoryAdapter, EmailAdapter, IdentityAdapter, RateLimiter, TokenCipher } from '../adapters/interfaces.ts';
import type { GoogleOAuthClient } from '../google/oauth.ts';
import type { ClassroomClient } from '../google/classroomClient.ts';
import type { CategoryRules } from '../domain/classroomMapping.ts';
import type { MarksNotificationEvent } from '../../notifications.server.ts';

export type { MarksNotificationEvent };

export interface ModuleConfig {
  /** Institutional email domains accepted at faculty registration, e.g. ["university.edu.bd"]. Must be non-empty. */
  allowedEmailDomains: string[];
  /** Roles (host role names) that may act as admin. Default ['ADMIN']. */
  adminRoles: string[];
  /** Who may reopen a cancelled class. Spec: "authorized workflow" (unspecified) -> owning faculty and admin. */
  reopenRoles: Array<'FACULTY' | 'ADMIN'>;
  categoryRules: CategoryRules;
  /** Must be https URL of the frontend where Google redirects users after OAuth. */
  appBaseUrl: string;
  /** When true the DEMO classroom client may be used. Must be false in production. */
  demoMode: boolean;
  /** When true, Drive attachments are verified with drive.metadata.readonly (adds that scope at connect time). */
  driveVerify: boolean;
}

export interface Deps {
  db: Db;
  identity: IdentityAdapter;
  directory: DirectoryAdapter;
  email: EmailAdapter;
  cipher: TokenCipher;
  rateLimiter: RateLimiter;
  clock: Clock;
  audit: AuditSink;
  google: GoogleOAuthClient;
  classroom: ClassroomClient;
  config: ModuleConfig;
  /**
   * Faculty activation signing secret (see `./activation-tokens.ts`).
   * `null` / absent means activation links cannot be issued — approval
   * still commits, but the email is recorded as failed instead of
   * sending a link that cannot work. Test harnesses pass an explicit
   * secret; production loads it from the environment in
   * `createFacultyDeps` (adapters.ts).
   */
  activationSecret?: string | null;
  /**
   * Host notification hook for marks events (Notification Gap Fix,
   * migration 0018). Called by `marksSheet.ts` AFTER the sheet
   * transaction commits and the audit row is written — never inside
   * the transaction — and always through a best-effort wrapper, so a
   * throwing hook can never roll back or fail the academic operation.
   * Absent in bare test harnesses (no notification is sent there);
   * `createFacultyDeps` wires the real host dispatcher
   * (`createHostMarksNotifier` in adapters.ts), which writes the
   * server-side `notifications` rows + `email_outbox` rows.
   */
  notifyMarks?: (event: MarksNotificationEvent) => Promise<void>;
}
