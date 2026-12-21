// IndexedDB can store larger result sets than localStorage, separated by key mode (7K / 4K).
let database;
function open() {
  return (database ||= new Promise((resolve, reject) => {
    const request = indexedDB.open("ppy-personal", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("state");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }));
}
function storeKey(keys) {
  return Number(keys) === 4 ? "latest:4" : Number(keys) === 7 ? "latest:7" : "latest";
}
export async function loadPersonalResult(keys) {
  try {
    const db = await open();
    const primary = await new Promise((resolve, reject) => {
      const r = db.transaction("state").objectStore("state").get(storeKey(keys));
      r.onsuccess = () => resolve(r.result || null);
      r.onerror = () => reject(r.error);
    });
    if (primary) return primary;
    if (Number(keys) === 7 || keys === undefined) {
      return await new Promise((resolve, reject) => {
        const r = db.transaction("state").objectStore("state").get("latest");
        r.onsuccess = () => resolve(r.result || null);
        r.onerror = () => reject(r.error);
      });
    }
    return null;
  } catch {
    return null;
  }
}
export async function savePersonalResult(result, keys) {
  try {
    const k = keys ?? result?.query?.keys ?? 7;
    const db = await open();
    const tx = db.transaction("state", "readwrite");
    tx.objectStore("state").put(result, storeKey(k));
    tx.objectStore("state").put(result, "latest");
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    /* Storage disabled/full: browser session still retains server history. */
  }
}
