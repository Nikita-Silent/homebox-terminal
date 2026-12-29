let cached: { raw: string, hosts: Set<string> } | null = null

/** NUXT_ALLOWED_HOSTS. */
export function allowedHosts(): Set<string> {
  const raw = useRuntimeConfig().allowedHosts
  if (cached?.raw !== raw) {
    cached = { raw, hosts: new Set(raw.split(',').map(h => h.trim().toLowerCase()).filter(Boolean)) }
  }
  return cached.hosts
}

/** Listed with its port or without one. An empty list allows nobody here; the API guard skips the check then. */
export function isAllowedHost(host: string): boolean {
  const allowed = allowedHosts()
  return allowed.has(host) || allowed.has(host.replace(/:\d+$/, ''))
}
