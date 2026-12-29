import type { CartLine } from '~/composables/useCart'

const key = (userId: string) => `hbt:cart:${userId}`

/**
 * The cart belongs to the signed-in employee: it is loaded on sign-in, hidden on sign-out
 * (the next person must not see it) and waits for the same employee after an idle sign-out.
 */
export default defineNuxtPlugin(() => {
  const { user } = useAuth()
  const { lines } = useCart()
  /** Whose cart is loaded: a change made just before a sign-in or sign-out is still saved as theirs. */
  let owner: string | null = null

  watch(() => user.value?.id ?? null, (userId) => {
    owner = userId
    let saved: CartLine[] = []
    if (userId) {
      try {
        saved = JSON.parse(localStorage.getItem(key(userId)) ?? '[]') as CartLine[]
      }
      catch {
        // Storage unavailable or damaged: start empty.
      }
    }
    lines.value = Array.isArray(saved) ? saved : []
  }, { immediate: true })

  watch(lines, (value) => {
    if (!owner) return
    try {
      if (value.length) localStorage.setItem(key(owner), JSON.stringify(value))
      else localStorage.removeItem(key(owner))
    }
    catch {
      // Private mode or full storage: the cart still works for this page session.
    }
  }, { deep: true })
})
