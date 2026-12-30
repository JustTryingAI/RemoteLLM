import type { ImageUpload } from './types';

/**
 * Исходящее сообщение: лежит на устройстве, пока компьютер не подтвердит приём.
 * waiting — ждёт связи или, если есть error, пока компьютер сможет принять; failed — компьютер отказал, решать человеку.
 */
export type Outgoing = {
  id: string; chatId: string; text: string; images: ImageUpload[];
  /** Когда отправлено человеком, по часам устройства. */
  at: number;
  state: 'sending' | 'waiting' | 'failed'; error?: string;
  /** Запрос ушёл, а ответа не было: компьютер мог принять сообщение. */
  maybe?: boolean;
};

/** Вернуть в поле можно только то, что компьютер точно не принял: иначе человек отправит то же второй раз. */
export const returnable = (m: Outgoing) => m.state === 'failed' || (m.state === 'waiting' && !m.maybe);

const done = <T>(r: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});

// IndexedDB, а не localStorage: туда не помещаются картинки.
async function run<T>(mode: IDBTransactionMode, act: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const open = indexedDB.open('remotellm.outbox', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('messages', { keyPath: 'id' });
  const db = await done(open);
  try {
    return await done(act(db.transaction('messages', mode).objectStore('messages')));
  } finally {
    db.close();
  }
}

/** Без хранилища (приватное окно) сообщения живут, пока открыта страница. */
export const stored = {
  all: () => run('readonly', (s) => s.getAll() as IDBRequest<Outgoing[]>).catch(() => []),
  put: (m: Outgoing) => run('readwrite', (s) => s.put(m)).catch(() => undefined),
  delete: (id: string) => run('readwrite', (s) => s.delete(id)).catch(() => undefined),
  clear: () => run('readwrite', (s) => s.clear()).catch(() => undefined),
};

// randomUUID есть только на https и localhost, а телефон часто заходит по http.
export const sendId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
