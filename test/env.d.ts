import type { Env as MastheadEnv } from '../src/env'

// Types `env` from cloudflare:workers in tests.
declare global {
  namespace Cloudflare {
    interface Env extends MastheadEnv {}
  }
}
