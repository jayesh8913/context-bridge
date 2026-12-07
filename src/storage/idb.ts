import type { CapturedAsset, ConversationIR, TargetPlatform } from "../core/ir";

const DB_NAME = "context_bridge_db";
const DB_VERSION = 2;
const STORE_CONVERSATIONS = "conversations";
const STORE_ASSETS = "assets";
const STORE_SETTINGS = "settings";

export type StorageCapMb = 100 | 250 | 500;
export type EvictionPolicy = "oldest-threads" | "blobs-first" | "manual-stop";

export interface BridgeSettings {
  includePii: boolean;
  keepLatestArtifactsOnly: boolean;
  compressAssistantFiller: boolean;
  includeCustomInstructions: boolean;
  includeDocumentExtracts: boolean;
  requireHandshake: boolean;
  preferredTarget: TargetPlatform;
  storageCapMb: StorageCapMb;
  evictionPolicy: EvictionPolicy;
}

export const DEFAULT_SETTINGS: BridgeSettings = {
  includePii: true,
  keepLatestArtifactsOnly: true,
  compressAssistantFiller: true,
  includeCustomInstructions: true,
  includeDocumentExtracts: true,
  requireHandshake: true,
  preferredTarget: "active-tab",
  storageCapMb: 250,
  evictionPolicy: "oldest-threads",
};

export interface StoredConversationRecord {
  id: string;
  ir: ConversationIR;
  savedAt: number;
  lastOpenedAt: number;
  pinned: boolean;
  assetCount: number;
  assetBytes: number;
  irBytes: number;
}

export interface HistorySummary {
  id: string;
  title: string;
  sourcePlatform: ConversationIR["sourcePlatform"];
  turnCount: number;
  savedAt: number;
  lastOpenedAt: number;
  pinned: boolean;
  assetCount: number;
  assetBytes: number;
  irBytes: number;
  totalBytes: number;
}

export interface StorageUsageSummary {
  totalBytes: number;
  capBytes: number;
  threadCount: number;
  pinnedCount: number;
  assetCount: number;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_CONVERSATIONS)) {
        const convStore = db.createObjectStore(STORE_CONVERSATIONS, { keyPath: "id" });
        convStore.createIndex("byLastOpened", "lastOpenedAt", { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_ASSETS)) {
        const assetStore = db.createObjectStore(STORE_ASSETS, { keyPath: "blobId" });
        assetStore.createIndex("byConversation", "conversationId", { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
        db.createObjectStore(STORE_SETTINGS, { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("Failed to open IndexedDB"));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

/** Normalize v1 records (raw ConversationIR stored directly) to v2 StoredConversationRecord. */
function normalizeRecord(raw: unknown): StoredConversationRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, any>;
  if (obj.ir && typeof obj.ir === "object") {
    return obj as StoredConversationRecord;
  }
  if (obj.schemaVersion === 1 && obj.id && Array.isArray(obj.turns)) {
    const ir = obj as ConversationIR;
    const irBytes = new TextEncoder().encode(JSON.stringify(ir)).byteLength;
    return {
      id: ir.id,
      ir,
      savedAt: ir.extractedAt || Date.now(),
      lastOpenedAt: ir.extractedAt || Date.now(),
      pinned: false,
      assetCount: 0,
      assetBytes: 0,
      irBytes,
    };
  }
  return null;
}

function toSummary(rec: StoredConversationRecord): HistorySummary {
  return {
    id: rec.id,
    title: rec.ir.title,
    sourcePlatform: rec.ir.sourcePlatform,
    turnCount: rec.ir.turns.length,
    savedAt: rec.savedAt,
    lastOpenedAt: rec.lastOpenedAt,
    pinned: rec.pinned,
    assetCount: rec.assetCount,
    assetBytes: rec.assetBytes,
    irBytes: rec.irBytes,
    totalBytes: rec.irBytes + rec.assetBytes,
  };
}

async function deleteAssetsForConversationInTx(
  assetStore: IDBObjectStore,
  conversationId: string
): Promise<void> {
  const index = assetStore.index("byConversation");
  const keys = await idbReq<IDBValidKey[]>(index.getAllKeys(conversationId));
  for (const key of keys) {
    assetStore.delete(key);
  }
}

export async function saveConversationState(
  ir: ConversationIR,
  assets: CapturedAsset[],
  settings: BridgeSettings = DEFAULT_SETTINGS
): Promise<{ evictedThreads: number; strippedAssets: number; warning?: string }> {
  // Best-effort persistent storage request so Chrome doesn't evict saved history under pressure
  try {
    await navigator.storage?.persist?.();
  } catch {
    // Ignore if unavailable
  }

  const db = await openDb();
  const tx = db.transaction([STORE_CONVERSATIONS, STORE_ASSETS], "readwrite");
  const convStore = tx.objectStore(STORE_CONVERSATIONS);
  const assetStore = tx.objectStore(STORE_ASSETS);

  const existingRaw = await idbReq(convStore.get(ir.id));
  const existing = normalizeRecord(existingRaw);

  const allRaw = await idbReq<unknown[]>(convStore.getAll());
  const others = allRaw
    .map(normalizeRecord)
    .filter((r): r is StoredConversationRecord => r !== null && r.id !== ir.id)
    .sort((a, b) => a.lastOpenedAt - b.lastOpenedAt); // oldest first

  const capBytes = settings.storageCapMb * 1024 * 1024;
  const irBytes = new TextEncoder().encode(JSON.stringify(ir)).byteLength;
  let incomingAssetBytes = assets.reduce((sum, a) => sum + a.sizeBytes, 0);
  let othersBytes = others.reduce((sum, r) => sum + r.irBytes + r.assetBytes, 0);

  let evictedThreads = 0;
  let strippedAssets = 0;
  let warning: string | undefined;
  let assetsToStore = assets;

  if (othersBytes + irBytes + incomingAssetBytes > capBytes) {
    if (settings.evictionPolicy === "manual-stop") {
      if (othersBytes + irBytes + incomingAssetBytes > capBytes && assets.length > 0) {
        assetsToStore = [];
        incomingAssetBytes = 0;
        warning = `Storage cap (${settings.storageCapMb} MB) reached: saved text thread only, skipped caching binary files. Free space in History & Storage.`;
      }
    } else if (settings.evictionPolicy === "blobs-first") {
      // Strip heavy attachments from oldest unpinned threads first while keeping their text IR
      for (const rec of others) {
        if (othersBytes + irBytes + incomingAssetBytes <= capBytes) break;
        if (rec.pinned || rec.assetBytes === 0) continue;
        await deleteAssetsForConversationInTx(assetStore, rec.id);
        othersBytes -= rec.assetBytes;
        rec.assetBytes = 0;
        rec.assetCount = 0;
        convStore.put(rec);
        strippedAssets += 1;
      }
      // If still over cap, evict oldest unpinned threads completely
      for (const rec of others) {
        if (othersBytes + irBytes + incomingAssetBytes <= capBytes) break;
        if (rec.pinned) continue;
        await deleteAssetsForConversationInTx(assetStore, rec.id);
        convStore.delete(rec.id);
        othersBytes -= rec.irBytes + rec.assetBytes;
        evictedThreads += 1;
      }
    } else {
      // "oldest-threads"
      for (const rec of others) {
        if (othersBytes + irBytes + incomingAssetBytes <= capBytes) break;
        if (rec.pinned) continue;
        await deleteAssetsForConversationInTx(assetStore, rec.id);
        convStore.delete(rec.id);
        othersBytes -= rec.irBytes + rec.assetBytes;
        evictedThreads += 1;
      }
    }
  }

  // Replace assets for this conversation ID cleanly
  await deleteAssetsForConversationInTx(assetStore, ir.id);
  for (const asset of assetsToStore) {
    assetStore.put(asset);
  }

  const now = Date.now();
  const record: StoredConversationRecord = {
    id: ir.id,
    ir,
    savedAt: existing?.savedAt ?? now,
    lastOpenedAt: now,
    pinned: existing?.pinned ?? false,
    assetCount: assetsToStore.length,
    assetBytes: incomingAssetBytes,
    irBytes,
  };
  convStore.put(record);

  await txDone(tx);
  db.close();
  return { evictedThreads, strippedAssets, warning };
}

export async function listHistorySummaries(): Promise<HistorySummary[]> {
  const db = await openDb();
  const tx = db.transaction(STORE_CONVERSATIONS, "readonly");
  const allRaw = await idbReq<unknown[]>(tx.objectStore(STORE_CONVERSATIONS).getAll());
  await txDone(tx);
  db.close();

  return allRaw
    .map(normalizeRecord)
    .filter((r): r is StoredConversationRecord => r !== null)
    .map(toSummary)
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.lastOpenedAt - a.lastOpenedAt;
    });
}

export async function getStorageUsageSummary(
  settings: BridgeSettings = DEFAULT_SETTINGS
): Promise<StorageUsageSummary> {
  const items = await listHistorySummaries();
  let totalBytes = 0;
  let pinnedCount = 0;
  let assetCount = 0;
  for (const item of items) {
    totalBytes += item.totalBytes;
    if (item.pinned) pinnedCount += 1;
    assetCount += item.assetCount;
  }
  return {
    totalBytes,
    capBytes: settings.storageCapMb * 1024 * 1024,
    threadCount: items.length,
    pinnedCount,
    assetCount,
  };
}

export async function loadConversationById(id: string): Promise<{
  ir: ConversationIR | null;
  assets: CapturedAsset[];
}> {
  const db = await openDb();
  const tx = db.transaction([STORE_CONVERSATIONS, STORE_ASSETS], "readwrite");
  const convStore = tx.objectStore(STORE_CONVERSATIONS);
  const assetStore = tx.objectStore(STORE_ASSETS);

  const raw = await idbReq(convStore.get(id));
  const record = normalizeRecord(raw);
  if (!record) {
    await txDone(tx);
    db.close();
    return { ir: null, assets: [] };
  }

  record.lastOpenedAt = Date.now();
  convStore.put(record);

  const index = assetStore.index("byConversation");
  const assets = (await idbReq<CapturedAsset[]>(index.getAll(id))) ?? [];

  await txDone(tx);
  db.close();
  return { ir: record.ir, assets };
}

export async function loadLatestConversationState(): Promise<{
  ir: ConversationIR | null;
  assets: CapturedAsset[];
}> {
  const summaries = await listHistorySummaries();
  const newest = summaries[0];
  if (!newest) return { ir: null, assets: [] };
  return loadConversationById(newest.id);
}

export async function togglePinConversation(id: string, pinned: boolean): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE_CONVERSATIONS, "readwrite");
  const convStore = tx.objectStore(STORE_CONVERSATIONS);
  const raw = await idbReq(convStore.get(id));
  const rec = normalizeRecord(raw);
  if (rec) {
    rec.pinned = pinned;
    convStore.put(rec);
  }
  await txDone(tx);
  db.close();
}

export async function stripAssetsForConversation(id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction([STORE_CONVERSATIONS, STORE_ASSETS], "readwrite");
  const convStore = tx.objectStore(STORE_CONVERSATIONS);
  const assetStore = tx.objectStore(STORE_ASSETS);

  await deleteAssetsForConversationInTx(assetStore, id);
  const raw = await idbReq(convStore.get(id));
  const rec = normalizeRecord(raw);
  if (rec) {
    rec.assetBytes = 0;
    rec.assetCount = 0;
    convStore.put(rec);
  }
  await txDone(tx);
  db.close();
}

export async function deleteConversationById(id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction([STORE_CONVERSATIONS, STORE_ASSETS], "readwrite");
  await deleteAssetsForConversationInTx(tx.objectStore(STORE_ASSETS), id);
  tx.objectStore(STORE_CONVERSATIONS).delete(id);
  await txDone(tx);
  db.close();
}

export async function clearUnpinnedConversations(): Promise<number> {
  const db = await openDb();
  const tx = db.transaction([STORE_CONVERSATIONS, STORE_ASSETS], "readwrite");
  const convStore = tx.objectStore(STORE_CONVERSATIONS);
  const assetStore = tx.objectStore(STORE_ASSETS);

  const allRaw = await idbReq<unknown[]>(convStore.getAll());
  let removed = 0;
  for (const raw of allRaw) {
    const rec = normalizeRecord(raw);
    if (rec && !rec.pinned) {
      await deleteAssetsForConversationInTx(assetStore, rec.id);
      convStore.delete(rec.id);
      removed += 1;
    }
  }
  await txDone(tx);
  db.close();
  return removed;
}

export async function stripAllCachedAssets(): Promise<void> {
  const db = await openDb();
  const tx = db.transaction([STORE_CONVERSATIONS, STORE_ASSETS], "readwrite");
  const convStore = tx.objectStore(STORE_CONVERSATIONS);
  tx.objectStore(STORE_ASSETS).clear();

  const allRaw = await idbReq<unknown[]>(convStore.getAll());
  for (const raw of allRaw) {
    const rec = normalizeRecord(raw);
    if (rec) {
      rec.assetBytes = 0;
      rec.assetCount = 0;
      convStore.put(rec);
    }
  }
  await txDone(tx);
  db.close();
}

export async function clearAllStorage(): Promise<void> {
  const db = await openDb();
  const tx = db.transaction([STORE_CONVERSATIONS, STORE_ASSETS], "readwrite");
  tx.objectStore(STORE_CONVERSATIONS).clear();
  tx.objectStore(STORE_ASSETS).clear();
  await txDone(tx);
  db.close();
}

export async function saveSettings(settings: BridgeSettings): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE_SETTINGS, "readwrite");
  tx.objectStore(STORE_SETTINGS).put({ key: "user_prefs", value: settings });
  await txDone(tx);
  db.close();
}

export async function loadSettings(): Promise<BridgeSettings> {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE_SETTINGS, "readonly");
    const store = tx.objectStore(STORE_SETTINGS);
    const result = await idbReq<{ key: string; value: BridgeSettings } | undefined>(
      store.get("user_prefs")
    );
    await txDone(tx);
    db.close();
    return { ...DEFAULT_SETTINGS, ...(result?.value ?? {}) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
