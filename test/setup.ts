import { reset } from 'cloudflare:test'
import { afterEach } from 'vitest'

// Every test starts with empty storage: no members, no files.
afterEach(() => reset())
