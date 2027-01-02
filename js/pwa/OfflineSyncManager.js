export class OfflineSyncManager extends EventTarget {
  // resolveOwner：現在是誰登入的（profile id）；回 null＝還不能確定，這次就什麼都不送（#826）。
  constructor({ queueRepository, handlers = {}, registration = null, resolveOwner = async () => null } = {}) {
    super();
    this.resolveOwner = resolveOwner;
    this.queueRepository = queueRepository;
    this.handlers = handlers;
    this.registration = registration;
    this.syncPromise = null;
  }

  async queue(operation) {
    const queued = await this.queueRepository.enqueue(operation);
    await this.requestBackgroundSync();
    await this.emitStatus("queued", queued.owner, queued.id);
    return queued;
  }

  syncPending() {
    if (this.syncPromise) return this.syncPromise;
    this.syncPromise = this.runSync().finally(() => { this.syncPromise = null; });
    return this.syncPromise;
  }

  async runSync() {
    const owner = await this.resolveOwner();
    if (!owner) return;
    await this.queueRepository.purgeForeign(owner, { stillOwner: async () => await this.resolveOwner() === owner });
    const operations = await this.queueRepository.getPending(owner);
    if (!operations.length) { await this.emitStatus("idle", owner); return; }
    await this.emitStatus("syncing", owner);

    for (const operation of operations) {
      // 補送途中登出或換人：剩下的留著等本人，不能用下一個人的身分送
      if (await this.resolveOwner() !== owner) return;
      const handler = this.handlers[operation.type];
      if (!handler) {
        await this.queueRepository.markFailed(operation, new Error(`Unsupported operation: ${operation.type}`), { permanent: true });
        continue;
      }
      try {
        await handler(operation.payload, { idempotencyKey: operation.idempotencyKey, owner });
        await this.queueRepository.markCompleted(operation.id);
      } catch (error) {
        // 送到一半登出造成的錯誤（例如 401）不是這筆紀錄的問題，不能標成失敗
        if (await this.resolveOwner() !== owner) return;
        await this.queueRepository.markFailed(operation, error, { permanent: this.isPermanentFailure(error) });
      }
    }
    await this.emitStatus("complete", owner);
  }

  async requestBackgroundSync() {
    try {
      if (this.registration?.sync) await this.registration.sync.register("newlife-reading-sync");
    } catch (error) {
      console.info("[PWA] Background Sync unavailable; online-event fallback will be used.");
    }
  }

  isPermanentFailure(error) {
    const status = Number(error?.status || 0);
    return status >= 400 && status < 500 && ![408, 409, 429].includes(status);
  }

  async emitStatus(status, owner, operationId = null) {
    const pending = await this.queueRepository.countPending(owner);
    this.dispatchEvent(new CustomEvent("status", { detail: { status, pending, operationId } }));
  }
}