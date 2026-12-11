// 波形分析控制器：连接入口路由、二进制拉取、后台 Worker、纪元守卫与绘图器。
// 它不直接操作 Canvas（由 plot.js 负责），通过事件把“经归属裁决后的快照”
// 交给视图渲染，保证面板定格内容只可能属于当前台站。

import { SessionGuard } from './session-guard.js';
import { decodeWaveformBinary } from './wave-codec.js';
import { DEFAULT_FILTER_PARAMS } from './dsp.js';

export class WaveformController {
  /**
   * @param {object} [opts]
   * @param {string|URL} [opts.workerUrl]
   * @param {typeof Worker} [opts.WorkerCtor] 注入便于测试
   * @param {typeof fetch} [opts.fetchImpl]
   * @param {number} [opts.cacheLimit] 留存快照的台站数（LRU）
   */
  constructor(opts = {}) {
    this.guard = new SessionGuard();
    this._workerUrl = opts.workerUrl ?? new URL('./filter-worker.js', import.meta.url);
    this._WorkerCtor = opts.WorkerCtor ?? globalThis.Worker;
    // fetch 是 Window 方法，脱离 globalThis 直接调用会抛 Illegal invocation，需绑定接收者
    const rawFetch = opts.fetchImpl ?? globalThis.fetch;
    this._fetchImpl = typeof rawFetch === 'function' ? rawFetch.bind(globalThis) : rawFetch;
    this._cacheLimit = opts.cacheLimit ?? 6;
    this.cache = new Map(); // stationId -> Snapshot（结构化拷贝后的只读快照）
    this._pending = new Map(); // jobId -> { resolve, reject }
    this._jobSeq = 0;
    this._activeOpens = 0;
    this._worker = null;
    this._destroyed = false;
    this._listeners = new Set();
    this.stats = {
      switches: 0,
      fetches: 0,
      cacheHits: 0,
      jobs: 0,
      workerComputeMs: [],
      fetchMs: [],
    };
    this.lastCommit = null; // 最近一次通过裁决并提交的快照
  }

  onEvent(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  _emit(event) {
    for (const fn of this._listeners) {
      try { fn(event); } catch (err) {
        console.error('[waveform-controller] listener error:', err?.stack ?? err);
      }
    }
  }

  _ensureWorker() {
    if (this._worker) return this._worker;
    if (!this._WorkerCtor) throw new Error('当前环境不支持 Web Worker');
    const worker = new this._WorkerCtor(this._workerUrl, { type: 'module' });
    worker.onmessage = (ev) => this._onWorkerMessage(ev.data);
    worker.onerror = (err) => {
      const message = err?.message ?? String(err);
      for (const [, p] of this._pending) p.reject(new Error(`worker error: ${message}`));
      this._pending.clear();
      this._emit({ kind: 'worker-error', message });
    };
    this._worker = worker;
    return worker;
  }

  _postAnalyze(payload) {
    return new Promise((resolve, reject) => {
      const jobId = ++this._jobSeq;
      this._pending.set(jobId, { resolve, reject });
      try {
        this._ensureWorker().postMessage({ ...payload, jobId });
      } catch (err) {
        this._pending.delete(jobId);
        reject(err);
      }
    });
  }

  _onWorkerMessage(msg) {
    if (!msg || msg.type !== 'result') return;
    const pending = this._pending.get(msg.jobId);
    if (!pending) return; // 已被 dispose 或重复回包
    this._pending.delete(msg.jobId);
    pending.resolve(msg);
  }

  /**
   * 切换并加载台站。
   * @param {string} stationId
   * @param {{delayMs?:number}} [opts] 检验用：人为延后请求（模拟旧站迟读）
   * @returns {Promise<object|null>} 提交的快照；若结果因旧纪元被丢弃则为 null
   */
  async open(stationId, opts = {}) {
    if (this._destroyed) throw new Error('控制器已销毁');
    const epoch = this.guard.open(stationId);
    this.stats.switches += 1;
    this._activeOpens += 1;
    const startedAt = performance.now();
    this._emit({ kind: 'switch', stationId, epoch, at: startedAt });

    try {
      // 1) 缓存命中：立即以当前纪元提交（LRU 刷新顺序）
      const cached = this.cache.get(stationId);
      if (cached) {
        this.cache.delete(stationId);
        this.cache.set(stationId, cached);
        this.stats.cacheHits += 1;
        this._commit(cached, epoch, { fromCache: true });
        return cached;
      }

      // 2) 拉取二进制（不 abort 旧请求：旧结果靠纪元守卫丢弃，避免连锁取消复杂度）
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      const fetchStart = performance.now();
      this.stats.fetches += 1;
      const res = await this._fetchImpl(
        `/api/stations/${encodeURIComponent(stationId)}/waveform`,
        { cache: 'no-store' },
      );
      if (!res.ok) throw new Error(`波形接口 HTTP ${res.status}`);
      const buffer = await res.arrayBuffer();
      this.stats.fetchMs.push(Number((performance.now() - fetchStart).toFixed(2)));
      const wave = decodeWaveformBinary(buffer);
      this._emit({
        kind: 'parsed', stationId, epoch,
        samples: wave.samples, channels: wave.channels, bytes: buffer.byteLength,
      });

      // 注意：结构化克隆 TypedArray 视图会克隆其底层 ArrayBuffer 并保留 byteOffset，
      // 因此消息中只放 data 视图（不含额外的 buffer 引用），避免同一缓冲被克隆两次。
      // 不传 transfer：主线程的 wave.data 视图仍持有原始缓冲，可供回放/逐点核验。
      const wavePayload = {
        seed: wave.seed, fs: wave.fs, channels: wave.channels, samples: wave.samples,
        stationCode: wave.stationCode, channelCodes: wave.channelCodes, data: wave.data,
      };
      // 3) 结构化拷贝送入 Worker（不传 transfer，主线程保留 raw 只读缓冲）
      const msg = await this._postAnalyze({
        type: 'analyze',
        epoch,
        stationId,
        wave: wavePayload,
        params: DEFAULT_FILTER_PARAMS,
      });
      if (!msg.ok) throw new Error(msg.error || 'Worker 分析失败');
      this.stats.jobs += 1;
      if (Number.isFinite(msg.elapsedMs)) this.stats.workerComputeMs.push(msg.elapsedMs);

      // 4) 归属裁决：只有当前纪元+当前台站的结果才能上面板
      if (!this.guard.accept({ epoch: msg.epoch, stationId: msg.stationId })) {
        this._emit({
          kind: 'stale-dropped',
          stationId: msg.stationId, epoch: msg.epoch,
          guard: this.guard.snapshot(),
        });
        return null;
      }

      const snapshot = {
        id: stationId,
        computeEpoch: epoch,
        wave, // 含 raw 平面只读视图 wave.data 与底层 buffer
        filtered: msg.filtered, // 结构化克隆回传的独立只读缓冲
        picks: msg.picks,
        stationPick: msg.stationPick,
        workerElapsedMs: msg.elapsedMs,
        totalMs: Number((performance.now() - startedAt).toFixed(2)),
      };
      this._putCache(stationId, snapshot);
      this._commit(snapshot, epoch, { fromCache: false });
      return snapshot;
    } catch (err) {
      // 仅当仍属于当前会话时才上错误态，避免旧站错误覆盖新站
      if (this.guard.currentStationId === stationId && this.guard.epoch === epoch) {
        this._emit({ kind: 'error', stationId, epoch, message: String(err?.message ?? err) });
      }
      throw err;
    } finally {
      this._activeOpens -= 1;
    }
  }

  _commit(snapshot, epoch, meta) {
    this.lastCommit = { snapshot, epoch, ...meta, at: performance.now() };
    this._emit({ kind: 'commit', snapshot, epoch, ...meta });
  }

  _putCache(id, snapshot) {
    this.cache.set(id, snapshot);
    while (this.cache.size > this._cacheLimit) {
      const oldestKey = this.cache.keys().next().value;
      this.cache.delete(oldestKey); // LRU 淘汰，被淘汰快照失去最后引用后可 GC
    }
  }

  clearCache() {
    this.cache.clear();
    this._emit({ kind: 'cache-cleared', size: 0 });
  }

  /** 等待在途请求/作业全部结算（检验用）。 */
  async whenIdle(timeoutMs = 5000) {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      if (this._activeOpens === 0 && this._pending.size === 0) return true;
      await new Promise((r) => setTimeout(r, 16));
    }
    return false;
  }

  state() {
    return {
      guard: this.guard.snapshot(),
      cacheSize: this.cache.size,
      pending: this._pending.size,
      activeOpens: this._activeOpens,
      stats: {
        ...this.stats,
        workerComputeMs: [...this.stats.workerComputeMs],
        fetchMs: [...this.stats.fetchMs],
      },
      lastCommit: this.lastCommit ? {
        stationId: this.lastCommit.snapshot.id,
        epoch: this.lastCommit.epoch,
        fromCache: this.lastCommit.fromCache,
        at: this.lastCommit.at,
      } : null,
    };
  }

  /** 彻底清理：终止 Worker、释放全部快照与监听（切回名录/页面卸载时调用）。 */
  dispose() {
    this._destroyed = true;
    for (const [, p] of this._pending) p.reject(new Error('controller disposed'));
    this._pending.clear();
    if (this._worker) {
      try { this._worker.terminate(); } catch { /* ignore */ }
      this._worker = null;
    }
    this.cache.clear();
    this._listeners.clear();
  }
}
