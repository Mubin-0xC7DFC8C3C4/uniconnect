import type { GoogleConfig } from '../google/oauth.ts';
import type { ModuleConfig } from '../services/context.ts';

export interface LoadedConfig { module: ModuleConfig; google: GoogleConfig; tokenEncryptionKey: string }
type Env = Record<string, string | undefined>;

/** Reads and validates environment configuration. Throws with ALL problems listed so misconfiguration is caught at boot, not at first request. */
export function loadConfigFromEnv(env: Env): LoadedConfig {
  const problems: string[] = [];
  const need = (k: string) => { const v = env[k]?.trim(); if (!v) problems.push(`${k} is required`); return v ?? ''; };
  const list = (k: string, dflt?: string) => (env[k] ?? dflt ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const prod = env.NODE_ENV === 'production';

  const appBaseUrl = need('APP_BASE_URL');
  if (appBaseUrl) { try { const u = new URL(appBaseUrl); if (prod && u.protocol !== 'https:') problems.push('APP_BASE_URL must be https in production'); } catch { problems.push('APP_BASE_URL is not a valid URL'); } }
  const redirectUri = need('GOOGLE_REDIRECT_URI');
  if (redirectUri && prod && !redirectUri.startsWith('https://')) problems.push('GOOGLE_REDIRECT_URI must be https in production');
  const key = need('TOKEN_ENCRYPTION_KEY');
  if (key && Buffer.from(key, 'base64').length !== 32) problems.push('TOKEN_ENCRYPTION_KEY must be 32 random bytes, base64-encoded (e.g. `openssl rand -base64 32`)');
  const domains = list('FACULTY_ALLOWED_EMAIL_DOMAINS'); // Optional: when empty, any email may register (owner decision 2026-11-30: no institutional-email restriction).
  const reopen = list('FACULTY_REOPEN_ROLES', 'FACULTY,ADMIN'); if (reopen.some((r) => r !== 'FACULTY' && r !== 'ADMIN')) problems.push('FACULTY_REOPEN_ROLES may only contain FACULTY and/or ADMIN');
  const demo = env.FACULTY_DEMO_MODE === 'true';
  if (demo && prod) problems.push('FACULTY_DEMO_MODE must not be enabled in production');
  if (!demo) { need('GOOGLE_CLIENT_ID'); need('GOOGLE_CLIENT_SECRET'); }
  if (problems.length) throw new Error(`Faculty module configuration is invalid:\n - ${problems.join('\n - ')}`);

  return {
    tokenEncryptionKey: key,
    google: { clientId: env.GOOGLE_CLIENT_ID ?? '', clientSecret: env.GOOGLE_CLIENT_SECRET ?? '', redirectUri, driveVerify: env.GOOGLE_DRIVE_VERIFY === 'true' },
    module: {
      allowedEmailDomains: domains, adminRoles: list('FACULTY_ADMIN_ROLES', 'ADMIN'), reopenRoles: reopen as Array<'FACULTY' | 'ADMIN'>,
      categoryRules: { projectKeywords: list('FACULTY_PROJECT_KEYWORDS', 'project'), othersKeywords: list('FACULTY_OTHERS_KEYWORDS', 'quiz,presentation,lab,viva,participation') },
      appBaseUrl, demoMode: demo, driveVerify: env.GOOGLE_DRIVE_VERIFY === 'true',
    },
  };
}
