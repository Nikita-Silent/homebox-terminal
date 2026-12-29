/** Scanner while browsing: an item label opens its card, a location label opens that location. */
export function useBrowseScanner(onUnknown: (message: string) => void) {
  useLookupScanner({
    found: (found, code) => {
      if (found.location) return `/browse/${found.location.id}`
      if (found.items.length === 1) return `/item/${found.items[0]!.id}`
      return { path: '/', query: { q: code } }
    },
    failed: (message) => { onUnknown(message) },
  })
}
