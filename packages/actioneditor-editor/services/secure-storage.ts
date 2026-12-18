/**
 * Secure storage service for encrypting/decrypting sensitive data (API keys)
 * using Web Crypto API with PBKDF2 key derivation and AES-GCM encryption.
 *
 * Security model:
 * - Master password → PBKDF2 (100k iterations, SHA-256) → derived AES-GCM-256 key
 * - Each secret encrypted with unique IV
 * - Derived key held in memory only, never persisted
 * - Salt stored alongside encrypted data (not secret)
 * - A verification hash is stored to validate the master password
 *
 * What it holds today: a person's own Claude, OpenAI and Gemini keys kept on this
 * device (lib/llm/own-keys/device.ts). The session locks after 24 hours without
 * use and on every reload. Work that is using a key holds the session open while it
 * runs (`holdSession`), so a long job does not lose its key halfway. A forgotten
 * password cannot be recovered: `resetSecureStorage` deletes the keys and the password.
 */

const SECURE_DB_NAME = "openreel-secure";
const SECURE_DB_VERSION = 1;
const STORE_SECRETS = "secrets";
const STORE_META = "meta";

const PBKDF2_ITERATIONS = 100_000;
const SALT_LENGTH = 16;
const IV_LENGTH = 12;

export interface SecureRecord {
  readonly id: string;
  readonly label: string;
  readonly encryptedData: ArrayBuffer;
  readonly iv: Uint8Array;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface MetaRecord {
  readonly id: string;
  readonly value: ArrayBuffer | Uint8Array;
}

let dbInstance: IDBDatabase | null = null;
let derivedKey: CryptoKey | null = null;
let inactivityTimer: ReturnType<typeof setTimeout> | null = null;

const MAX_UNLOCK_ATTEMPTS = 5;
const BASE_BACKOFF_MS = 1_000;
let failedAttempts = 0;
let lockedUntil = 0;

// Listeners notified when the session locks (for cache cleanup, etc.)
const lockListeners: Array<() => void> = [];
// Listeners notified when the session opens, locks, or the vault is set up or reset.
const changeListeners = new Set<() => void>();

function emitChange(): void {
  for (const listener of [...changeListeners]) {
    try {
      listener();
    } catch {
      /* a listener's problem */
    }
  }
}

/**
 * Register a callback for every change of the vault's state: set up, unlocked,
 * locked, reset. Returns an unsubscribe function.
 */
export function onSessionChange(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

/** Too many wrong passwords: wait `seconds`, or (when `final`) reset the vault. */
export class UnlockRefusedError extends Error {
  override readonly name = "UnlockRefusedError";
  readonly final: boolean;
  readonly seconds: number;
  constructor(final: boolean, seconds: number) {
    super(
      final
        ? "Too many wrong passwords. Reload the page to try again, or reset the keys on this device."
        : `Too many wrong passwords. Try again in ${seconds}s.`,
    );
    this.final = final;
    this.seconds = seconds;
  }
}

/**
 * Register a callback invoked whenever the session locks.
 * Returns an unsubscribe function.
 */
export function onSessionLock(listener: () => void): () => void {
  lockListeners.push(listener);
  return () => {
    const idx = lockListeners.indexOf(listener);
    if (idx >= 0) lockListeners.splice(idx, 1);
  };
}

const SESSION_TIMEOUT_MS = 24 * 60 * 60 * 1000; // 24 hours (under setTimeout's 24.8-day limit)
/** The longest one piece of work may hold the session open. A hold nobody released ends here. */
const MAX_HOLD_MS = 2 * 60 * 60 * 1000;

/** Work that is using a key right now, each with the time its hold runs out. */
const holds = new Map<number, number>();
let nextHoldId = 1;

function heldNow(): boolean {
  const now = Date.now();
  for (const [id, until] of holds) if (until <= now) holds.delete(id);
  return holds.size > 0;
}

function resetInactivityTimer(): void {
  if (inactivityTimer) {
    clearTimeout(inactivityTimer);
  }
  inactivityTimer = setTimeout(() => {
    // A job is using a key: look again later instead of taking the key from under it.
    if (derivedKey && heldNow()) {
      resetInactivityTimer();
      return;
    }
    lockSession();
  }, SESSION_TIMEOUT_MS);
  // A test's process, or a worker, does not stay alive for this timer.
  (inactivityTimer as { unref?: () => void }).unref?.();
}

/**
 * Keep the session from locking for inactivity while a piece of work uses a key.
 * It does not unlock anything: a locked session stays locked, and Lock, a reload
 * and a reset still end it at once. Call the returned function when the work ends;
 * the 24 hours then start again. A hold ends by itself after two hours.
 */
export function holdSession(): () => void {
  const id = nextHoldId++;
  holds.set(id, Date.now() + MAX_HOLD_MS);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds.delete(id);
    if (derivedKey && holds.size === 0) resetInactivityTimer();
  };
}

function createDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(SECURE_DB_NAME, SECURE_DB_VERSION);

    request.onerror = () => {
      reject(new Error(`Failed to open secure database: ${request.error?.message}`));
    };

    request.onsuccess = () => {
      resolve(request.result);
    };

    request.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;

      if (!db.objectStoreNames.contains(STORE_SECRETS)) {
        db.createObjectStore(STORE_SECRETS, { keyPath: "id" });
      }

      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: "id" });
      }
    };
  });
}

/** The open in progress, so two callers at once share one connection instead of each making their own. */
let dbOpening: Promise<IDBDatabase> | null = null;

async function getDatabase(): Promise<IDBDatabase> {
  if (dbInstance) return dbInstance;
  if (dbOpening) return dbOpening;
  const opening = createDatabase().then((db) => {
    db.onclose = () => {
      if (dbInstance === db) dbInstance = null;
    };
    // The vault is being reset (in another tab, or here): let go of this connection,
    // so the reset is not left waiting, and lock, since what this session could read
    // is being deleted. Set on the connection itself, so none is ever left without it.
    db.onversionchange = () => {
      db.close();
      if (dbInstance === db) dbInstance = null;
      lockSession();
      emitChange();
    };
    dbInstance = db;
    return db;
  });
  dbOpening = opening;
  try {
    return await opening;
  } finally {
    if (dbOpening === opening) dbOpening = null;
  }
}

function idbTransaction<T>(
  db: IDBDatabase,
  storeName: string,
  mode: "readonly" | "readwrite",
  operation: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    const request = operation(store);

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error(`IDB operation failed: ${request.error?.message}`));
  });
}

async function deriveKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveKey"],
  );

  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: salt.buffer as ArrayBuffer,
      iterations: PBKDF2_ITERATIONS,
      hash: "SHA-256",
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function encrypt(data: string, key: CryptoKey): Promise<{ encrypted: ArrayBuffer; iv: Uint8Array }> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const encoder = new TextEncoder();

  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv.buffer as ArrayBuffer },
    key,
    encoder.encode(data),
  );

  return { encrypted, iv };
}

async function decrypt(encrypted: ArrayBuffer, iv: Uint8Array, key: CryptoKey): Promise<string> {
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: iv.buffer as ArrayBuffer },
    key,
    encrypted,
  );

  return new TextDecoder().decode(decrypted);
}

/**
 * Check if a master password has been configured.
 */
export async function isMasterPasswordSet(): Promise<boolean> {
  const db = await getDatabase();
  const meta = await idbTransaction<MetaRecord | undefined>(
    db,
    STORE_META,
    "readonly",
    (store) => store.get("verification"),
  );
  return !!meta;
}

/**
 * Check if the session is currently unlocked.
 */
export function isSessionUnlocked(): boolean {
  return derivedKey !== null;
}

/**
 * Set up the master password for the first time.
 * Generates a random salt, derives a key, and stores a verification token.
 */
export async function setupMasterPassword(password: string): Promise<void> {
  if (password.length < 8) {
    throw new Error("Master password must be at least 8 characters");
  }

  const alreadySet = await isMasterPasswordSet();
  if (alreadySet) {
    throw new Error(
      "Master password already configured. Use changeMasterPassword instead.",
    );
  }

  const salt = crypto.getRandomValues(new Uint8Array(SALT_LENGTH));
  const key = await deriveKey(password, salt);

  // Create a verification token: encrypt a known string
  const verificationPlaintext = "openreel-verify-v1";
  const { encrypted: verificationData, iv: verificationIv } = await encrypt(verificationPlaintext, key);

  const db = await getDatabase();
  await idbTransaction(db, STORE_META, "readwrite", (store) =>
    store.put({ id: "salt", value: salt }),
  );
  await idbTransaction(db, STORE_META, "readwrite", (store) =>
    store.put({ id: "verification", value: verificationData }),
  );
  await idbTransaction(db, STORE_META, "readwrite", (store) =>
    store.put({ id: "verification_iv", value: verificationIv }),
  );

  derivedKey = key;

  resetInactivityTimer();
  emitChange();
}

/**
 * Unlock the session with the master password.
 * Verifies the password against the stored verification token.
 */
export function getUnlockBackoffMs(): number {
  if (failedAttempts === 0) return 0;
  const now = Date.now();
  return Math.max(0, lockedUntil - now);
}

export async function unlockSession(password: string): Promise<boolean> {
  if (failedAttempts >= MAX_UNLOCK_ATTEMPTS) {
    throw new UnlockRefusedError(true, 0);
  }

  const remaining = getUnlockBackoffMs();
  if (remaining > 0) {
    throw new UnlockRefusedError(false, Math.ceil(remaining / 1000));
  }

  const db = await getDatabase();
  const saltMeta = await idbTransaction<MetaRecord | undefined>(
    db,
    STORE_META,
    "readonly",
    (store) => store.get("salt"),
  );
  const verificationMeta = await idbTransaction<MetaRecord | undefined>(
    db,
    STORE_META,
    "readonly",
    (store) => store.get("verification"),
  );
  const verificationIvMeta = await idbTransaction<MetaRecord | undefined>(
    db,
    STORE_META,
    "readonly",
    (store) => store.get("verification_iv"),
  );

  if (!saltMeta || !verificationMeta || !verificationIvMeta) {
    throw new Error("Master password not configured");
  }

  const salt = saltMeta.value instanceof Uint8Array
    ? saltMeta.value
    : new Uint8Array(saltMeta.value as ArrayBuffer);
  const key = await deriveKey(password, salt);

  try {
    const iv = verificationIvMeta.value instanceof Uint8Array
      ? verificationIvMeta.value
      : new Uint8Array(verificationIvMeta.value as ArrayBuffer);
    const decrypted = await decrypt(verificationMeta.value as ArrayBuffer, iv, key);

    if (decrypted !== "openreel-verify-v1") {
      failedAttempts++;
      lockedUntil = Date.now() + BASE_BACKOFF_MS * Math.pow(2, failedAttempts - 1);
      return false;
    }
  } catch {
    failedAttempts++;
    lockedUntil = Date.now() + BASE_BACKOFF_MS * Math.pow(2, failedAttempts - 1);
    return false;
  }

  failedAttempts = 0;
  lockedUntil = 0;
  derivedKey = key;

  resetInactivityTimer();
  emitChange();
  return true;
}

/**
 * Lock the session, clearing the derived key from memory.
 */
export function lockSession(): void {
  const wasOpen = derivedKey !== null;
  derivedKey = null;

  if (inactivityTimer) {
    clearTimeout(inactivityTimer);
    inactivityTimer = null;
  }

  for (const listener of lockListeners) {
    listener();
  }
  if (wasOpen) emitChange();
}

/**
 * Change the master password. Re-encrypts all stored secrets.
 */
export async function changeMasterPassword(
  currentPassword: string,
  newPassword: string,
): Promise<boolean> {
  if (newPassword.length < 8) {
    throw new Error("New password must be at least 8 characters");
  }

  // Verify current password
  const unlocked = await unlockSession(currentPassword);
  if (!unlocked || !derivedKey) {
    return false;
  }

  const oldKey = derivedKey;

  // Decrypt all existing secrets
  const db = await getDatabase();
  const allSecrets = await new Promise<SecureRecord[]>((resolve, reject) => {
    const tx = db.transaction(STORE_SECRETS, "readonly");
    const store = tx.objectStore(STORE_SECRETS);
    const request = store.getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  const decryptedSecrets: Array<{ id: string; label: string; value: string; createdAt: number }> = [];
  for (const record of allSecrets) {
    const iv = record.iv instanceof Uint8Array
      ? record.iv
      : new Uint8Array(record.iv as unknown as ArrayBuffer);
    const value = await decrypt(record.encryptedData, iv, oldKey);
    decryptedSecrets.push({
      id: record.id,
      label: record.label,
      value,
      createdAt: record.createdAt,
    });
  }

  // Set up new password
  const newSalt = crypto.getRandomValues(new Uint8Array(SALT_LENGTH));
  const newKey = await deriveKey(newPassword, newSalt);

  // Store new salt and verification
  const verificationPlaintext = "openreel-verify-v1";
  const { encrypted: verificationData, iv: verificationIv } = await encrypt(verificationPlaintext, newKey);

  await idbTransaction(db, STORE_META, "readwrite", (store) =>
    store.put({ id: "salt", value: newSalt }),
  );
  await idbTransaction(db, STORE_META, "readwrite", (store) =>
    store.put({ id: "verification", value: verificationData }),
  );
  await idbTransaction(db, STORE_META, "readwrite", (store) =>
    store.put({ id: "verification_iv", value: verificationIv }),
  );

  // Re-encrypt all secrets with new key
  for (const secret of decryptedSecrets) {
    const { encrypted, iv } = await encrypt(secret.value, newKey);
    const record: SecureRecord = {
      id: secret.id,
      label: secret.label,
      encryptedData: encrypted,
      iv,
      createdAt: secret.createdAt,
      updatedAt: Date.now(),
    };
    await idbTransaction(db, STORE_SECRETS, "readwrite", (store) =>
      store.put(record),
    );
  }

  derivedKey = newKey;
  resetInactivityTimer();
  emitChange();
  return true;
}

/**
 * Save an encrypted secret (API key).
 * Session must be unlocked.
 */
export async function saveSecret(id: string, label: string, value: string): Promise<void> {
  if (!derivedKey) {
    throw new Error("Session is locked. Unlock with master password first.");
  }

  resetInactivityTimer();

  const { encrypted, iv } = await encrypt(value, derivedKey);

  const db = await getDatabase();
  // Check if record exists to preserve createdAt
  const existing = await idbTransaction<SecureRecord | undefined>(
    db,
    STORE_SECRETS,
    "readonly",
    (store) => store.get(id),
  );

  const record: SecureRecord = {
    id,
    label,
    encryptedData: encrypted,
    iv,
    createdAt: existing?.createdAt ?? Date.now(),
    updatedAt: Date.now(),
  };

  await idbTransaction(db, STORE_SECRETS, "readwrite", (store) =>
    store.put(record),
  );
}

/**
 * Retrieve and decrypt a secret.
 * Session must be unlocked.
 */
export async function getSecret(id: string): Promise<string | null> {
  if (!derivedKey) {
    throw new Error("Session is locked. Unlock with master password first.");
  }

  resetInactivityTimer();

  const db = await getDatabase();
  const record = await idbTransaction<SecureRecord | undefined>(
    db,
    STORE_SECRETS,
    "readonly",
    (store) => store.get(id),
  );

  if (!record) {
    return null;
  }

  const iv = record.iv instanceof Uint8Array
    ? record.iv
    : new Uint8Array(record.iv as unknown as ArrayBuffer);

  return await decrypt(record.encryptedData, iv, derivedKey);
}

/**
 * Delete a secret.
 */
export async function deleteSecret(id: string): Promise<void> {
  if (!derivedKey) {
    throw new Error("Session is locked");
  }

  resetInactivityTimer();

  const db = await getDatabase();
  await idbTransaction(db, STORE_SECRETS, "readwrite", (store) =>
    store.delete(id),
  );
}

/**
 * List all stored secret metadata (without decrypted values).
 */
export async function listSecrets(): Promise<Array<{ id: string; label: string; createdAt: number; updatedAt: number }>> {
  const db = await getDatabase();
  const records = await new Promise<SecureRecord[]>((resolve, reject) => {
    const tx = db.transaction(STORE_SECRETS, "readonly");
    const store = tx.objectStore(STORE_SECRETS);
    const request = store.getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  return records.map((r) => ({
    id: r.id,
    label: r.label,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  }));
}

/**
 * Completely reset all secure storage (master password + all secrets).
 * Use with caution — this is irreversible. It needs no password: this is what a
 * person who forgot theirs does, and what it deletes is only readable with it.
 * Afterwards a new master password can be set.
 */
export async function resetSecureStorage(): Promise<void> {
  lockSession();
  holds.clear();

  // An open that is still on its way would hold the vault after the delete began.
  if (dbOpening) await dbOpening.catch(() => undefined);
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }

  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(SECURE_DB_NAME);
    let waiting: ReturnType<typeof setTimeout> | null = null;
    request.onsuccess = () => {
      if (waiting) clearTimeout(waiting);
      resolve();
    };
    request.onerror = () => {
      if (waiting) clearTimeout(waiting);
      reject(new Error("Failed to reset secure storage"));
    };
    // Something still has the vault open. Other tabs let go as soon as they hear of
    // the delete, so give them a moment. A tab that does not is told about: the delete
    // goes through when it closes, and the caller is not left waiting with no answer.
    request.onblocked = () => {
      waiting ??= setTimeout(() => reject(new Error("Secure storage is open in another tab")), 3000);
    };
  });

  // The wrong guesses were against the password that is now gone.
  failedAttempts = 0;
  lockedUntil = 0;
  emitChange();
}

// Lock session and close database when tab is closing
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("beforeunload", () => {
    lockSession();
    if (dbInstance) {
      dbInstance.close();
      dbInstance = null;
    }
  });
}
