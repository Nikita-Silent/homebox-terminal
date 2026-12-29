import type { LookupResult } from '#shared/types/terminal'
import type { RouteLocationRaw } from 'vue-router'

interface LookupScreen {
  scan?: () => void
  /** Returns the address the label leads to, or nothing when it is dealt with on the screen. */
  found: (found: LookupResult, code: string) => RouteLocationRaw | undefined
  failed: (message: string, code: string) => RouteLocationRaw | undefined
}

// Shared by all screens: a label may be scanned on one that is just giving way to what the previous label opened.
let last = 0
let opened = ''
const shown = shallowRef<LookupScreen | null>(null)

/**
 * Scanner of a screen that does one thing per label. Answers may come out of order: only the label scanned last counts,
 * and none does once the employee has left the screen by hand. `cancel` drops the scan still being looked up.
 */
export function useLookupScanner(on: LookupScreen) {
  const router = useRouter()
  // The page's own address: it stays the same while the next page is loading.
  const own = useRoute()
  useScanner(async (code) => {
    const seq = ++last
    on.scan?.()
    const answer = await lookupCode(code).then(
      found => (screen: LookupScreen) => screen.found(found, code),
      e => (screen: LookupScreen) => screen.failed(toApiError(e).message, code),
    )
    const here = () => router.currentRoute.value.fullPath
    const counts = () => seq === last && (here() === own.fullPath || here() === opened)
    if (!counts()) return
    if (here() !== own.fullPath && shown.value === on) {
      // The previous label's page is still loading: it takes the answer, on this one a message or a choice would be lost.
      await until(shown).not.toBe(on)
      await nextTick()
      if (!counts()) return
    }
    const to = answer(shown.value ?? on)
    if (!to) return
    opened = router.resolve(to).fullPath
    await navigateTo(to)
  })
  onMounted(() => { shown.value = on })
  onBeforeUnmount(() => {
    if (shown.value === on) shown.value = null
  })
  return { cancel: () => { last++ } }
}
