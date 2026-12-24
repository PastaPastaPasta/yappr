/** The inputs a quote answers: an amount quoted for other inputs is never shown for these. */
export function cryptoQuoteKey(
  fiatAmount: number | undefined | null,
  fiatCurrency: string | undefined | null,
  scheme: string | undefined | null
): string {
  return `${fiatAmount ?? ''}|${(fiatCurrency ?? '').toUpperCase()}|${(scheme ?? '').toLowerCase()}`
}
