/**
 * Public surface of the adapted Faculty module.
 *
 * Deliberately does NOT export the module's SQLite adapter, demo
 * Classroom client, dev server, or standalone App shell — none of those
 * ship in UniConnect (see the design doc §3 "Do NOT ship").
 */
export * from "./adapters/interfaces.ts";
export { AesGcmTokenCipher, InMemoryRateLimiter, DbAuditSink, systemClock } from "./adapters/defaults.ts";
export { createFacultyApi } from "./api/router.ts";
export type { ApiResponse } from "./api/router.ts";
export type { Deps, ModuleConfig } from "./services/context.ts";
export { GoogleOAuthClient } from "./google/oauth.ts";
export { HttpClassroomClient } from "./google/classroomClient.ts";
export { AppError } from "./domain/errors.ts";
export {
  PgDb,
  createPgDb,
  createTestPgDb,
  UniConnectAuthAdapter,
  UniConnectIdentityAdapter,
  UniConnectDirectoryAdapter,
  UniConnectEmailAdapter,
  UniConnectAuditSink,
  createTokenCipher,
  DisabledTokenCipher,
  DisabledGoogleOAuthClient,
  loadFacultyConfig,
  createFacultyDeps,
  createUniConnectFacultyApi,
  GOOGLE_NOT_CONFIGURED_MESSAGE,
} from "./adapters.ts";
export { createFacultyMount, FACULTY_API_PREFIX } from "./mount.server.ts";
export type { FacultyMount } from "./mount.server.ts";
export {
  loadFacultyActivationSecret,
  mintFacultyActivationToken,
  verifyFacultyActivationToken,
} from "./activation-tokens.ts";
export type { FacultyTokenKind, FacultyTokenPayload } from "./activation-tokens.ts";
export {
  FacultyActivationError,
  openFacultyActivationLink,
  resolveFacultyActivationSession,
  verifyFacultyActivationOtp,
  resendFacultyActivationOtp,
  sendFacultyActivationEmail,
  facultyActivationEmailHtml,
  facultyActivationEmailText,
  FACULTY_ACTIVATION_LINK_INVALID,
  FACULTY_ACTIVATION_SESSION_INVALID,
  FACULTY_ACTIVATION_ALREADY_ACTIVE,
  FACULTY_ACTIVATION_UNAVAILABLE,
} from "./activation.server.ts";
export {
  classifyFacultyGate,
  resolveFacultyStatus,
  getFacultyGateImpl,
} from "./route-gate.server.ts";
export type { FacultyGateDecision, FacultyGateResult, FacultyStatus } from "./route-gate.server.ts";
