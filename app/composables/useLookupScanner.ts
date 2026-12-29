import type { LookupResult } from '#shared/types/terminal'

/**
 * Scanner of a screen that does one thing per label. Answers may come out of order: only the label scanned last counts,
 * and none does once the screen is left. `cancel` drops the scan still being looked up.
 */
export function useLookupScanner(on: {
  scan?: () => void
  found: (found: LookupResult, code: string) => unknown
  failed: (message: string, code: string) => unknown
}) {
  let last = 0
  const cancel = () => { last++ }
  useScanner(async (code) => {
    const seq = ++last
    on.scan?.()
    try {
      const found = await lookupCode(code)
      if (seq === last) await on.found(found, code)
    }
    catch (e) {
      if (seq === last) await on.failed(toApiError(e).message, code)
    }
  })
  onBeforeUnmount(cancel)
  return { cancel }
}
