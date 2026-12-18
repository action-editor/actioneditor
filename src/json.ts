/**
 * A value a server function can send to the browser. Server functions check
 * their return type for this; data read from the database as `unknown` or
 * `Record<string, unknown>` is cast to it at the point it is returned.
 */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
