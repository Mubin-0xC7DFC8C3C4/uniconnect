import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { AuditSink, Clock, Db, RateLimiter, TokenCipher } from './interfaces.ts';
import { newId } from '../util.ts';

export const systemClock: Clock = { now: () => new Date() };

/** AES-256-GCM. Key = 32 bytes, base64 (env TOKEN_ENCRYPTION_KEY). Format: v1.iv.tag.ciphertext (base64url). */
export class AesGcmTokenCipher implements TokenCipher {
  private readonly key: Buffer;
  constructor(base64Key: string) {
    this.key = Buffer.from(base64Key, 'base64');
    if (this.key.length !== 32) throw new Error('TOKEN_ENCRYPTION_KEY must be 32 bytes, base64-encoded');
  }
  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv);
    const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
  }
  decrypt(cipher: string): string {
    const [v, iv, tag, ct] = cipher.split('.');
    if (v !== 'v1' || !iv || !tag || !ct) throw new Error('Unsupported ciphertext format');
    const d = createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64url'));
    d.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8');
  }
}

/** Fixed-window in-memory limiter. Single process only; host should supply a shared (Redis etc.) limiter if scaled out. */
export class InMemoryRateLimiter implements RateLimiter {
  private hits = new Map<string, { n: number; reset: number }>();
  private readonly clock: Clock;
  constructor(clock: Clock = systemClock) { this.clock = clock; }
  take(key: string, limit: number, windowMs: number): boolean {
    const t = this.clock.now().getTime();
    const h = this.hits.get(key);
    if (!h || h.reset <= t) { this.hits.set(key, { n: 1, reset: t + windowMs }); return true; }
    if (h.n >= limit) return false;
    h.n++; return true;
  }
}

/** Default audit sink writing to fac_audit_logs. Muse may replace it with the host's audit facility. */
export class DbAuditSink implements AuditSink {
  private readonly db: Db;
  private readonly clock: Clock;
  constructor(db: Db, clock: Clock = systemClock) { this.db = db; this.clock = clock; }
  async write(e: Parameters<AuditSink['write']>[0]) {
    await this.db.run(
      'INSERT INTO fac_audit_logs(id, actor_user_id, actor_role, action, entity_type, entity_id, metadata, created_at) VALUES (?,?,?,?,?,?,?,?)',
      [newId(), e.actorUserId, e.actorRole, e.action, e.entityType, e.entityId ?? null, JSON.stringify(redact(e.metadata ?? {})), this.clock.now().toISOString()],
    );
  }
}
const SECRET_KEYS = /token|secret|password|authorization|code/i;
export function redact(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, SECRET_KEYS.test(k) ? '[REDACTED]' : v]));
}
