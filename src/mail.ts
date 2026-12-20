import type { Env } from './env'

/**
 * Email through Cloudflare Email Service: the `send_email` binding EMAIL, from MAIL_FROM, an address on a domain that
 * is onboarded for Email Sending. Without both, Masthead takes no email recipients. Plain text only.
 */

export interface Mail {
  to: string
  subject: string
  text: string
}

export const mailConfigured = (env: Env) => !!env.EMAIL && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(env.MAIL_FROM?.trim() ?? '')

/** The transport, replaceable in tests. Throws if the mail can't be sent. */
export const mailer = {
  async send(env: Env, mail: Mail, siteHost: string): Promise<void> {
    if (!mailConfigured(env)) throw new Error('Email is not set up: the EMAIL binding and MAIL_FROM are needed.')
    await env.EMAIL!.send({ to: mail.to, from: { email: env.MAIL_FROM!.trim(), name: `Masthead for ${siteHost}` }, subject: mail.subject, text: mail.text })
  },
}
