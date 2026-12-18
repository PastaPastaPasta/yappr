// Stands in for the tip and profile services in the tip-modal fixture: nothing is sent.
// Each credit tip goes through `tipTest`, so a test can steer its answer.

const state = {
  sends: 0,
  answer: { success: true } as { success: boolean; error?: string; errorCode?: string },
}

declare global {
  interface Window {
    tipTest: { state: typeof state }
  }
}

window.tipTest = { state }

export const CREDITS_PER_DASH = 100_000_000_000
export const MIN_TIP_CREDITS = 100_000_000
export const tipService = {
  formatDash: (dash: number) => `${dash.toFixed(4)} DASH`,
  creditsToDash: (credits: number) => credits / CREDITS_PER_DASH,
  dashToCredits: (dash: number) => Math.floor(dash * CREDITS_PER_DASH),
  sendTip: async () => {
    state.sends++
    return state.answer
  },
}

export const unifiedProfileService = {
  getPaymentUris: async () => [{ scheme: 'dash:', uri: 'dash:yWUs17ht6ZcAw2EgZkEetnaLW9uX3aWfsw', label: 'Dash' }],
}
