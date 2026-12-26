const DATABASE_NAME = 'brynetic-video-playlists';
const DATABASE_VERSION = 1;
const VIDEO_STORE = 'videos';

function openPlaylistDatabase(): Promise<IDBDatabase> {
  if (!globalThis.indexedDB) {
    return Promise.reject(new Error('Browser storage is unavailable for video playlists.'));
  }

  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(VIDEO_STORE)) {
        database.createObjectStore(VIDEO_STORE);
      }
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () =>
      reject(request.error ?? new Error('Could not open video playlist storage.'));
    request.onblocked = () =>
      reject(new Error('Video playlist storage is blocked by another app window.'));
  });
}

async function runVideoStoreRequest<T>(
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  const database = await openPlaylistDatabase();
  return new Promise<T>((resolve, reject) => {
    const transaction = database.transaction(VIDEO_STORE, mode);
    const request = operation(transaction.objectStore(VIDEO_STORE));
    let result!: T;
    request.onsuccess = () => {
      result = request.result;
    };
    request.onerror = () => {
      database.close();
      reject(request.error ?? new Error('Video playlist storage operation failed.'));
    };
    transaction.oncomplete = () => {
      database.close();
      resolve(result);
    };
    transaction.onabort = () => {
      database.close();
      reject(transaction.error ?? new Error('Video playlist storage operation was aborted.'));
    };
    transaction.onerror = () => {
      database.close();
      reject(transaction.error ?? new Error('Video playlist storage operation failed.'));
    };
  });
}

export async function savePlaylistVideo(storageId: string, file: Blob): Promise<void> {
  await runVideoStoreRequest('readwrite', (store) => store.put(file, storageId));
}

export async function loadPlaylistVideo(storageId: string): Promise<Blob | undefined> {
  return runVideoStoreRequest<Blob | undefined>('readonly', (store) => store.get(storageId));
}

export async function deletePlaylistVideo(storageId: string): Promise<void> {
  await runVideoStoreRequest('readwrite', (store) => store.delete(storageId));
}

export async function saveInputAsset(assetId: string, file: Blob): Promise<void> {
  await runVideoStoreRequest('readwrite', (store) => store.put(file, assetId));
}

export async function loadInputAsset(assetId: string): Promise<Blob | undefined> {
  return runVideoStoreRequest<Blob | undefined>('readonly', (store) => store.get(assetId));
}

export async function deleteInputAsset(assetId: string): Promise<void> {
  await runVideoStoreRequest('readwrite', (store) => store.delete(assetId));
}
