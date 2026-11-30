import { GoogleApiError, defaultRetry, requestJson } from './http.ts';
import type { FetchLike, RetryOptions } from './http.ts';;

export interface GoogleConfig { clientId: string; clientSecret: string; redirectUri: string; driveVerify: boolean }

/** Minimum scopes (documented in docs/GOOGLE_SETUP.md). Drive scope is added ONLY when driveVerify is enabled. */
export function requiredScopes(driveVerify: boolean): string[] {
  const s = [
    'openid', 'email',
    'https://www.googleapis.com/auth/classroom.courses.readonly',
    'https://www.googleapis.com/auth/classroom.coursework.students.readonly',
    'https://www.googleapis.com/auth/classroom.rosters.readonly',
    'https://www.googleapis.com/auth/classroom.profile.emails',
  ];
  if (driveVerify) s.push('https://www.googleapis.com/auth/drive.metadata.readonly');
  return s;
}

export interface TokenResponse { accessToken: string; refreshToken?: string; expiresInSec: number; scope: string }

export class GoogleOAuthClient {
  private readonly cfg: GoogleConfig;
  private readonly fetchFn: FetchLike;
  private readonly retry: RetryOptions;
  constructor(cfg: GoogleConfig, fetchFn: FetchLike, retry: RetryOptions = defaultRetry) { this.cfg = cfg; this.fetchFn = fetchFn; this.retry = retry; }

  buildAuthUrl(state: string): string {
    const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    u.searchParams.set('client_id', this.cfg.clientId);
    u.searchParams.set('redirect_uri', this.cfg.redirectUri);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('scope', requiredScopes(this.cfg.driveVerify).join(' '));
    u.searchParams.set('access_type', 'offline');   // refresh token
    u.searchParams.set('prompt', 'consent');        // guarantee a refresh token on (re)connect
    u.searchParams.set('state', state);
    return u.toString();
  }

  private async tokenCall(params: Record<string, string>): Promise<TokenResponse> {
    const body = new URLSearchParams({ client_id: this.cfg.clientId, client_secret: this.cfg.clientSecret, ...params }).toString();
    const j = await requestJson(this.fetchFn, 'https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body }, this.retry);
    if (!j.access_token) throw new GoogleApiError(502, 'Google token response was missing an access token');
    return { accessToken: j.access_token, refreshToken: j.refresh_token, expiresInSec: Number(j.expires_in ?? 3600), scope: String(j.scope ?? '') };
  }
  exchangeCode(code: string) { return this.tokenCall({ code, grant_type: 'authorization_code', redirect_uri: this.cfg.redirectUri }); }
  refresh(refreshToken: string) { return this.tokenCall({ refresh_token: refreshToken, grant_type: 'refresh_token' }); }

  async fetchEmail(accessToken: string): Promise<string> {
    const j = await requestJson(this.fetchFn, 'https://openidconnect.googleapis.com/v1/userinfo', { headers: { authorization: `Bearer ${accessToken}` } }, this.retry);
    if (!j.email || j.email_verified === false) throw new GoogleApiError(502, 'Google did not return a verified email address');
    return String(j.email).toLowerCase();
  }

  async revoke(token: string): Promise<void> {
    try {
      await requestJson(this.fetchFn, 'https://oauth2.googleapis.com/revoke', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token }).toString() }, { ...this.retry, maxAttempts: 2 });
    } catch { /* best effort; local credentials are deleted regardless */ }
  }
}
