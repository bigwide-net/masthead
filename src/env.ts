import type { Site } from './site'

export interface Env {
  SITE: DurableObjectNamespace<Site>
  FILES: R2Bucket
  /** The website's domain, e.g. `acme.example.org`. */
  SITE_HOST?: string
  /** The editor's host, e.g. `masthead.acme.example.org`. */
  MASTHEAD_HOST?: string
  DEV_ALLOW_HTTP?: string
  /** Protects /setup until the first admin exists. At least 16 characters. */
  BOOTSTRAP_SECRET?: string
  /** Set only to recover a lost passkey (/recover); each value works once. */
  RECOVERY_SECRET?: string
  /** Cloudflare Email Service (`send_email` binding), for email recipients of mentions. */
  EMAIL?: SendEmail
  /** The sender of those emails, on a domain onboarded for Email Sending, e.g. `masthead@acme.example.org`. */
  MAIL_FROM?: string
  /** Cloudflare Access in front of the editor: the team domain, e.g. `acme.cloudflareaccess.com`. */
  ACCESS_TEAM_DOMAIN?: string
  /** The Application Audience (AUD) tag of the Access application for the Masthead host. */
  ACCESS_AUD?: string
}

export interface AccessSettings {
  /** `https://acme.cloudflareaccess.com`: the `iss` of its JWTs. */
  issuer: string
  certsUrl: string
  aud: string
}

export interface Settings {
  siteHost: string
  /** `https://acme.example.org` */
  siteOrigin: string
  mastheadHost: string
  /** `https://masthead.acme.example.org`: where the editor runs, the origin of every passkey ceremony. */
  mastheadOrigin: string
  /**
   * The passkeys' relying party: the site's domain if the Masthead host is under it, so that the passkeys survive a
   * renamed Masthead host; otherwise the Masthead host. A page on the site can't use them either way, because every
   * ceremony is checked against the Masthead origin.
   */
  rpId: string
  allowHttp: boolean
  /** Sign-in with Cloudflare Access, if both of its settings are set. */
  access?: AccessSettings
}

const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/

export class ConfigError extends Error {}

/** The settings from the environment. Throws ConfigError if they are missing or wrong. */
export function settings(env: Env): Settings {
  const siteHost = env.SITE_HOST?.trim().toLowerCase() ?? ''
  const mastheadHost = env.MASTHEAD_HOST?.trim().toLowerCase() ?? ''
  if (!HOST.test(siteHost)) throw new ConfigError('SITE_HOST must be your website\'s domain, e.g. acme.example.org.')
  if (!HOST.test(mastheadHost)) throw new ConfigError('MASTHEAD_HOST must be the host of the editor, e.g. masthead.acme.example.org.')
  if (siteHost == mastheadHost) throw new ConfigError('MASTHEAD_HOST must be another host than SITE_HOST, e.g. masthead.' + siteHost)
  const allowHttp = env.DEV_ALLOW_HTTP == 'true'
  const team = env.ACCESS_TEAM_DOMAIN?.trim().toLowerCase().replace(/^https:\/\//, '').replace(/\/$/, '') ?? ''
  const aud = env.ACCESS_AUD?.trim() ?? ''
  if (!team != !aud) throw new ConfigError('Set both ACCESS_TEAM_DOMAIN and ACCESS_AUD for Cloudflare Access, or neither.')
  if (team && !HOST.test(team)) throw new ConfigError('ACCESS_TEAM_DOMAIN must be your Access team domain, e.g. acme.cloudflareaccess.com.')
  if (aud.length > 256) throw new ConfigError('ACCESS_AUD must be the Application Audience (AUD) tag of the Access application.')
  const scheme = allowHttp ? 'http' : 'https'
  return {
    siteHost, siteOrigin: `https://${siteHost}`, mastheadHost, mastheadOrigin: `${scheme}://${mastheadHost}`,
    rpId: mastheadHost.endsWith(`.${siteHost}`) ? siteHost : mastheadHost, allowHttp,
    access: team ? { issuer: `https://${team}`, certsUrl: `https://${team}/cdn-cgi/access/certs`, aud } : undefined,
  }
}

/** The single Durable Object that holds the state of this Masthead. */
export const site = (env: Env) => env.SITE.get(env.SITE.idFromName('site'))
