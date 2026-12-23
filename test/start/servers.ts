/**
 * The two copies of the build that `pnpm test:start` starts
 * (playwright.start.config.ts), each on a port of its own: the site as it
 * ships, with the guest editor on, and the same build with guests off
 * (`PUBLIC_GUEST_EDITOR=0`). Where a visitor who is not signed in is sent
 * depends on that switch, so the pages are checked under both.
 */
export const START_PORT = Number(process.env.START_PORT || 3200);
export const ORIGIN = `http://127.0.0.1:${START_PORT}`;
export const NO_GUESTS_PORT = START_PORT + 1;
export const NO_GUESTS_ORIGIN = `http://127.0.0.1:${NO_GUESTS_PORT}`;
