// 会话纪元守卫：解决“连续快切台站时，上一站晚到结果覆盖当前面板”。
//
// 每次切换台站都 open() 得到一个单调递增 epoch，并登记当前 stationId。
// 任何异步结果（fetch 晚到 / Worker 晚算完 / 旧任务回包）在提交面板前
// 必须通过 accept()：epoch 与 stationId 双双匹配才允许定格渲染。
// 不匹配的旧结果一律丢弃并计数，绝不触碰当前面板。
//
// 该模块不依赖 DOM / Worker，可在 Node 检验脚本中直接做乱序注入测试。

export class SessionGuard {
  constructor() {
    this.epoch = 0;
    this.currentStationId = null;
    this.committed = 0;
    this.droppedStale = 0;
    /** @type {Array<{epoch:number, stationId:string, reason:string, at:number}>} */
    this.rejections = [];
  }

  /** 打开（切换到）某台站，返回本次会话纪元。 */
  open(stationId) {
    if (!stationId) throw new Error('SessionGuard.open: stationId 必填');
    this.epoch += 1;
    this.currentStationId = stationId;
    return this.epoch;
  }

  /**
   * 判断一条回包是否仍属于当前会话。
   * @param {{epoch?:number, stationId?:string}} msg
   */
  accept(msg) {
    if (!msg) return this._reject(null, 'empty');
    if (msg.epoch !== this.epoch) {
      return this._reject(msg, `epoch-stale(${msg.epoch}!=${this.epoch})`);
    }
    if (msg.stationId !== this.currentStationId) {
      return this._reject(msg, `station-mismatch(${msg.stationId}!=${this.currentStationId})`);
    }
    this.committed += 1;
    return true;
  }

  _reject(msg, reason) {
    this.droppedStale += 1;
    this.rejections.push({
      epoch: msg?.epoch ?? null,
      stationId: msg?.stationId ?? null,
      reason,
      at: Date.now(),
    });
    if (this.rejections.length > 50) this.rejections.shift();
    return false;
  }

  snapshot() {
    return {
      epoch: this.epoch,
      currentStationId: this.currentStationId,
      committed: this.committed,
      droppedStale: this.droppedStale,
    };
  }
}

/** 纯函数版本：供不需要状态对象的调用方使用。 */
export function isCurrentResult(msg, epoch, stationId) {
  return !!msg && msg.epoch === epoch && msg.stationId === stationId;
}
