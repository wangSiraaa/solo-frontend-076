// 台网运行态仓储（单机内存，启动时依固定种子合成）：
//  - 台站标定检修开关 + 速报签发配额（演练可通过本机管理接口切换）
//  - 台网目录版本：每个版本是一份冻结快照（含各站选定震相拾取），只增不改
//  - 震情复核单：append-only 台账 + 哈希链，出具即密封，任何更新/删除均无路由
//    可及；同一台站随目录升级可出具新版复核单，旧单永久冻结。

import { createHash } from 'node:crypto';
import { synthesizeNetwork, STATIONS, FIXED_SEED } from './seed.js';
import { analyzeStation, DEFAULT_FILTER_PARAMS, REFINED_FILTER_PARAMS } from '../public/analysis/dsp.js';

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function canonical(value) {
  // 稳定序列化（对象键排序），用于记录哈希
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

function compactDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

export const ERROR_CODES = Object.freeze({
  STATION_NOT_FOUND: 'STATION_NOT_FOUND',
  CATALOG_NOT_FOUND: 'CATALOG_NOT_FOUND',
  CATALOG_SUPERSEDED: 'CATALOG_SUPERSEDED',
  PICK_NOT_FOUND: 'PICK_NOT_FOUND',
  CALIBRATION_LOCKED: 'CALIBRATION_LOCKED',
  QUOTA_EXHAUSTED: 'QUOTA_EXHAUSTED',
  BAD_REQUEST: 'BAD_REQUEST',
  METHOD_NOT_ALLOWED: 'METHOD_NOT_ALLOWED',
  NOT_FOUND: 'NOT_FOUND',
});

export class NetworkStore {
  constructor() {
    this.bootedAt = new Date().toISOString();
    this.seed = FIXED_SEED;
    this.network = synthesizeNetwork(FIXED_SEED);
    /** @type {Map<string, any>} 台站运行态 */
    this.stationState = new Map();
    /** @type {Array<object>} 冻结目录版本（按 seq 升序） */
    this.catalogVersions = [];
    this.currentVersionId = null;
    /** @type {Array<object>} 已密封复核单（append-only） */
    this.reviews = [];
    this.reviewSeq = 0;
    this.chainHead = null;
    this.resetDrillState();
  }

  // ---------- 台站运行态 ----------

  _defaultStationState() {
    // 开机默认：全部正常观测；东翼额度充足，其余各 3 次。
    return new Map(STATIONS.map((s) => [s.id, {
      id: s.id,
      code: s.code,
      name: s.name,
      region: s.region,
      maintenance: false, // 标定检修开关
      quotaTotal: s.id === 'DY-04' ? 5 : 3,
      quotaRemaining: s.id === 'DY-04' ? 5 : 3,
    }]));
  }

  listStations() {
    return STATIONS.map((s) => {
      const st = this.stationState.get(s.id);
      const synth = this.network.byId.get(s.id);
      return {
        id: s.id,
        code: s.code,
        name: s.name,
        region: s.region,
        lat: s.lat,
        lon: s.lon,
        fs: s.fs,
        channels: synth.meta.channels,
        samples: s.samples,
        arrivalSec: s.arrivalSec,
        note: s.note,
        maintenance: st.maintenance,
        quotaTotal: st.quotaTotal,
        quotaRemaining: st.quotaRemaining,
        status: st.maintenance ? 'CALIBRATION_MAINTENANCE' : 'OBSERVING',
      };
    });
  }

  getStation(id) {
    return this.listStations().find((s) => s.id === id) ?? null;
  }

  setStationFlags(id, patch = {}) {
    const st = this.stationState.get(id);
    if (!st) return null;
    if (typeof patch.maintenance === 'boolean') st.maintenance = patch.maintenance;
    if (Number.isFinite(patch.quotaRemaining)) {
      st.quotaRemaining = Math.max(0, Math.min(999, Math.floor(patch.quotaRemaining)));
    }
    if (Number.isFinite(patch.quotaTotal)) {
      st.quotaTotal = Math.max(0, Math.min(999, Math.floor(patch.quotaTotal)));
    }
    if (st.quotaRemaining > st.quotaTotal) st.quotaTotal = st.quotaRemaining;
    return { ...st };
  }

  // ---------- 目录版本（冻结快照） ----------

  _buildCatalogVersion(seq, versionId, label, params, revisionNote) {
    const stationPicks = [];
    for (const station of STATIONS) {
      const synth = this.network.byId.get(station.id);
      const result = analyzeStation(synth.data, synth.meta, params);
      const sp = result.stationPick;
      const pickId = `PK-${String(seq).padStart(2, '0')}-${station.id}-P`;
      stationPicks.push({
        stationId: station.id,
        stationName: station.name,
        pick: {
          id: pickId,
          phase: 'P',
          channel: sp?.code ?? `CH${station.refChannel + 1}`,
          sample: sp?.sample ?? -1,
          timeSec: sp?.timeSec ?? null,
          confidence: sp?.confidence ?? 0,
          ratioPeak: sp?.ratioPeak ?? 0,
          quality: (sp?.confidence ?? 0) >= 0.8 ? 'A' : (sp?.confidence ?? 0) >= 0.6 ? 'B' : 'C',
          method: 'butterworth-bandpass+STA/LTA+Maeda-AIC',
        },
        channelPicks: result.picks.map((p) => ({
          code: p.code, channel: p.channel, sample: p.sample,
          timeSec: p.timeSec, confidence: p.confidence, detected: p.detected,
        })),
      });
    }
    return Object.freeze({
      version: versionId,
      seq,
      label,
      revisionNote,
      createdAt: new Date().toISOString(),
      seed: FIXED_SEED,
      filterParams: { ...params },
      stations: Object.freeze(stationPicks.map((sp) => Object.freeze(sp))),
    });
  }

  _installCatalog(version) {
    this.catalogVersions.push(version);
    this.currentVersionId = version.version;
    return version;
  }

  /** 开机：目录 v1（默认滤波参数自动拾取）。 */
  _bootstrapCatalog() {
    const v1 = this._buildCatalogVersion(
      1, 'CAT-NET-20261211-v1', '台网目录 v1（自动初至）',
      DEFAULT_FILTER_PARAMS, '启动时依固定种子合成采样集并自动拾取',
    );
    this._installCatalog(v1);
  }

  /** 演练/业务触发：目录升级到下一版本（精修参数二次拾取 + 修订说明）。 */
  upgradeCatalog(revisionNote = '值班分析师复核：收紧带通与 AIC 窗口，修订 P 波到时') {
    const nextSeq = this.catalogVersions.length + 1;
    const v = this._buildCatalogVersion(
      nextSeq, `CAT-NET-20261211-v${nextSeq}`, `台网目录 v${nextSeq}（复核修订）`,
      REFINED_FILTER_PARAMS, revisionNote,
    );
    this._installCatalog(v);
    return this.publicCatalogSummary(v);
  }

  getCatalog(versionId = null) {
    if (versionId == null) return this.catalogVersions.find((v) => v.version === this.currentVersionId) ?? null;
    return this.catalogVersions.find((v) => v.version === versionId) ?? null;
  }

  listCatalogVersions() {
    return this.catalogVersions.map((v) => ({
      version: v.version, seq: v.seq, label: v.label, revisionNote: v.revisionNote,
      createdAt: v.createdAt, isCurrent: v.version === this.currentVersionId,
      stationCount: v.stations.length,
    }));
  }

  publicCatalogSummary(v) {
    return {
      version: v.version,
      seq: v.seq,
      label: v.label,
      revisionNote: v.revisionNote,
      createdAt: v.createdAt,
      isCurrent: v.version === this.currentVersionId,
      seed: v.seed,
      filterParams: v.filterParams,
      stations: v.stations,
    };
  }

  // ---------- 复核单台账（append-only + 哈希链） ----------

  listReviews() {
    return this.reviews.map((r) => ({ ...r }));
  }

  getReview(id) {
    const r = this.reviews.find((x) => x.id === id);
    return r ? { ...r } : null;
  }

  /**
   * 签发复核单。所有业务拦截在写台账之前完成；
   * 成功后记录即刻密封并进入哈希链，配额仅在成功时扣减。
   */
  createReview(input = {}) {
    const stationId = String(input.stationId ?? '');
    const catalogVersion = String(input.catalogVersion ?? '');
    const pickId = input.pickId ? String(input.pickId) : null;
    const reviewer = String(input.reviewer ?? '').trim().slice(0, 40) || '值班复核员';
    const note = String(input.note ?? '').trim().slice(0, 200);

    if (!stationId || !catalogVersion) {
      return { status: 400, code: ERROR_CODES.BAD_REQUEST, message: 'stationId 与 catalogVersion 必填' };
    }
    const station = this.getStation(stationId);
    if (!station) {
      return { status: 404, code: ERROR_CODES.STATION_NOT_FOUND, message: `台站不存在：${stationId}` };
    }
    const catalog = this.getCatalog(catalogVersion);
    if (!catalog) {
      return { status: 404, code: ERROR_CODES.CATALOG_NOT_FOUND, message: `目录版本不存在：${catalogVersion}` };
    }
    // 旧视图迟读写：目录已升级后，持旧版本的签发一律拒绝（旧目录快照仍可读）。
    if (catalogVersion !== this.currentVersionId) {
      return {
        status: 409,
        code: ERROR_CODES.CATALOG_SUPERSEDED,
        message: `目录 ${catalogVersion} 已被 ${this.currentVersionId} 取代，请刷新视图后按新版目录签发`,
        currentVersion: this.currentVersionId,
      };
    }
    // 标定检修锁：开启即拒（优先级高于配额）。
    if (station.maintenance) {
      return {
        status: 422,
        code: ERROR_CODES.CALIBRATION_LOCKED,
        message: `台站 ${station.name}（${station.code}）标定检修开关开启，速报签发已锁定`,
        station: { id: station.id, name: station.name, maintenance: true },
      };
    }
    // 配额耗尽：立拒。
    if (station.quotaRemaining <= 0) {
      return {
        status: 422,
        code: ERROR_CODES.QUOTA_EXHAUSTED,
        message: `台站 ${station.name}（${station.code}）速报签发配额已耗尽（${station.quotaTotal}/${station.quotaTotal} 已用）`,
        station: { id: station.id, name: station.name, quotaRemaining: 0, quotaTotal: station.quotaTotal },
      };
    }
    // 选定震相拾取
    const stationCatalog = catalog.stations.find((s) => s.stationId === stationId);
    let pick = stationCatalog?.pick ?? null;
    if (pickId) {
      // 支持传入台站级 pick id；通道级拾取不直接作为签发对象
      const found = stationCatalog?.pick?.id === pickId ? stationCatalog.pick : null;
      if (!found) {
        return { status: 404, code: ERROR_CODES.PICK_NOT_FOUND, message: `该目录版本下未找到拾取 ${pickId}` };
      }
      pick = found;
    }
    if (!pick || pick.sample < 0 || pick.timeSec == null) {
      return { status: 422, code: ERROR_CODES.PICK_NOT_FOUND, message: '该台站当前目录版本无有效初至拾取，无法签发' };
    }

    this.reviewSeq += 1;
    const seq = this.reviewSeq;
    const id = `RV-${compactDate()}-${String(seq).padStart(4, '0')}`;
    const prevHash = this.chainHead;
    const record = {
      id,
      seq,
      stationId: station.id,
      stationCode: station.code,
      stationName: station.name,
      catalogVersion: catalog.version,
      catalogSeq: catalog.seq,
      pickId: pick.id,
      phase: pick.phase,
      channel: pick.channel,
      arrivalSample: pick.sample,
      arrivalTimeSec: pick.timeSec,
      confidence: pick.confidence,
      quality: pick.quality,
      reviewer,
      note,
      createdAt: new Date().toISOString(),
      sealed: true,
      prevHash,
    };
    record.recordHash = sha256Hex(canonical(record));
    this.reviews.push(record);
    this.chainHead = record.recordHash;

    // 仅成功签发扣配额
    const st = this.stationState.get(stationId);
    st.quotaRemaining = Math.max(0, st.quotaRemaining - 1);

    return { status: 201, review: { ...record }, quotaRemaining: st.quotaRemaining };
  }

  /** 校验哈希链与密封状态（台账自检）。 */
  verifyLedger() {
    let prev = null;
    for (const r of this.reviews) {
      if (r.prevHash !== prev) {
        return { ok: false, count: this.reviews.length, brokenAt: r.id, reason: 'prevHash 断链' };
      }
      const { recordHash, ...body } = r;
      if (sha256Hex(canonical(body)) !== recordHash) {
        return { ok: false, count: this.reviews.length, brokenAt: r.id, reason: 'recordHash 不一致（记录被改动）' };
      }
      if (r.sealed !== true) {
        return { ok: false, count: this.reviews.length, brokenAt: r.id, reason: '记录未密封' };
      }
      prev = recordHash;
    }
    return { ok: true, count: this.reviews.length, headHash: this.chainHead };
  }

  // ---------- 演练重置 ----------

  resetDrillState() {
    this.stationState = this._defaultStationState();
    this.catalogVersions = [];
    this.currentVersionId = null;
    this.reviews = [];
    this.reviewSeq = 0;
    this.chainHead = null;
    this._bootstrapCatalog();
    return this.drillState();
  }

  /** 检验脚本/演练控制台使用的标准场景：西坡标定锁 + 北岭配额耗尽 + 东翼正常有额度。 */
  applyScenarioLockAndQuota() {
    this.setStationFlags('XP-02', { maintenance: true });
    this.setStationFlags('BL-01', { quotaRemaining: 0, quotaTotal: 3 });
    this.setStationFlags('DY-04', { maintenance: false, quotaRemaining: 5, quotaTotal: 5 });
    return this.drillState();
  }

  drillState() {
    return {
      seed: this.seed,
      bootedAt: this.bootedAt,
      currentCatalog: this.currentVersionId,
      catalogVersions: this.listCatalogVersions(),
      stations: this.listStations(),
      reviewCount: this.reviews.length,
      ledger: this.verifyLedger(),
    };
  }
}
