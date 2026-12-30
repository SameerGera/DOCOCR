const DB_NAME = 'dococr_local_templates';
const STORE_NAME = 'letterheads';
const DB_VERSION = 1;

export const BUNDLED_TEMPLATE_URL = '/clinic-template.jpg';
export const TEMPLATE_NONE_SENTINEL = 'none';

function openTemplateDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open IndexedDB'));
  });
}

function keyForUser(userId: number): string {
  return `user:${userId}:letterhead`;
}

export async function saveLetterheadTemplate(userId: number, dataUrl: string): Promise<void> {
  try {
    const db = await openTemplateDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(dataUrl, keyForUser(userId));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to save template'));
    });
    db.close();
  } catch {
    // Graceful no-op in restricted browser contexts.
  }
}

export async function loadLetterheadTemplate(userId: number): Promise<string | null> {
  try {
    const db = await openTemplateDb();
    const result = await new Promise<string | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(keyForUser(userId));
      req.onsuccess = () => {
        resolve(typeof req.result === 'string' ? req.result : null);
      };
      req.onerror = () => reject(req.error ?? new Error('Failed to load template'));
    });
    db.close();
    return result;
  } catch {
    return null;
  }
}

export async function deleteLetterheadTemplate(userId: number): Promise<void> {
  try {
    const db = await openTemplateDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(keyForUser(userId));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to delete template'));
    });
    db.close();
  } catch {
    // Graceful no-op in restricted browser contexts.
  }
}

export function resolveActiveTemplateUrl(
  storedValue: string | null,
  bundledAvailable: boolean
): string | null {
  if (storedValue === TEMPLATE_NONE_SENTINEL) {
    return null;
  }
  if (storedValue) {
    return storedValue;
  }
  return bundledAvailable ? BUNDLED_TEMPLATE_URL : null;
}
