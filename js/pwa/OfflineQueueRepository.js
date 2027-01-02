import { isUuid } from "../data/db-query-helpers.mjs";

// 別人留在這台裝置的離線紀錄（#826）：等本人回來登入再送，超過這個時間就刪掉。
export const FOREIGN_OPERATION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

// 這筆離線紀錄是誰做的（profile id）；認不出來回 null，一律不送。
// 更新前存下的紀錄沒有 owner 欄，用 idempotencyKey 第二段認人——只認 id，
// 當時退而求其次記的姓名或 "current" 不能當成某個人。
export function operationOwner(record) {
  if (!record) return null;
  if (record.owner !== undefined) return record.owner || null;
  const identity = String(record.idempotencyKey || "").split(":")[1];
  return isUuid(identity) ? identity : null;
}

export class OfflineQueueRepository {
  constructor(db, storeName = "offline_operations") {
    this.db = db;
    this.storeName = storeName;
  }

  async enqueue({ type, payload, idempotencyKey, owner = null }) {
    const records = await this.db.getAll(this.storeName);
    const existing = records.find(record => record.idempotencyKey === idempotencyKey);
    if (existing) {
      const updated = {
        ...existing, type, payload, owner, attempts: 0, status: "pending",
        nextAttemptAt: Date.now(), updatedAt: new Date().toISOString()
      };
      await this.db.put(this.storeName, updated);
      return updated;
    }

    const operation = {
      id: crypto.randomUUID(), type, payload, idempotencyKey, owner,
      attempts: 0, status: "pending", createdAt: new Date().toISOString(), nextAttemptAt: Date.now()
    };
    await this.db.put(this.storeName, operation);
    return operation;
  }

  // 只回這個人自己的。沒給 owner 就什麼都不回，不會把別人的混進來。
  async _pendingOf(owner) {
    if (!owner) return [];
    const records = await this.db.getAll(this.storeName);
    return records.filter(item => item.status === "pending" && operationOwner(item) === owner);
  }

  async getPending(owner, limit = 25) {
    const now = Date.now();
    return (await this._pendingOf(owner)).filter(item => item.nextAttemptAt <= now)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(0, limit);
  }

  async markCompleted(id) { await this.db.delete(this.storeName, id); }

  async markFailed(operation, error, { permanent = false } = {}) {
    const attempts = operation.attempts + 1;
    await this.db.put(this.storeName, {
      ...operation,
      attempts,
      status: permanent || attempts >= 5 ? "failed" : "pending",
      lastError: String(error?.message || error),
      nextAttemptAt: Date.now() + Math.min(60000, 1000 * (2 ** attempts)),
      updatedAt: new Date().toISOString()
    });
  }

  async countPending(owner) {
    return (await this._pendingOf(owner)).length;
  }

  // 刪掉「不是這個人的」而且放超過 30 天的紀錄（認不出是誰的也算）。自己的不受影響。
  // stillOwner：讀完、刪除前再確認一次還是這個人，免得讀取期間換人，刪到新登入者自己的。
  async purgeForeign(owner, { stillOwner = async () => true, now = Date.now(), maxAgeMs = FOREIGN_OPERATION_MAX_AGE_MS } = {}) {
    if (!owner) return 0;
    const records = await this.db.getAll(this.storeName);
    const expired = records.filter(item => operationOwner(item) !== owner
      && now - Date.parse(item.updatedAt || item.createdAt) > maxAgeMs);
    if (!expired.length || !await stillOwner()) return 0;
    for (const item of expired) await this.db.delete(this.storeName, item.id);
    return expired.length;
  }
}
