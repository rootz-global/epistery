import { describe, it, expect, vi, afterEach } from 'vitest';
// @ts-ignore - plain browser module; its window/navigator uses are inside methods or guarded
import { RivetWallet } from '../client/wallet.js';

interface MockIDBRequest {
  result?: any;
  error?: any;
  onsuccess: ((event?: any) => void) | null;
  onerror: ((event?: any) => void) | null;
  onupgradeneeded?: ((event?: any) => void) | null;
}

interface MockIDBTransaction {
  error: any;
  oncomplete: ((event?: any) => void) | null;
  onerror: ((event?: any) => void) | null;
  onabort: ((event?: any) => void) | null;
  objectStore: ReturnType<typeof vi.fn>;
}

function createMockIndexedDB() {
  const putRequest: MockIDBRequest = {
    error: null,
    onsuccess: null,
    onerror: null,
  };
  const getRequest: MockIDBRequest = {
    result: undefined,
    error: null,
    onsuccess: null,
    onerror: null,
  };

  const store = {
    put: vi.fn(() => putRequest),
    get: vi.fn(() => getRequest),
  };

  const transaction: MockIDBTransaction = {
    error: null,
    oncomplete: null,
    onerror: null,
    onabort: null,
    objectStore: vi.fn(() => store),
  };

  const db = {
    transaction: vi.fn(() => transaction),
    close: vi.fn(),
    objectStoreNames: { contains: vi.fn(() => true) },
    createObjectStore: vi.fn(),
  };

  const openRequest: MockIDBRequest = {
    result: db,
    error: null,
    onsuccess: null,
    onerror: null,
    onupgradeneeded: null,
  };

  const mockIndexedDB = {
    open: vi.fn(() => openRequest),
  };

  return { mockIndexedDB, openRequest, db, transaction, store, putRequest, getRequest };
}

function flushMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('RivetWallet IndexedDB master key durability (#30)', () => {
  const originalIndexedDB = (globalThis as any).indexedDB;

  afterEach(() => {
    if (originalIndexedDB === undefined) {
      delete (globalThis as any).indexedDB;
    } else {
      (globalThis as any).indexedDB = originalIndexedDB;
    }
  });

  describe('storeMasterKey', () => {
    it('resolves only on transaction.oncomplete (not putRequest.onsuccess) and closes db', async () => {
      const { mockIndexedDB, openRequest, db, transaction, store, putRequest } = createMockIndexedDB();
      (globalThis as any).indexedDB = mockIndexedDB;

      const fakeKey = { type: 'secret', extractable: false };
      let settled = false;
      const promise = RivetWallet.storeMasterKey('rivet-1', fakeKey).then(() => {
        settled = true;
      });

      openRequest.onsuccess?.();

      expect(db.transaction).toHaveBeenCalledWith(['masterKeys'], 'readwrite', { durability: 'strict' });
      expect(store.put).toHaveBeenCalledWith({ keyId: 'rivet-1', masterKey: fakeKey });

      // Stage write: putRequest.onsuccess must NOT resolve or close db
      putRequest.onsuccess?.();
      await flushMicrotasks();
      expect(settled).toBe(false);
      expect(db.close).not.toHaveBeenCalled();

      // Commit transaction: now resolve and close db
      transaction.oncomplete?.();
      await promise;
      expect(settled).toBe(true);
      expect(db.close).toHaveBeenCalledTimes(1);
    });

    it('rejects with QuotaExceededError when putRequest.onsuccess is followed by transaction.onabort', async () => {
      const { mockIndexedDB, openRequest, db, transaction, putRequest } = createMockIndexedDB();
      (globalThis as any).indexedDB = mockIndexedDB;

      const quotaErr = new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      let resolvedEarly = false;
      const promise = RivetWallet.storeMasterKey('rivet-quota', { type: 'secret' }).then(() => {
        resolvedEarly = true;
      });

      openRequest.onsuccess?.();

      // putRequest.onsuccess fires before commit — must NOT resolve early
      putRequest.onsuccess?.();
      await flushMicrotasks();
      expect(resolvedEarly).toBe(false);
      expect(db.close).not.toHaveBeenCalled();

      // Commit fails with QuotaExceededError and aborts the transaction
      transaction.error = quotaErr;
      transaction.onabort?.();

      await expect(promise).rejects.toBe(quotaErr);
      expect(resolvedEarly).toBe(false);
      expect(db.close).toHaveBeenCalledTimes(1);
    });

    it('rejects with transaction.error on transaction.onerror and closes db once', async () => {
      const { mockIndexedDB, openRequest, db, transaction } = createMockIndexedDB();
      (globalThis as any).indexedDB = mockIndexedDB;

      const txErr = new DOMException('Transaction failed', 'UnknownError');
      const promise = RivetWallet.storeMasterKey('rivet-err', { type: 'secret' });

      openRequest.onsuccess?.();

      transaction.error = txErr;
      transaction.onerror?.({ target: transaction });
      // Standard IndexedDB subsequently fires onabort after an error
      transaction.onabort?.();

      await expect(promise).rejects.toBe(txErr);
      expect(db.close).toHaveBeenCalledTimes(1);
    });

    it('preserves putRequest.error when transaction.onerror fires before tx.error is populated', async () => {
      const { mockIndexedDB, openRequest, db, transaction, putRequest } = createMockIndexedDB();
      (globalThis as any).indexedDB = mockIndexedDB;

      const quotaErr = new DOMException('Quota exceeded on put', 'QuotaExceededError');
      const promise = RivetWallet.storeMasterKey('rivet-bubble', { type: 'secret' });

      openRequest.onsuccess?.();

      // During error bubbling in IndexedDB, transaction.error can still be null
      // while putRequest.error holds the actual DOMException.
      transaction.error = null;
      putRequest.error = quotaErr;
      transaction.onerror?.({ target: putRequest });

      await expect(promise).rejects.toBe(quotaErr);
      expect(db.close).toHaveBeenCalledTimes(1);
    });

    it('rejects with a descriptive error when transaction.onabort fires with no error object', async () => {
      const { mockIndexedDB, openRequest, db, transaction } = createMockIndexedDB();
      (globalThis as any).indexedDB = mockIndexedDB;

      const promise = RivetWallet.storeMasterKey('rivet-abort-null', { type: 'secret' });
      openRequest.onsuccess?.();

      transaction.error = null;
      transaction.onabort?.();

      await expect(promise).rejects.toThrow('storeMasterKey: transaction aborted before commit');
      expect(db.close).toHaveBeenCalledTimes(1);
    });

    it('closes db and rejects if db.transaction throws synchronously', async () => {
      const { mockIndexedDB, openRequest, db } = createMockIndexedDB();
      const syncErr = new DOMException('Store missing', 'NotFoundError');
      db.transaction.mockImplementationOnce(() => {
        throw syncErr;
      });
      (globalThis as any).indexedDB = mockIndexedDB;

      const promise = RivetWallet.storeMasterKey('rivet-sync-err', { type: 'secret' });
      openRequest.onsuccess?.();

      await expect(promise).rejects.toBe(syncErr);
      expect(db.close).toHaveBeenCalledTimes(1);
    });
  });

  describe('getMasterKey', () => {
    it('resolves with the stored master key and closes db once', async () => {
      const { mockIndexedDB, openRequest, db, getRequest } = createMockIndexedDB();
      (globalThis as any).indexedDB = mockIndexedDB;

      const fakeKey = { type: 'secret', extractable: false };
      const promise = RivetWallet.getMasterKey('rivet-1');

      openRequest.onsuccess?.();
      getRequest.result = { keyId: 'rivet-1', masterKey: fakeKey };
      getRequest.onsuccess?.();

      await expect(promise).resolves.toBe(fakeKey);
      expect(db.close).toHaveBeenCalledTimes(1);
    });

    it('rejects and closes db when transaction.onabort fires', async () => {
      const { mockIndexedDB, openRequest, db, transaction } = createMockIndexedDB();
      (globalThis as any).indexedDB = mockIndexedDB;

      const abortErr = new DOMException('Aborted', 'AbortError');
      const promise = RivetWallet.getMasterKey('rivet-abort');

      openRequest.onsuccess?.();
      transaction.error = abortErr;
      transaction.onabort?.();

      await expect(promise).rejects.toBe(abortErr);
      expect(db.close).toHaveBeenCalledTimes(1);
    });

    it('rejects with getRequest.error and closes db once even if onabort follows', async () => {
      const { mockIndexedDB, openRequest, db, transaction, getRequest } = createMockIndexedDB();
      (globalThis as any).indexedDB = mockIndexedDB;

      const readErr = new DOMException('Read failed', 'UnknownError');
      const promise = RivetWallet.getMasterKey('rivet-read-err');

      openRequest.onsuccess?.();
      getRequest.error = readErr;
      getRequest.onerror?.();
      transaction.onabort?.();

      await expect(promise).rejects.toBe(readErr);
      expect(db.close).toHaveBeenCalledTimes(1);
    });
  });
});
