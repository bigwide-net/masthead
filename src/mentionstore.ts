import { randomToken } from 'pups-core'
import { enqueue, type Feed, isOwnEndpoint, type Job, type Mention, processQueue, type Receiver, ReceiverError, refId, resolveUrl, urlHost } from 'pups-inbox'
import type { Env, Settings } from './env'
import { readHostMeta } from './hostmeta'
import { linksOf } from './links'
import { mailer } from './mail'
import {
  type DeliveryEvent, mentionEmail, MENTION_PATH, type MentionSummary, type Recipient, type RecipientKind, recipientsFor, relayPath, type Rule, summarize,
  verifiedPath, webhookBody, type WebhookFormat,
} from './mentions'
import { discoverEndpoint, ENDPOINT_TTL, probe, PROBE_TTL, relay } from './relay'

/**
 * The mentions' state in the Durable Object's SQLite: recipients, rules, the queue of webmentions to verify (pups-inbox's
 * JobQueue), the deliveries to email and webhook recipients with their retries, and the log of 30 days. Its methods
 * run inside the Durable Object, which calls them from its RPC methods and its alarm.
 */

/** At most this many webmentions an hour from one source host. The queue itself takes 5 per host and 100 in all (pups-inbox). */
export const MAX_PER_HOST_HOUR = 30
const HOUR = 3600_000
export const LOG_KEEP = 30 * 24 * HOUR
export const CONFIRM_TTL = 7 * 24 * HOUR
/** Waits before the retries of a delivery, in minutes: about a day in all. */
export const RETRY_MINUTES = [1, 5, 15, 60, 180, 360, 720]
const SEND_TIMEOUT = 10_000
/** Per alarm: verifications (each fetches a few documents) and deliveries. */
const JOBS_PER_RUN = 10
const SENDS_PER_RUN = 20

type Row = Record<string, SqlStorageValue>

export interface Delivery {
  recipientId: string
  event: DeliveryEvent
  status: 'waiting' | 'sent' | 'failed' | 'cancelled'
  tries: number
  error?: string
}

export interface LogEntry {
  at: number
  source: string
  target: string
  kind?: string
  result: string
  deliveries: Delivery[]
}

const toRecipient = (r: Row): Recipient => ({
  id: r.id as string, kind: r.kind as RecipientKind, address: r.address as string, format: r.format as WebhookFormat | null ?? undefined,
  confirmed: !!r.confirmed, createdAt: r.created_at as number,
  failing: r.failing_at ? { at: r.failing_at as number, reason: r.failing_reason as string } : undefined,
})

/** The id pups-inbox gives a mention: `m-…` by name, `r-…` for responses to posts. */
export const mentionId = async (source: string, target: string) => (target.includes('#') ? 'r-' : 'm-') + await refId(source, target)

export class MentionStore {
  constructor(private sql: SqlStorage, private env: Env, private audit: (by: string, action: string, object: string) => void) {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS recipients (id TEXT PRIMARY KEY, kind TEXT NOT NULL, address TEXT NOT NULL, format TEXT, confirmed INTEGER NOT NULL,
        confirm_hash TEXT, confirm_expires INTEGER, created_at INTEGER NOT NULL, failing_at INTEGER, failing_reason TEXT);
      CREATE TABLE IF NOT EXISTS rules (id TEXT PRIMARY KEY, position INTEGER NOT NULL, condition TEXT NOT NULL, feed TEXT, recipients TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS mention_hits (host TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS mention_hits_host ON mention_hits (host, at);
      CREATE TABLE IF NOT EXISTS mention_queue (key TEXT PRIMARY KEY, job TEXT NOT NULL, received_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS mention_log (source TEXT NOT NULL, target TEXT NOT NULL, mention_id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT,
        result TEXT NOT NULL, PRIMARY KEY (source, target));
      CREATE INDEX IF NOT EXISTS mention_log_id ON mention_log (mention_id);
      CREATE TABLE IF NOT EXISTS deliveries (mention_id TEXT NOT NULL, recipient_id TEXT NOT NULL, event TEXT NOT NULL, status TEXT NOT NULL,
        tries INTEGER NOT NULL, due INTEGER NOT NULL, payload TEXT, error TEXT, at INTEGER NOT NULL, PRIMARY KEY (mention_id, recipient_id, event));
      CREATE TABLE IF NOT EXISTS probes (token TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
    `)
    // Big Wide accounts: their mention endpoint, remembered for a day.
    const columns = sql.exec('PRAGMA table_info(recipients)').toArray().map(c => c.name)
    if (!columns.includes('endpoint')) sql.exec('ALTER TABLE recipients ADD COLUMN endpoint TEXT; ALTER TABLE recipients ADD COLUMN endpoint_at INTEGER')
  }

  private one(query: string, ...args: SqlStorageValue[]): Row | undefined {
    return this.sql.exec(query, ...args).toArray()[0]
  }

  private cleanup(now = Date.now()) {
    this.sql.exec('DELETE FROM mention_hits WHERE at < ?', now - HOUR)
    this.sql.exec('DELETE FROM mention_log WHERE at < ?', now - LOG_KEEP)
    this.sql.exec(`DELETE FROM deliveries WHERE at < ? AND status != 'waiting'`, now - LOG_KEEP)
    this.sql.exec('DELETE FROM probes WHERE expires_at < ?', now)
  }

  // --- Recipients and rules ---------------------------------------------------------------------

  recipients(): Recipient[] {
    return this.sql.exec('SELECT * FROM recipients ORDER BY created_at').toArray().map(toRecipient)
  }

  recipient(id: string): Recipient | undefined {
    const r = this.one('SELECT * FROM recipients WHERE id = ?', id)
    return r && toRecipient(r)
  }

  /** Adds a recipient. An email address waits for its confirmation (`confirmHash`). Returns its id, or an error. */
  addRecipient(by: string, kind: RecipientKind, address: string, label: string,
    o: { format?: WebhookFormat; confirmHash?: string; confirmed?: boolean; endpoint?: string } = {}): { id: string } | { error: string } {
    if (this.one('SELECT 1 AS x FROM recipients WHERE kind = ? AND address = ?', kind, address)) return { error: 'This recipient is on the list already.' }
    const id = randomToken(12)
    const confirmed = o.confirmed ?? !o.confirmHash
    this.sql.exec(`INSERT INTO recipients (id, kind, address, format, confirmed, confirm_hash, confirm_expires, created_at, endpoint, endpoint_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, kind, address, o.format ?? null, confirmed ? 1 : 0, o.confirmHash ?? null,
      o.confirmHash ? Date.now() + CONFIRM_TTL : null, Date.now(), o.endpoint ?? null, o.endpoint ? Date.now() : null)
    this.audit(by, kind == 'account' && !confirmed ? 'added the recipient, not confirmed yet,' : 'added the recipient', label)
    return { id }
  }

  // --- Big Wide accounts: probes --------------------------------------------------------------

  addProbe(token: string) {
    this.cleanup()
    this.sql.exec('INSERT INTO probes (token, expires_at) VALUES (?, ?)', token, Date.now() + PROBE_TTL)
  }

  isProbe(token: string): boolean {
    return !!this.one('SELECT 1 AS x FROM probes WHERE token = ? AND expires_at > ?', token, Date.now())
  }

  /** Probes an account again: on success it is confirmed, and relaying to it resumes. */
  async reprobe(s: Settings, id: string): Promise<{ ok: boolean; reason?: string }> {
    const r = this.recipient(id)
    if (r?.kind != 'account') return { ok: false, reason: 'There is no such account.' }
    const p = await probe(s, r.address, randomToken(16), async t => this.addProbe(t))
    if (p.ok) {
      this.sql.exec('UPDATE recipients SET confirmed = 1, endpoint = ?, endpoint_at = ?, failing_at = NULL, failing_reason = NULL WHERE id = ?', p.endpoint, Date.now(), id)
      if (!r.confirmed) this.audit('', 'confirmed', `@${r.address} as a recipient: its probe succeeded`)
      return { ok: true }
    }
    this.sql.exec('UPDATE recipients SET failing_at = ?, failing_reason = ? WHERE id = ?', Date.now(), p.reason, id)
    return { ok: false, reason: p.reason }
  }

  /** The daily repeat of the probe for accounts that aren't confirmed. */
  async reprobeAll(s: Settings) {
    for (const r of this.recipients().filter(r => r.kind == 'account' && !r.confirmed)) await this.reprobe(s, r.id)
  }

  /** A new confirmation link for an email address that isn't confirmed yet. */
  renewConfirmation(id: string, confirmHash: string): boolean {
    return !!this.sql.exec('UPDATE recipients SET confirm_hash = ?, confirm_expires = ? WHERE id = ? AND confirmed = 0',
      confirmHash, Date.now() + CONFIRM_TTL, id).rowsWritten
  }

  /** The unconfirmed recipient of a confirmation link, if it is still valid. */
  pendingConfirmation(confirmHash: string): Recipient | undefined {
    const r = this.one('SELECT * FROM recipients WHERE confirm_hash = ? AND confirmed = 0 AND confirm_expires > ?', confirmHash, Date.now())
    return r && toRecipient(r)
  }

  /** Confirms an email address with its link, once. */
  confirm(confirmHash: string): Recipient | undefined {
    const r = this.pendingConfirmation(confirmHash)
    if (!r) return
    this.sql.exec('UPDATE recipients SET confirmed = 1, confirm_hash = NULL, confirm_expires = NULL WHERE id = ?', r.id)
    this.audit('', 'confirmed', `${r.address} as an email recipient, by its link`)
    return { ...r, confirmed: true }
  }

  /** Removes a recipient, from the rules too; what waits for it is cancelled. */
  removeRecipient(by: string, id: string, label: string) {
    if (!this.recipient(id)) return
    this.sql.exec('DELETE FROM recipients WHERE id = ?', id)
    for (const rule of this.rules()) {
      const recipients = rule.recipients.filter(r => r != id)
      if (recipients.length == rule.recipients.length) continue
      if (recipients.length) this.sql.exec('UPDATE rules SET recipients = ? WHERE id = ?', JSON.stringify(recipients), rule.id)
      else this.sql.exec('DELETE FROM rules WHERE id = ?', rule.id)
    }
    this.sql.exec(`UPDATE deliveries SET status = 'cancelled', payload = NULL WHERE recipient_id = ? AND status = 'waiting'`, id)
    this.audit(by, 'removed the recipient', label)
  }

  rules(): Rule[] {
    return this.sql.exec('SELECT * FROM rules ORDER BY position').toArray().map(r => ({
      id: r.id as string, condition: r.condition as Rule['condition'], feed: r.feed as string | null ?? undefined, recipients: JSON.parse(r.recipients as string),
    }))
  }

  addRule(by: string, rule: Omit<Rule, 'id'>, label: string) {
    const position = (this.one('SELECT MAX(position) AS p FROM rules')!.p as number | null ?? 0) + 1
    this.sql.exec('INSERT INTO rules (id, position, condition, feed, recipients) VALUES (?, ?, ?, ?, ?)',
      randomToken(12), position, rule.condition, rule.feed ?? null, JSON.stringify(rule.recipients))
    this.audit(by, 'added the rule', label)
  }

  removeRule(by: string, id: string, label: string) {
    if (this.sql.exec('DELETE FROM rules WHERE id = ?', id).rowsWritten) this.audit(by, 'removed the rule', label)
  }

  // --- Receiving ---------------------------------------------------------------------------------

  /**
   * A webmention that passed the cheap checks. Applies the limit per host and hour, matches the rules, and queues a
   * verification only if an email or webhook recipient matches. Returns the HTTP status and message of the answer.
   */
  async accept(s: Settings, source: string, target: string): Promise<{ status: number; message: string }> {
    this.cleanup()
    const host = urlHost(source) ?? ''
    if ((this.one('SELECT COUNT(*) AS n FROM mention_hits WHERE host = ?', host)!.n as number) >= MAX_PER_HOST_HOUR)
      return { status: 429, message: 'Too many webmentions from this host in the last hour. Try again later.' }
    this.sql.exec('INSERT INTO mention_hits (host, at) VALUES (?, ?)', host, Date.now())
    const ids = recipientsFor(this.rules(), target, s.siteOrigin)
    const matching = this.recipients().filter(r => ids.includes(r.id))
    const verified = matching.filter(verifiedPath)
    const relayed = matching.filter(relayPath)
    const id = await mentionId(source, target)
    const log = (result: string) => this.sql.exec(`INSERT INTO mention_log (source, target, mention_id, at, result) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (source, target) DO UPDATE SET at = excluded.at, result = excluded.result`, source, target, id, Date.now(), result)
    // Relayed on every webmention, also a repeated one: that is how edits and deletes reach the accounts.
    const now = Date.now()
    for (const r of relayed)
      this.sql.exec(`INSERT INTO deliveries (mention_id, recipient_id, event, status, tries, due, payload, error, at) VALUES (?, ?, 'relay', 'waiting', 0, ?, ?, NULL, ?)
        ON CONFLICT (mention_id, recipient_id, event) DO UPDATE SET status = 'waiting', tries = 0, due = excluded.due, payload = excluded.payload, error = NULL, at = excluded.at`,
        id, r.id, now, JSON.stringify({ source, target }), now)
    if (!verified.length) {
      log(relayed.length ? `Relayed to ${relayed.length == 1 ? 'one account' : `${relayed.length} accounts`}` : ids.length ? 'No confirmed recipient' : 'No rule matches')
      return { status: 202, message: 'Accepted.' }
    }
    try {
      await enqueue(this.receiver(s), { kind: 'mention', source, target })
    } catch (e) {
      if (!(e instanceof ReceiverError)) throw e
      log(`Refused: ${e.message}`)
      return { status: e.status, message: e.message }
    }
    log('Waiting to be checked')
    return { status: 202, message: 'Accepted. The mention is checked shortly.' }
  }

  /** pups-inbox's receiver, with Masthead's delivery: verified mentions go to the matching email and webhook recipients. */
  receiver(s: Settings): Receiver {
    const sql = this.sql
    return {
      base: s.mastheadOrigin, ownerHost: s.siteHost, me: `${s.siteOrigin}/`, mentions: true, comments: false, maxUploadBytes: 0, now: () => Date.now(),
      feeds: {
        ownerPath: () => undefined,
        readOwnerFile: async () => undefined,
        fetch: (input, init) => fetch(input, init),
        isOwnEndpoint: url => isOwnEndpoint(url, s.mastheadOrigin) || url.toLowerCase().startsWith(`${s.mastheadOrigin}${MENTION_PATH}`),
      },
      queue: {
        get: async key => {
          const r = this.one('SELECT job FROM mention_queue WHERE key = ?', key)
          return r && JSON.parse(r.job as string) as Job
        },
        put: async (key, job) => void sql.exec(`INSERT INTO mention_queue (key, job, received_at) VALUES (?, ?, ?)
          ON CONFLICT (key) DO UPDATE SET job = excluded.job, received_at = excluded.received_at`, key, JSON.stringify(job), job.receivedAt),
        delete: async key => void sql.exec('DELETE FROM mention_queue WHERE key = ?', key),
        count: async prefix => (prefix
          ? this.one('SELECT COUNT(*) AS n FROM mention_queue WHERE substr(key, 1, ?) = ?', prefix.length, prefix)
          : this.one('SELECT COUNT(*) AS n FROM mention_queue'))!.n as number,
        oldest: async () => {
          const r = this.one('SELECT key, job FROM mention_queue ORDER BY received_at, key LIMIT 1')
          return r && { key: r.key as string, job: JSON.parse(r.job as string) as Job }
        },
      },
      // Comments are off: there are no status pages.
      statuses: { put: async () => {}, get: async () => undefined },
      delivery: { deliver: async m => this.deliver(s, m), withdraw: async id => this.withdraw(id) },
      ownsFeed: feed => this.ownsFeed(feed),
      log: (event, data) => this.logEvent(event, data),
    }
  }

  /** A feed is the site's if host-meta.json lists it, or it is an archive (JSON Feed Archives) of a listed feed. */
  private async ownsFeed(feed: Feed): Promise<boolean> {
    const hm = await readHostMeta(this.env).catch(() => undefined)
    const listed = hm ? linksOf(hm.doc, 'feeds').map(l => l.href!) : []
    return listed.includes(feed.url) || (feed.updates != undefined && listed.includes(resolveUrl(feed.url, feed.updates)))
  }

  private logEvent(event: string, data: Record<string, unknown> = {}) {
    const results: Record<string, string> = {
      'mention.invalid': 'Not verified', 'mention.ignored': 'Ignored', 'mention.removed': 'Withdrawn', 'mention.refused': 'Refused', 'mention.dropped': 'Failed',
    }
    const result = results[event]
    const job = data.job as Job | undefined
    const source = (data.source ?? job?.source) as string | undefined
    const target = (data.target ?? job?.target) as string | undefined
    if (!result || !source || !target) return
    const reason = typeof data.reason == 'string' ? `: ${data.reason}` : ''
    this.sql.exec('UPDATE mention_log SET result = ? WHERE source = ? AND target = ?', result + reason, source, target)
  }

  /** A verified mention: one delivery per matching recipient, once per mention id. */
  private deliver(s: Settings, m: Mention) {
    const summary = summarize(m)
    const ids = recipientsFor(this.rules(), m.target, s.siteOrigin)
    const now = Date.now()
    let queued = 0
    for (const r of this.recipients().filter(r => ids.includes(r.id) && verifiedPath(r))) {
      if (this.one(`SELECT 1 AS x FROM deliveries WHERE mention_id = ? AND recipient_id = ? AND event = 'mention'`, m.id, r.id)) continue
      this.sql.exec(`INSERT INTO deliveries (mention_id, recipient_id, event, status, tries, due, payload, at) VALUES (?, ?, 'mention', 'waiting', 0, ?, ?, ?)`,
        m.id, r.id, now, JSON.stringify(summary), now)
      queued++
    }
    this.sql.exec('UPDATE mention_log SET kind = ?, result = ? WHERE source = ? AND target = ?', m.type, queued ? 'Verified' : 'Verified, sent before', m.source, m.target)
  }

  /** A mention that no longer verifies: what waits is cancelled, and webhooks that got it get `withdrawn`. */
  private withdraw(id: string): boolean {
    const rows = this.sql.exec(`SELECT * FROM deliveries WHERE mention_id = ? AND event = 'mention'`, id).toArray()
    const log = this.one('SELECT * FROM mention_log WHERE mention_id = ?', id)
    const now = Date.now()
    for (const d of rows) {
      if (d.status == 'waiting') {
        this.sql.exec(`UPDATE deliveries SET status = 'cancelled', payload = NULL WHERE mention_id = ? AND recipient_id = ? AND event = 'mention'`, id, d.recipient_id)
        continue
      }
      if (d.status != 'sent' || this.recipient(d.recipient_id as string)?.kind != 'webhook' || !log) continue
      const payload: MentionSummary = { id, type: (log.kind ?? 'mention') as MentionSummary['type'], source: log.source as string, target: log.target as string,
        url: log.source as string, excerpt: '' }
      this.sql.exec(`INSERT OR IGNORE INTO deliveries (mention_id, recipient_id, event, status, tries, due, payload, at) VALUES (?, ?, 'withdrawn', 'waiting', 0, ?, ?, ?)`,
        id, d.recipient_id, now, JSON.stringify(payload), now)
    }
    return rows.length > 0
  }

  // --- The alarm: verifying and sending ----------------------------------------------------------

  /** Verifies queued webmentions and sends what is due. */
  async work(s: Settings) {
    await processQueue(this.receiver(s), { maxJobs: JOBS_PER_RUN })
    await this.sendDue(s)
  }

  /** When the alarm should run next for mentions: now if webmentions wait, else when the next delivery is due. */
  nextWork(): number | undefined {
    if (this.one('SELECT 1 AS x FROM mention_queue LIMIT 1')) return Date.now()
    return this.one(`SELECT MIN(due) AS due FROM deliveries WHERE status = 'waiting'`)!.due as number | null ?? undefined
  }

  private async sendDue(s: Settings) {
    const rows = this.sql.exec(`SELECT * FROM deliveries WHERE status = 'waiting' AND due <= ? ORDER BY due LIMIT ?`, Date.now(), SENDS_PER_RUN).toArray()
    for (const d of rows) {
      const key = [d.mention_id, d.recipient_id, d.event] as string[]
      const where = 'WHERE mention_id = ? AND recipient_id = ? AND event = ?'
      const r = this.recipient(d.recipient_id as string)
      if (!r || !(d.event == 'relay' ? relayPath(r) : verifiedPath(r))) {
        this.sql.exec(`UPDATE deliveries SET status = 'cancelled', payload = NULL ${where}`, ...key)
        continue
      }
      const outcome = await this.send(s, r, d.event as DeliveryEvent, JSON.parse(d.payload as string))
      const tries = (d.tries as number) + 1
      if (outcome.ok) {
        this.sql.exec(`UPDATE deliveries SET status = 'sent', tries = ?, payload = NULL, error = NULL, at = ? ${where}`, tries, Date.now(), ...key)
        this.sql.exec('UPDATE recipients SET failing_at = NULL, failing_reason = NULL WHERE id = ?', r.id)
      } else if (outcome.retry && tries <= RETRY_MINUTES.length) {
        this.sql.exec(`UPDATE deliveries SET tries = ?, due = ?, error = ? ${where}`, tries, Date.now() + RETRY_MINUTES[tries - 1]! * 60_000, outcome.reason, ...key)
      } else {
        this.sql.exec(`UPDATE deliveries SET status = 'failed', tries = ?, payload = NULL, error = ?, at = ? ${where}`, tries, outcome.reason, Date.now(), ...key)
        this.sql.exec('UPDATE recipients SET failing_at = ?, failing_reason = ? WHERE id = ?', Date.now(), outcome.reason, r.id)
        // An account that dropped the site gets nothing until a probe succeeds again.
        if (outcome.notAllowed) {
          this.sql.exec('UPDATE recipients SET confirmed = 0 WHERE id = ?', r.id)
          this.sql.exec(`UPDATE deliveries SET status = 'cancelled', payload = NULL WHERE recipient_id = ? AND status = 'waiting'`, r.id)
          this.audit('', 'stopped relaying to', `@${r.address}: it no longer accepts mentions forwarded by ${s.siteHost}`)
        }
      }
    }
  }

  /** Sends one message. Network errors, 429 and 5xx are retried; anything else fails at once. */
  async send(s: Settings, r: Recipient, event: DeliveryEvent, m: MentionSummary): Promise<{ ok: true } | { ok: false; retry: boolean; notAllowed?: boolean; reason: string }> {
    if (r.kind == 'account') return this.relayTo(s, r, m.source, m.target)
    if (r.kind == 'email') {
      if (event != 'mention') return { ok: true }
      try {
        await mailer.send(this.env, { to: r.address, ...mentionEmail(m, s.siteHost, s.mastheadOrigin) }, s.siteHost)
        return { ok: true }
      } catch (e) {
        return { ok: false, retry: true, reason: `The email could not be sent: ${(e as Error).message}` }
      }
    }
    let res: Response
    try {
      res = await fetch(r.address, {
        method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': `Masthead (${s.mastheadHost})` },
        body: JSON.stringify(webhookBody(r.format ?? 'json', event, m, s.siteHost)), redirect: 'manual', signal: AbortSignal.timeout(SEND_TIMEOUT),
      })
    } catch (e) {
      return { ok: false, retry: true, reason: (e as Error)?.name == 'TimeoutError' ? "The webhook didn't answer in time." : "The webhook couldn't be reached." }
    }
    await res.body?.cancel()
    if (res.ok) return { ok: true }
    return { ok: false, retry: res.status == 429 || res.status >= 500, reason: `The webhook answered ${res.status}.` }
  }

  /** Relays a webmention to an account, with its endpoint remembered for a day and looked up again after a failure. */
  private async relayTo(s: Settings, r: Recipient, source: string, target: string) {
    const row = this.one('SELECT endpoint, endpoint_at FROM recipients WHERE id = ?', r.id)
    let endpoint = row?.endpoint as string | null
    if (!endpoint || (row!.endpoint_at as number) < Date.now() - ENDPOINT_TTL) {
      const d = await discoverEndpoint(s, r.address)
      if ('error' in d) return { ok: false as const, retry: d.retry, reason: d.error }
      endpoint = d.endpoint
      this.sql.exec('UPDATE recipients SET endpoint = ?, endpoint_at = ? WHERE id = ?', endpoint, Date.now(), r.id)
    }
    const outcome = await relay(s, endpoint, source, target)
    if (!outcome.ok) this.sql.exec('UPDATE recipients SET endpoint = NULL, endpoint_at = NULL WHERE id = ?', r.id)
    return outcome
  }

  // --- The log -----------------------------------------------------------------------------------

  log(limit = 100): LogEntry[] {
    this.cleanup()
    return this.sql.exec('SELECT * FROM mention_log ORDER BY at DESC LIMIT ?', limit).toArray().map(l => ({
      at: l.at as number, source: l.source as string, target: l.target as string, kind: l.kind as string | null ?? undefined, result: l.result as string,
      deliveries: this.sql.exec('SELECT * FROM deliveries WHERE mention_id = ? ORDER BY at', l.mention_id).toArray().map(d => ({
        recipientId: d.recipient_id as string, event: d.event as DeliveryEvent, status: d.status as Delivery['status'], tries: d.tries as number,
        error: d.error as string | null ?? undefined,
      })),
    }))
  }
}
