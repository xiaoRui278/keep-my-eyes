import type { BlinkEvent, BlinkSource } from "@keepmyeyes/blink-core";
import type { TrainingRecord } from "@keepmyeyes/training-core";

/**
 * 本地统计存储（IndexedDB，PRD 9：只存统计结果，不存帧）。
 * 入库的 BlinkEvent.timestamp 统一用 Date.now 墙钟——detector 内部的
 * performance.now 时间只在会话内有意义，落库前转换。
 */

const DB_NAME = "keepmyeyes";
const DB_VERSION = 3;
const STORE_BLINKS = "blinks";
const STORE_TRAININGS = "trainings";
const STORE_DND = "dnd";
const STORE_REST = "rest_sessions";

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_BLINKS)) {
        db.createObjectStore(STORE_BLINKS, { keyPath: "id", autoIncrement: true });
      }
      if (!db.objectStoreNames.contains(STORE_TRAININGS)) {
        db.createObjectStore(STORE_TRAININGS, { keyPath: "id", autoIncrement: true });
      }
      if (!db.objectStoreNames.contains(STORE_DND)) {
        db.createObjectStore(STORE_DND, { keyPath: "id", autoIncrement: true });
      }
      if (!db.objectStoreNames.contains(STORE_REST)) {
        db.createObjectStore(STORE_REST, { keyPath: "id", autoIncrement: true });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx<T>(store: string, mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(store, mode);
        const req = run(t.objectStore(store));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      })
  );
}

/** 入库眨眼事件（timestamp 转墙钟） */
export function saveBlinkEvent(ev: BlinkEvent): Promise<IDBValidKey> {
  return tx(STORE_BLINKS, "readwrite", (s) => s.add({ ...ev, timestamp: Date.now() }));
}

export function saveTrainingRecord(rec: TrainingRecord): Promise<IDBValidKey> {
  return tx(STORE_TRAININGS, "readwrite", (s) => s.add({ ...rec, timestamp: Date.now() }));
}

export async function getAllBlinkEvents(): Promise<BlinkEvent[]> {
  const rows = await tx<any[]>(STORE_BLINKS, "readonly", (s) => s.getAll());
  return rows as BlinkEvent[];
}

export async function getAllTrainingRecords(): Promise<TrainingRecord[]> {
  const rows = await tx<any[]>(STORE_TRAININGS, "readonly", (s) => s.getAll());
  return rows as TrainingRecord[];
}

/** 免打扰抑制记录（Rust 到点被压制时 emit，前端落库） */
export interface DndRecord {
  timestamp: number;
  reason: string;
  app: string;
}

export function saveDndRecord(rec: DndRecord): Promise<IDBValidKey> {
  return tx(STORE_DND, "readwrite", (s) => s.add(rec));
}

export async function getAllDndRecords(): Promise<DndRecord[]> {
  const rows = await tx<any[]>(STORE_DND, "readonly", (s) => s.getAll());
  return rows as DndRecord[];
}

/** 休息会话记录：每次全屏遮罩结束（完成/跳过）落一条，abit 权威习惯数据 */
export interface RestSession {
  /** 结束时刻（墙钟 Date.now） */
  timestamp: number;
  /** 完成 20s 远眺 / 提前跳过 */
  outcome: "completed" | "skipped";
  /** 本次遮罩停留时长（秒） */
  durationSec: number;
  /** 来源：desktop = Tauri 独立遮罩窗口；web = 主窗口内遮罩 */
  source: "desktop" | "web";
}

export function saveRestSession(rec: RestSession): Promise<IDBValidKey> {
  return tx(STORE_REST, "readwrite", (s) => s.add(rec));
}

export async function getAllRestSessions(): Promise<RestSession[]> {
  const rows = await tx<any[]>(STORE_REST, "readonly", (s) => s.getAll());
  return rows as RestSession[];
}

/** 「清除本地数据」入口（PRD 9） */
export async function clearAllData(): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const t = db.transaction(
      [STORE_BLINKS, STORE_TRAININGS, STORE_DND, STORE_REST],
      "readwrite"
    );
    t.objectStore(STORE_BLINKS).clear();
    t.objectStore(STORE_TRAININGS).clear();
    t.objectStore(STORE_DND).clear();
    t.objectStore(STORE_REST).clear();
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}

export type { BlinkSource };
