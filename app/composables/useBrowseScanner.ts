/** Scanner while browsing: an item label opens its card, a location label opens that location. */
export function useBrowseScanner(onUnknown: (message: string) => void) {
  useLookupScanner({
    found: (found, code) => {
      if (found.location) return navigateTo(`/browse/${found.location.id}`)
      if (found.items.length === 1) return navigateTo(`/item/${found.items[0]!.id}`)
      return navigateTo({ path: '/', query: { q: code } })
    },
    failed: message => onUnknown(message),
  })
}
