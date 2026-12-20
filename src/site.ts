import { DurableObject } from 'cloudflare:workers'
import { type Passkey, randomToken } from 'pups-core'
import { CHECK_INTERVAL, checkAll, type LinkCheck } from './checks'
import { ConfigError, type Env, settings } from './env'
import type { RecipientKind, Rule, WebhookFormat } from './mentions'
import { MentionStore } from './mentionstore'

/**
 * All state of one Masthead that must be consistent lives in this single SQLite-backed Durable Object: members and
 * their passkeys, sessions, WebAuthn challenges, the login rate limit, settings. Every method runs synchronously
 * against SQLite, so each call is atomic, e.g. a challenge can be taken only once, and only one first admin is made.
 * The files themselves are in R2.
 */

export const SESSION_TTL = 30 * 24 * 3600_000
const LOGIN_WINDOW = 15 * 60_000
const LOGIN_FREE_FAILURES = 5
export const INVITATION_TTL = 7 * 24 * 3600_000
const AUDIT_KEEP = 365 * 24 * 3600_000

/** What members may do (CONCEPT.md "People"). */
export const PERMISSIONS = ['profile', 'feeds', 'pages', 'blogroll', 'mentions', 'people', 'settings'] as const
export type Permission = typeof PERMISSIONS[number]
/** The presets: an admin has every permission. */
export const ROLES: Record<'admin' | 'editor', Permission[]> = {
  admin: [...PERMISSIONS],
  editor: ['profile', 'feeds', 'pages', 'blogroll'],
}

export const isAdmin = (m: Pick<Member, 'permissions'>) => m.permissions.includes('people')

export interface Member {
  id: string
  name: string
  permissions: Permission[]
  createdAt: number
}

export type MemberPasskey = Passkey & { memberId: string; createdAt: number; lastUsedAt?: number }

/** A sign-in with Cloudflare Access: the email Access vouches for. */
export interface AccessSignIn { memberId: string; email: string; createdAt: number; lastUsedAt?: number }

/** How a session was started: `passkey`, or `access:<email>`. */
export type SessionMethod = 'passkey' | `access:${string}`

/** An invitation that is still open. For an existing member (`memberId`), it adds a passkey instead of a member. */
export interface Invitation {
  idHash: string
  name: string
  permissions: Permission[]
  memberId?: string
  createdBy: string
  createdAt: number
  expiresAt: number
}

export interface AuditEntry {
  id: number
  at: number
  memberId: string
  /** The member's name when they acted: it stays readable after they are removed. */
  memberName: string
  action: string
  object: string
}

type Row = Record<string, SqlStorageValue>

const toMember = (r: Row): Member => ({
  id: r.id as string, name: r.name as string, permissions: JSON.parse(r.permissions as string), createdAt: r.created_at as number,
})

/** A passkey is the sign-in method (passkey, credential id); its key and counter are the method's data. */
const toPasskey = (r: Row): MemberPasskey => {
  const d = JSON.parse(r.data as string)
  return { id: r.subject as string, memberId: r.member_id as string, publicKey: d.publicKey, counter: d.counter, transports: d.transports,
    createdAt: r.created_at as number, lastUsedAt: r.last_used_at as number | null ?? undefined }
}

const toInvitation = (r: Row): Invitation => ({
  idHash: r.id_hash as string, name: r.name as string, permissions: JSON.parse(r.permissions as string), memberId: r.member_id as string | null ?? undefined,
  createdBy: r.created_by as string, createdAt: r.created_at as number, expiresAt: r.expires_at as number,
})

const sameSet = (a: readonly string[], b: readonly string[]) => a.length == b.length && a.every(x => b.includes(x))

/** How people read a permission list: a role, or the permissions themselves. */
export const roleOf = (permissions: readonly Permission[]) =>
  sameSet(permissions, ROLES.admin) ? 'Admin' : sameSet(permissions, ROLES.editor) ? 'Editor' : permissions.length ? permissions.join(', ') : 'no permissions'

export class Site extends DurableObject<Env> {
  sql: SqlStorage
  private mentions: MentionStore

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS members (id TEXT PRIMARY KEY, name TEXT NOT NULL, permissions TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sign_ins (provider TEXT NOT NULL, subject TEXT NOT NULL, member_id TEXT NOT NULL, data TEXT NOT NULL,
        created_at INTEGER NOT NULL, last_used_at INTEGER, PRIMARY KEY (provider, subject));
      CREATE INDEX IF NOT EXISTS sign_ins_member ON sign_ins (member_id);
      CREATE TABLE IF NOT EXISTS invitations (id_hash TEXT PRIMARY KEY, name TEXT NOT NULL, permissions TEXT NOT NULL, member_id TEXT,
        created_by TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, member_id TEXT NOT NULL, member_name TEXT NOT NULL,
        action TEXT NOT NULL, object TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS challenges (challenge TEXT PRIMARY KEY, purpose TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS login_failures (at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (id_hash TEXT PRIMARY KEY, member_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS sessions_member ON sessions (member_id);
      CREATE TABLE IF NOT EXISTS link_checks (kind TEXT NOT NULL, href TEXT NOT NULL, checked_at INTEGER NOT NULL, ok INTEGER NOT NULL,
        reason TEXT, warnings TEXT NOT NULL, PRIMARY KEY (kind, href));
    `)
    // Sessions remember how they were started, so that removing an Access email ends the sessions it started.
    if (!this.sql.exec('PRAGMA table_info(sessions)').toArray().some(c => c.name == 'method'))
      this.sql.exec(`ALTER TABLE sessions ADD COLUMN method TEXT NOT NULL DEFAULT 'passkey'`)
    // Before sign-in methods, passkeys had a table of their own.
    if (this.one(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'passkeys'`)) {
      this.sql.exec(`INSERT OR IGNORE INTO sign_ins (provider, subject, member_id, data, created_at, last_used_at)
        SELECT 'passkey', id, member_id, json_object('publicKey', public_key, 'counter', counter, 'transports', json(transports)), created_at, last_used_at
        FROM passkeys`)
      this.sql.exec('DROP TABLE passkeys')
    }
    this.mentions = new MentionStore(this.sql, env, (by, action, object) => this.audit(by, action, object))
  }

  private one(query: string, ...args: SqlStorageValue[]): Row | undefined {
    return this.sql.exec(query, ...args).toArray()[0]
  }

  private cleanup(now = Date.now()) {
    this.sql.exec('DELETE FROM challenges WHERE expires_at < ?', now)
    this.sql.exec('DELETE FROM nonces WHERE expires_at < ?', now)
    this.sql.exec('DELETE FROM sessions WHERE expires_at < ?', now)
    this.sql.exec('DELETE FROM login_failures WHERE at < ?', now - 7 * 24 * 3600_000)
    this.sql.exec('DELETE FROM invitations WHERE expires_at < ?', now)
    this.sql.exec('DELETE FROM audit WHERE at < ?', now - AUDIT_KEEP)
  }

  // --- Settings and the server secret -------------------------------------------------

  setting(key: string): string | undefined {
    return this.one('SELECT value FROM kv WHERE key = ?', key)?.value as string | undefined
  }

  setSetting(key: string, value: string) {
    this.sql.exec('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value)
  }

  /** The HMAC key for signed form fields. Made on first use. */
  secret(): string {
    let s = this.setting('signing_key')
    if (!s) this.setSetting('signing_key', s = randomToken(32))
    return s
  }

  // --- Members and passkeys --------------------------------------------------------------

  hasMembers(): boolean {
    return !!this.one('SELECT 1 AS x FROM members LIMIT 1')
  }

  member(id: string): Member | undefined {
    const r = this.one('SELECT * FROM members WHERE id = ?', id)
    return r && toMember(r)
  }

  members(): Member[] {
    return this.sql.exec('SELECT * FROM members ORDER BY created_at').toArray().map(toMember)
  }

  /** Makes the first admin with their passkey. Undefined if there is a member already: setup works once. */
  createFirstAdmin(id: string, name: string, passkey: Passkey): Member | undefined {
    if (this.hasMembers()) return
    const member = this.insertMember(id, name, ROLES.admin)
    this.insertPasskey(member.id, passkey)
    this.audit(member.id, 'set up Masthead', '')
    return member
  }

  private insertMember(id: string, name: string, permissions: Permission[]): Member {
    const member: Member = { id, name, permissions, createdAt: Date.now() }
    this.sql.exec('INSERT INTO members (id, name, permissions, created_at) VALUES (?, ?, ?, ?)',
      member.id, member.name, JSON.stringify(member.permissions), member.createdAt)
    return member
  }

  private insertPasskey(memberId: string, p: Passkey) {
    this.sql.exec(`INSERT INTO sign_ins (provider, subject, member_id, data, created_at) VALUES ('passkey', ?, ?, ?, ?)`,
      p.id, memberId, JSON.stringify({ publicKey: p.publicKey, counter: p.counter, transports: p.transports }), Date.now())
  }

  /** Every member's passkeys, for sign-in. */
  passkeys(): MemberPasskey[] {
    return this.sql.exec(`SELECT * FROM sign_ins WHERE provider = 'passkey' ORDER BY created_at`).toArray().map(toPasskey)
  }

  memberPasskeys(memberId: string): MemberPasskey[] {
    return this.sql.exec(`SELECT * FROM sign_ins WHERE provider = 'passkey' AND member_id = ? ORDER BY created_at`, memberId).toArray().map(toPasskey)
  }

  /** After a sign-in or confirmation: the new signature counter and when the passkey was used. */
  passkeyUsed(id: string, counter: number) {
    this.sql.exec(`UPDATE sign_ins SET data = json_set(data, '$.counter', ?), last_used_at = ? WHERE provider = 'passkey' AND subject = ?`,
      counter, Date.now(), id)
  }

  addPasskey(memberId: string, passkey: Passkey) {
    if (!this.member(memberId)) return
    this.insertPasskey(memberId, passkey)
    this.audit(memberId, 'added a passkey', '')
  }

  // --- Cloudflare Access ------------------------------------------------------------------------

  /** The member who signs in with this Access email; marks the sign-in as used. */
  accessMember(email: string): Member | undefined {
    const r = this.one(`UPDATE sign_ins SET last_used_at = ? WHERE provider = 'access' AND subject = ? RETURNING member_id`, Date.now(), email)
    return r && this.member(r.member_id as string)
  }

  /** The member an Access email belongs to, without marking it as used. */
  accessOwner(email: string): Member | undefined {
    const r = this.one(`SELECT member_id FROM sign_ins WHERE provider = 'access' AND subject = ?`, email)
    return r && this.member(r.member_id as string)
  }

  accessSignIns(memberId?: string): AccessSignIn[] {
    return this.sql.exec(`SELECT * FROM sign_ins WHERE provider = 'access' AND (?1 IS NULL OR member_id = ?1) ORDER BY created_at`, memberId ?? null)
      .toArray().map(r => ({ memberId: r.member_id as string, email: r.subject as string, createdAt: r.created_at as number, lastUsedAt: (r.last_used_at as number | null) ?? undefined }))
  }

  /** Lets a member sign in with an Access email. Returns an error if the email belongs to someone. */
  addAccessSignIn(by: string, memberId: string, email: string): string | undefined {
    const m = this.member(memberId)
    if (!m) return 'There is no such member.'
    const owner = this.accessOwner(email)
    if (owner) return owner.id == memberId ? undefined : `${email} is used by ${owner.name} already.`
    this.insertAccess(memberId, email)
    this.audit(by, 'allowed sign-in with Cloudflare Access for', `${m.name} as ${email}`)
  }

  private insertAccess(memberId: string, email: string) {
    this.sql.exec(`INSERT INTO sign_ins (provider, subject, member_id, data, created_at) VALUES ('access', ?, ?, '{}', ?)`, email, memberId, Date.now())
  }

  /**
   * Removes an Access email of a member and ends the sessions it started. Returns an error if it isn't theirs or is their
   * last way to sign in.
   */
  removeAccessSignIn(by: string, memberId: string, email: string): string | undefined {
    const m = this.member(memberId)
    if (!m || this.accessOwner(email)?.id != memberId) return 'There is no such sign-in.'
    if (this.signInCount(memberId) < 2) return `This is the only way ${by == memberId ? 'you sign' : `${m.name} signs`} in. Add a passkey first.`
    this.sql.exec(`DELETE FROM sign_ins WHERE provider = 'access' AND subject = ?`, email)
    this.sql.exec('DELETE FROM sessions WHERE member_id = ? AND method = ?', memberId, `access:${email}`)
    this.audit(by, 'stopped sign-in with Cloudflare Access for', `${m.name} as ${email}`)
  }

  /** Adds a member who signs in with Cloudflare Access, without an invitation link. Returns the member, or an error. */
  addAccessMember(by: string, id: string, name: string, permissions: Permission[], email: string): Member | string {
    const owner = this.accessOwner(email)
    if (owner) return `${email} is used by ${owner.name} already.`
    const member = this.insertMember(id, name, permissions)
    this.insertAccess(member.id, email)
    this.audit(by, 'added', `${name} as ${roleOf(permissions)}, signing in with Cloudflare Access as ${email}`)
    return member
  }

  private signInCount(memberId: string): number {
    return this.one('SELECT COUNT(*) AS n FROM sign_ins WHERE member_id = ?', memberId)!.n as number
  }

  /** Removes one of the member's passkeys. Returns an error if it isn't theirs or is their last way to sign in. */
  removePasskey(memberId: string, id: string): string | undefined {
    const methods = this.signInCount(memberId)
    if (!this.one(`SELECT 1 AS x FROM sign_ins WHERE provider = 'passkey' AND subject = ? AND member_id = ?`, id, memberId))
      return 'There is no such passkey.'
    if (methods < 2) return 'This is your only passkey. Add another one before you remove it.'
    this.sql.exec(`DELETE FROM sign_ins WHERE provider = 'passkey' AND subject = ?`, id)
    this.audit(memberId, 'removed a passkey', '')
  }

  /** Recovery: the member's passkeys are replaced by this one, and all their sessions end. False if there is no such member. */
  replacePasskeys(memberId: string, passkey: Passkey): boolean {
    if (!this.member(memberId)) return false
    this.sql.exec(`DELETE FROM sign_ins WHERE provider = 'passkey' AND member_id = ?`, memberId)
    this.insertPasskey(memberId, passkey)
    this.sql.exec('DELETE FROM sessions WHERE member_id = ?', memberId)
    this.audit(memberId, 'recovered access with the recovery secret', '')
    return true
  }

  rename(memberId: string, name: string) {
    const m = this.member(memberId)
    if (!m || m.name == name) return
    this.audit(memberId, 'changed their name', `from ${m.name} to ${name}`)
    this.sql.exec('UPDATE members SET name = ? WHERE id = ?', name, memberId)
  }

  /** True if at least one admin is left when `memberId` has `permissions` (none: is removed). */
  private adminLeft(memberId: string, permissions: Permission[] = []): boolean {
    return isAdmin({ permissions }) || this.members().some(m => m.id != memberId && isAdmin(m))
  }

  /** Changes a member's permissions. Returns an error if that would leave Masthead without an admin. */
  setPermissions(by: string, memberId: string, permissions: Permission[]): string | undefined {
    const m = this.member(memberId)
    if (!m) return 'There is no such member.'
    if (!this.adminLeft(memberId, permissions)) return `${m.name} is the last admin. Make someone else an admin first.`
    if (sameSet(m.permissions, permissions)) return
    this.sql.exec('UPDATE members SET permissions = ? WHERE id = ?', JSON.stringify(permissions), memberId)
    this.audit(by, 'changed the role of', `${m.name} to ${roleOf(permissions)}`)
  }

  /** Removes a member with their sign-in methods, sessions and passkey links. Refuses the last admin. */
  removeMember(by: string, memberId: string): string | undefined {
    const m = this.member(memberId)
    if (!m) return 'There is no such member.'
    if (!this.adminLeft(memberId)) return `${m.name} is the last admin and can't be removed.`
    for (const table of ['sessions', 'sign_ins', 'invitations']) this.sql.exec(`DELETE FROM ${table} WHERE member_id = ?`, memberId)
    this.sql.exec('DELETE FROM members WHERE id = ?', memberId)
    this.audit(by, 'removed', m.name)
  }

  // --- Invitations -----------------------------------------------------------------------

  /** Stores an invitation by the hash of its token. For a member, it is a link for a new passkey. */
  createInvitation(by: string, idHash: string, i: { name: string; permissions: Permission[]; memberId?: string }) {
    this.cleanup()
    const m = i.memberId ? this.member(i.memberId) : undefined
    if (i.memberId && !m) return
    this.sql.exec('INSERT INTO invitations (id_hash, name, permissions, member_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      idHash, m?.name ?? i.name, JSON.stringify(m?.permissions ?? i.permissions), i.memberId ?? null, by, Date.now(), Date.now() + INVITATION_TTL)
    if (m) this.audit(by, 'made a passkey link for', m.name)
    else this.audit(by, 'invited', `${i.name} as ${roleOf(i.permissions)}`)
  }

  invitation(idHash: string): Invitation | undefined {
    const r = this.one('SELECT * FROM invitations WHERE id_hash = ? AND expires_at > ?', idHash, Date.now())
    return r && toInvitation(r)
  }

  invitations(): Invitation[] {
    return this.sql.exec('SELECT * FROM invitations WHERE expires_at > ? ORDER BY created_at', Date.now()).toArray().map(toInvitation)
  }

  revokeInvitation(by: string, idHash: string) {
    const i = this.invitation(idHash)
    if (!i) return
    this.sql.exec('DELETE FROM invitations WHERE id_hash = ?', idHash)
    this.audit(by, i.memberId ? 'revoked the passkey link for' : 'revoked the invitation for', i.name)
  }

  /**
   * Uses an invitation, once: makes the member with `newId` and the passkey, or adds the passkey to the invited member.
   * Returns the member, or undefined if the invitation is used, revoked or expired.
   */
  acceptInvitation(idHash: string, newId: string, passkey: Passkey): Member | undefined {
    const i = this.invitation(idHash)
    if (!i) return
    this.sql.exec('DELETE FROM invitations WHERE id_hash = ?', idHash)
    if (i.memberId) {
      if (!this.member(i.memberId)) return
      this.insertPasskey(i.memberId, passkey)
      this.audit(i.memberId, 'added a passkey with a passkey link', '')
      return this.member(i.memberId)
    }
    const member = this.insertMember(newId, i.name, i.permissions)
    this.insertPasskey(member.id, passkey)
    this.audit(member.id, 'joined as', roleOf(member.permissions))
    return member
  }

  // --- Audit log -------------------------------------------------------------------------

  /** Records what a member did. Kept for a year. */
  audit(memberId: string, action: string, object: string) {
    const name = this.member(memberId)?.name ?? (memberId ? 'a former member' : 'Masthead')
    this.sql.exec('INSERT INTO audit (at, member_id, member_name, action, object) VALUES (?, ?, ?, ?, ?)', Date.now(), memberId, name, action, object)
  }

  /** The newest entries, before the entry `before` if given. */
  auditLog(limit = 100, before?: number): AuditEntry[] {
    return this.sql.exec('SELECT * FROM audit WHERE id < ? ORDER BY id DESC LIMIT ?', before ?? Number.MAX_SAFE_INTEGER, limit).toArray().map(r => ({
      id: r.id as number, at: r.at as number, memberId: r.member_id as string, memberName: r.member_name as string,
      action: r.action as string, object: r.object as string,
    }))
  }

  // --- WebAuthn challenges and single-use nonces -----------------------------------------

  addChallenge(challenge: string, purpose: string, ttl: number) {
    this.cleanup()
    this.sql.exec('INSERT INTO challenges (challenge, purpose, expires_at) VALUES (?, ?, ?)', challenge, purpose, Date.now() + ttl)
  }

  /** Consumes a challenge. True if it existed, was unexpired and had this purpose. */
  takeChallenge(challenge: string, purpose: string): boolean {
    const r = this.one('DELETE FROM challenges WHERE challenge = ? RETURNING purpose, expires_at', challenge)
    return !!r && r.purpose == purpose && (r.expires_at as number) > Date.now()
  }

  /** Marks a nonce as used. False if it was used before. */
  useNonce(nonce: string, ttl: number): boolean {
    if (this.one('SELECT 1 AS x FROM nonces WHERE nonce = ?', nonce)) return false
    this.sql.exec('INSERT INTO nonces (nonce, expires_at) VALUES (?, ?)', nonce, Date.now() + ttl)
    return true
  }

  // --- Failed attempts: sign-in, setup and recovery secrets -------------------------------

  /** Milliseconds until the next attempt is allowed; 0 if allowed now. */
  loginDelay(): number {
    const now = Date.now()
    const recent = this.sql.exec('SELECT at FROM login_failures WHERE at > ? ORDER BY at', now - LOGIN_WINDOW).toArray()
    if (recent.length < LOGIN_FREE_FAILURES) return 0
    // 5 failures in 15 minutes, then growing delays: 1, 2, 4, … minutes, at most a day.
    const all = this.one('SELECT COUNT(*) AS n FROM login_failures WHERE at > ?', now - 24 * 3600_000)!.n as number
    const delay = Math.min(60_000 * 2 ** Math.max(0, all - LOGIN_FREE_FAILURES), 24 * 3600_000)
    return Math.max(0, (recent.at(-1)!.at as number) + delay - now)
  }

  loginFailed() {
    this.sql.exec('INSERT INTO login_failures (at) VALUES (?)', Date.now())
  }

  loginSucceeded() {
    this.sql.exec('DELETE FROM login_failures')
  }

  // --- Sessions ------------------------------------------------------------------------

  createSession(idHash: string, memberId: string, method: SessionMethod = 'passkey') {
    this.cleanup()
    this.sql.exec('INSERT INTO sessions (id_hash, member_id, expires_at, method) VALUES (?, ?, ?, ?)', idHash, memberId, Date.now() + SESSION_TTL, method)
  }

  /** The member of a valid session. */
  sessionMember(idHash: string): Member | undefined {
    const r = this.one(`SELECT m.* FROM sessions s JOIN members m ON m.id = s.member_id WHERE s.id_hash = ? AND s.expires_at > ?`, idHash, Date.now())
    return r && toMember(r)
  }

  deleteSession(idHash: string) {
    this.sql.exec('DELETE FROM sessions WHERE id_hash = ?', idHash)
  }

  /** Ends the member's sessions but the one given. Returns how many ended. */
  endOtherSessions(memberId: string, keepHash: string): number {
    const n = this.sql.exec('DELETE FROM sessions WHERE member_id = ? AND id_hash != ?', memberId, keepHash).rowsWritten
    if (n) this.audit(memberId, 'signed out their other sessions', '')
    return n
  }

  // --- Link checks ----------------------------------------------------------------------

  /** Starts the daily check, unless it runs already. */
  async ensureCheckAlarm() {
    if (await this.ctx.storage.getAlarm() == null) await this.ctx.storage.setAlarm(Date.now() + CHECK_INTERVAL)
  }

  /**
   * The alarm: the daily check of every feed and page when it is due (or has never run), then the mentions: verifying
   * queued webmentions and sending what is due. It comes back when the next of these is due.
   */
  async alarm() {
    let s
    try {
      s = settings(this.env)
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e
    }
    const next = Number(this.setting('next_check') ?? 0)
    if (s && next <= Date.now()) {
      try {
        this.saveLinkChecks(await checkAll(s, this.env), true)
      } catch (e) {
        console.error(e)
      }
      this.setSetting('next_check', String(Date.now() + CHECK_INTERVAL))
      await this.mentions.reprobeAll(s).catch(e => console.error('probes', e))
    }
    if (s) await this.mentions.work(s).catch(e => console.error('mentions', e))
    await this.schedule()
  }

  /** Sets the alarm to the next thing due: the daily check, or the mentions' work. */
  private async schedule() {
    const check = Number(this.setting('next_check') ?? 0) || Date.now() + CHECK_INTERVAL
    const work = this.mentions.nextWork()
    // Webmentions that wait are verified a second later, so that a burst lands in one run.
    await this.ctx.storage.setAlarm(Math.min(check, work == undefined ? Infinity : Math.max(work, Date.now() + 1000)))
  }

  // --- Mentions -------------------------------------------------------------------------

  async acceptMention(source: string, target: string) {
    const answer = await this.mentions.accept(settings(this.env), source, target)
    await this.schedule()
    return answer
  }

  recipients() {
    return this.mentions.recipients()
  }

  addRecipient(by: string, kind: RecipientKind, address: string, label: string,
    o: { format?: WebhookFormat; confirmHash?: string; confirmed?: boolean; endpoint?: string } = {}) {
    return this.mentions.addRecipient(by, kind, address, label, o)
  }

  addProbe(token: string) {
    this.mentions.addProbe(token)
  }

  isProbe(token: string) {
    return this.mentions.isProbe(token)
  }

  /** Probes an account again ("Test again", and daily for accounts that aren't confirmed). */
  reprobe(id: string) {
    return this.mentions.reprobe(settings(this.env), id)
  }

  renewConfirmation(id: string, confirmHash: string) {
    return this.mentions.renewConfirmation(id, confirmHash)
  }

  pendingConfirmation(confirmHash: string) {
    return this.mentions.pendingConfirmation(confirmHash)
  }

  confirmRecipient(confirmHash: string) {
    return this.mentions.confirm(confirmHash)
  }

  removeRecipient(by: string, id: string, label: string) {
    this.mentions.removeRecipient(by, id, label)
  }

  rules() {
    return this.mentions.rules()
  }

  addRule(by: string, rule: Omit<Rule, 'id'>, label: string) {
    this.mentions.addRule(by, rule, label)
  }

  removeRule(by: string, id: string, label: string) {
    this.mentions.removeRule(by, id, label)
  }

  mentionLog() {
    return this.mentions.log()
  }

  /** Sends a test message to a webhook at once. */
  async testWebhook(id: string) {
    const r = this.mentions.recipient(id)
    if (r?.kind != 'webhook') return { ok: false as const, retry: false, reason: 'There is no such webhook.' }
    const s = settings(this.env)
    return this.mentions.send(s, r, 'mention', {
      id: 'test', type: 'mention', source: `${s.mastheadOrigin}/mentions`, target: `${s.siteOrigin}/`, url: `${s.mastheadOrigin}/mentions`,
      author: 'Masthead', excerpt: `A test message from Masthead for ${s.siteHost}. Mentions will look like this.`,
    })
  }

  /** Records results. `all`: these are all links, so results of links that are gone are dropped. */
  saveLinkChecks(checks: LinkCheck[], all: boolean) {
    if (all) this.sql.exec('DELETE FROM link_checks')
    for (const c of checks)
      this.sql.exec(`INSERT INTO link_checks (kind, href, checked_at, ok, reason, warnings) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (kind, href) DO UPDATE SET checked_at = excluded.checked_at, ok = excluded.ok, reason = excluded.reason, warnings = excluded.warnings`,
        c.kind, c.href, c.checkedAt, c.ok ? 1 : 0, c.reason ?? null, JSON.stringify(c.warnings))
  }

  linkChecks(): LinkCheck[] {
    return this.sql.exec('SELECT * FROM link_checks').toArray().map(r => ({
      kind: r.kind as LinkCheck['kind'], href: r.href as string, checkedAt: r.checked_at as number, ok: !!r.ok,
      reason: r.reason as string | undefined ?? undefined, warnings: JSON.parse(r.warnings as string),
    }))
  }
}
