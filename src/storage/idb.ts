import type { CapturedAsset, ConversationIR, TargetPlatform } from "../core/ir";

const DB_NAME = "context_bridge_db";
const DB_VERSION = 1;
const STORE_CONVERSATIONS = "conversations";
const STORE_ASSETS = "assets";
const STORE_SETTINGS = "settings";

export interface BridgeSettings {
  includePii: boolean;
  keepLatestArtifactsOnly: boolean;
  compressAssistantFiller: boolean;
  includeCustomInstructions: boolean;
  includeDocumentExtracts: boolean;
  requireHandshake: boolean;
  preferredTarget: TargetPlatform;
}

export const DEFAULT_SETTINGS: BridgeSettings = {
  includePii: true,
  keepLatestArtifactsOnly: true,
  compressAssistantFiller: true,
  includeCustomInstructions: true,
  includeDocumentExtracts: true,
  requireHandshake: true,
  preferredTarget: "active-tab",
};

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_CONVERSATIONS)) {
        db.createObjectStore(STORE_CONVERSATIONS, { keyPath: "id" });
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

export async function saveConversationState(
  ir: ConversationIR,
  assets: CapturedAsset[]
): Promise<void> {
  const db = await openDb();
  const tx = db.transaction([STORE_CONVERSATIONS, STORE_ASSETS], "readwrite");

  // Keep only the latest working snapshot to avoid unbounded storage growth
  const convStore = tx.objectStore(STORE_CONVERSATIONS);
  convStore.clear();
  convStore.put(ir);

  const assetStore = tx.objectStore(STORE_ASSETS);
  assetStore.clear();
  for (const asset of assets) {
    assetStore.put(asset);
  }

  await txDone(tx);
  db.close();
}

export async function loadLatestConversationState(): Promise<{
  ir: ConversationIR | null;
  assets: CapturedAsset[];
}> {
  const db = await openDb();
  const tx = db.transaction([STORE_CONVERSATIONS, STORE_ASSETS], "readonly");
  const convStore = tx.objectStore(STORE_CONVERSATIONS);
  const assetStore = tx.objectStore(STORE_ASSETS);

  const ir = await new Promise<ConversationIR | null>((resolve, reject) => {
    const req = convStore.getAll();
    req.onsuccess = () => {
      const list = req.result as ConversationIR[];
      resolve(list[0] ?? null);
    };
    req.onerror = () => reject(req.error);
  });

  const assets = await new Promise<CapturedAsset[]>((resolve, reject) => {
    const req = assetStore.getAll();
    req.onsuccess = () => resolve((req.result as CapturedAsset[]) ?? []);
    req.onerror = () => reject(req.error);
  });

  await txDone(tx);
  db.close();
  return { ir, assets };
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
    const result = await new Promise<{ key: string; value: BridgeSettings } | undefined>(
      (resolve, reject) => {
        const req = store.get("user_prefs");
        req.onsuccess = () => resolve(req.result as { key: string; value: BridgeSettings } | undefined);
        req.onerror = () => reject(req.error);
      }
    );
    await txDone(tx);
    db.close();
    return { ...DEFAULT_SETTINGS, ...(result?.value ?? {}) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}
