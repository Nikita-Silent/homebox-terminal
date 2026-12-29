export function pieces(n: number) {
  return `${n} шт.`
}

export function pathText(path: { name: string }[]) {
  return path.map(p => p.name).join(' / ')
}

/** Only a whole number above 1 can be moved in parts; Homebox also allows fractions, and those move as they are. */
export function canSplit(quantity: number) {
  return quantity > 1 && Number.isInteger(quantity)
}

/** How many to move now that the record has `has`: the chosen number, if that can still be taken. */
export function keepChosen(chosen: number, has: number) {
  return canSplit(has) ? Math.min(has, Math.max(1, Math.floor(chosen))) : has
}
