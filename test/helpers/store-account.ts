/**
 * For a test of the search store that works for one person throughout: every
 * store request it makes reaches that person's namespaces
 * (lib/source/store/account.ts). Import it for its effect, before the code
 * under test runs. `ns("source-text-v1")` is the namespace such a request
 * names.
 */
import { accountNamespace, storeAccountKey, useStoreAccountForProcess } from "../../lib/source/store/account";

export const TEST_STORE_USER = "test-store-user";
export const TEST_STORE_ACCOUNT = storeAccountKey(TEST_STORE_USER);
useStoreAccountForProcess(TEST_STORE_USER);

export const ns = (name: string): string => accountNamespace(TEST_STORE_ACCOUNT, name);
