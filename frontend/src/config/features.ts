/**
 * Feature switches read from the front end's .env (Vite: restart `npm run dev` after changing them).
 */

/**
 * VITE_HIDE_BUILT_IN_EPIC=true hides the app's own Epic integration (patient "Connect Epic MyChart", Epic rows in
 * Health connections, the provider's Epic card in Settings and the Epic chart card on a patient's page), e.g. while
 * testing Epic through the Bitsol Connect panel instead. Default: shown.
 */
export const HIDE_BUILT_IN_EPIC = ['true', '1', 'yes'].includes(
  String(import.meta.env.VITE_HIDE_BUILT_IN_EPIC ?? '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .toLowerCase(),
);
