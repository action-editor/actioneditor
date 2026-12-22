/**
 * turbopuffer's public surface: the setup page's test of this install's own
 * key. The store itself is core (lib/source/store): it reads the key and the
 * region from the environment, where the setup page's stored values are put.
 */
export { checkTurbopufferSetup, turbopufferRegion } from "./check";
