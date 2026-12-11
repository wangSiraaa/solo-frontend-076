// 多通道 Canvas 绘图单元（波形视图动态加载）。
// 职责：
//  - 六通道堆叠波形，按像素列 min/max 抽稀，万点序列也能在主线程个位数毫秒内画出；
//  - 每通道拾取时刻标记 + 台站级 P 波全高虚线与时间标签；
//  - 台站号/种子/纪元/拾取时刻直接烙进画布，定格画面的归属可被截图与检验读取；
//  - 基于留存的只读 raw/filtered 缓冲做悬停逐点核验与回放游标，无需重新计算。

const CHANNEL_COLORS = ['#38bdf8', '#34d399', '#fbbf24', '#c084fc', '#f87171', '#22d3ee'];
const ACCENT = '#7dd3fc';

function niceStep(raw) {
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / pow;
  if (n < 1.5) return pow;
  if (n < 3) return 2 * pow;
  if (n < 7) return 5 * pow;
  return 10 * pow;
}

export class WaveformPlotter {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{onInspect?:(info:object|null)=>void}} [opts]
   */
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.onInspect = opts.onInspect ?? (() => {});
    this.snapshot = null;
    this.epoch = 0;
    this.options = { showRaw: false, showRatio: false };
    this.hoverSample = null;
    this.pinnedSample = null;
    this.cursorSample = null;
    this._playing = false;
    this._raf = 0;
    this._playStart = 0;
    this._playDuration = 10000;
    this._lastInspectEmit = 0;
    this._cssW = 0;
    this._cssH = 0;

    this._onMove = (ev) => this._handlePointer(ev, false);
    this._onLeave = () => { this.hoverSample = null; this._draw(); this.onInspect(null); };
    this._onClick = (ev) => { this._handlePointer(ev, true); };
    canvas.addEventListener('mousemove', this._onMove);
    canvas.addEventListener('mouseleave', this._onLeave);
    canvas.addEventListener('click', this._onClick);

    this._ro = new ResizeObserver(() => this._resizeAndDraw());
    this._ro.observe(canvas);
    this._resizeAndDraw();
  }

  setOptions(patch) {
    Object.assign(this.options, patch);
    this._draw();
  }

  /** 渲染（提交后的快照）。 */
  render(snapshot, epoch) {
    this.snapshot = snapshot;
    this.epoch = epoch;
    this.pinnedSample = null;
    this.hoverSample = null;
    this._stopPlayback();
    this._resizeAndDraw();
  }

  focusSample(sample) {
    if (!this.snapshot || sample == null || sample < 0) return;
    this.pinnedSample = sample;
    this.hoverSample = sample;
    this._draw();
    this._emitInspect(sample, true);
  }

  startPlayback(durationMs = 10000) {
    if (!this.snapshot) return;
    this._playDuration = durationMs;
    this._playing = true;
    this._playStart = performance.now();
    const tick = (now) => {
      if (!this._playing) return;
      const p = Math.min(1, (now - this._playStart) / this._playDuration);
      this.cursorSample = Math.floor(p * this.snapshot.wave.samples);
      this._draw();
      if (now - this._lastInspectEmit > 90) {
        this._emitInspect(this.cursorSample, false);
        this._lastInspectEmit = now;
      }
      if (p >= 1) { this._playing = false; this.cursorSample = null; this._draw(); return; }
      this._raf = requestAnimationFrame(tick);
    };
    this._raf = requestAnimationFrame(tick);
  }

  stopPlayback() { this._stopPlayback(); this._draw(); }

  _stopPlayback() {
    this._playing = false;
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = 0;
    this.cursorSample = null;
  }

  isPlaying() { return this._playing; }

  destroy() {
    this._stopPlayback();
    this._ro.disconnect();
    this.canvas.removeEventListener('mousemove', this._onMove);
    this.canvas.removeEventListener('mouseleave', this._onLeave);
    this.canvas.removeEventListener('click', this._onClick);
    this.snapshot = null;
  }

  // ---------- 尺寸与绘制 ----------

  _resizeAndDraw() {
    const w = this.canvas.clientWidth || this.canvas.parentElement?.clientWidth || 900;
    const h = this.canvas.clientHeight || 560;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this._cssW = w;
    this._cssH = h;
    const bw = Math.round(w * dpr);
    const bh = Math.round(h * dpr);
    if (this.canvas.width !== bw || this.canvas.height !== bh) {
      this.canvas.width = bw;
      this.canvas.height = bh;
    }
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this._draw();
  }

  _geometry() {
    const padL = 76;
    const padR = 18;
    const padT = 52; // 顶部预留两行：归属信息行 + 台站 P 标签胶囊
    const padB = 30;
    const w = this._cssW;
    const h = this._cssH;
    const plotW = Math.max(50, w - padL - padR);
    const plotH = Math.max(50, h - padT - padB);
    return { padL, padR, padT, padB, plotW, plotH, rowH: plotH / this.snapshot.wave.channels };
  }

  _draw() {
    const ctx = this.ctx;
    const w = this._cssW || 900;
    const h = this._cssH || 560;
    ctx.fillStyle = '#0a111d';
    ctx.fillRect(0, 0, w, h);
    if (!this.snapshot) {
      ctx.fillStyle = '#6b7d99';
      ctx.font = '13px var(--sans)';
      ctx.textAlign = 'center';
      ctx.fillText('暂无波形：请选择台站', w / 2, h / 2);
      return;
    }
    const snap = this.snapshot;
    const wave = snap.wave;
    const { padL, padR, padT, padB, plotW, plotH, rowH } = this._geometry();
    const n = wave.samples;
    const cCount = wave.channels;

    // 网格与时间轴
    const durationSec = n / wave.fs;
    const step = niceStep(durationSec / 8);
    ctx.font = '10.5px ui-monospace, monospace';
    ctx.textBaseline = 'top';
    for (let t = 0; t <= durationSec + 1e-9; t += step) {
      const x = padL + (t / durationSec) * plotW;
      ctx.strokeStyle = 'rgba(148,178,220,0.10)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + plotH); ctx.stroke();
      ctx.fillStyle = '#6b7d99';
      ctx.textAlign = 'center';
      ctx.fillText(`${t.toFixed(step < 1 ? 1 : 0)}s`, x, padT + plotH + 8);
    }

    // 顶部归属信息（直接烙进画布；左右两段，窄画布也不重叠）
    const stationName = snap.stationName ?? wave.stationCode;
    const sp = snap.stationPick;
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';
    ctx.font = '600 13px var(--sans)';
    ctx.fillStyle = '#e6edf7';
    const nameText = `${stationName} · ${snap.id}`;
    ctx.fillText(nameText, padL, 9);
    const nameWidth = ctx.measureText(nameText).width;
    ctx.font = '11px ui-monospace, monospace';
    ctx.fillStyle = '#8fa3c0';
    ctx.fillText(`seed=${wave.seed} · epoch#${this.epoch}`, padL + nameWidth + 14, 11);
    const pickHead = sp && sp.sample >= 0
      ? `P ${sp.timeSec.toFixed(3)}s @${sp.code ?? 'REF'} · 置信 ${Number(sp.confidence).toFixed(2)}`
      : 'P 未检出';
    ctx.textAlign = 'right';
    ctx.fillStyle = '#7dd3fc';
    ctx.fillText(pickHead, w - padR, 11);

    // 每通道波形
    const rowScales = new Array(cCount).fill(1e-6);
    for (let c = 0; c < cCount; c++) {
      const rowTop = padT + c * rowH;
      const cy = rowTop + rowH / 2;
      const amp = rowH / 2 - 12;
      const color = CHANNEL_COLORS[c % CHANNEL_COLORS.length];
      const code = wave.channelCodes[c] ?? `CH${c + 1}`;

      const rawOff = c * n;
      const filtOff = c * n; // filtered 同为 planar
      const raw = wave.data.subarray(rawOff, rawOff + n);
      const filt = snap.filtered.subarray(filtOff, filtOff + n);

      // 行内幅值尺度（取滤波后最大绝对值；叠加原始时一并考虑）——须先于标签绘制
      let scale = 1e-6;
      for (let i = 0; i < n; i += 2) {
        const a = Math.abs(filt[i]);
        if (a > scale) scale = a;
        if (this.options.showRaw) { const b = Math.abs(raw[i]); if (b > scale) scale = b; }
      }
      rowScales[c] = scale;
      const yOf = (v) => cy - (v / scale) * amp;
      const xOf = (sample) => padL + (sample / (n - 1)) * plotW;

      // 行背景与分隔
      ctx.fillStyle = c % 2 === 0 ? 'rgba(255,255,255,0.015)' : 'rgba(0,0,0,0.18)';
      ctx.fillRect(padL, rowTop, plotW, rowH);
      ctx.strokeStyle = 'rgba(36,50,74,0.9)';
      ctx.lineWidth = 1;
      ctx.strokeRect(padL + 0.5, rowTop + 0.5, plotW - 1, rowH - 1);
      // 零基线
      ctx.strokeStyle = 'rgba(148,178,220,0.22)';
      ctx.beginPath(); ctx.moveTo(padL, cy); ctx.lineTo(padL + plotW, cy); ctx.stroke();

      // 通道标签
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.font = '700 11px ui-monospace, monospace';
      ctx.fillStyle = color;
      ctx.fillText(code, padL - 10, cy - 7);
      ctx.font = '10px ui-monospace, monospace';
      ctx.fillStyle = '#6b7d99';
      ctx.fillText(`±${scale >= 10 ? scale.toFixed(0) : scale.toFixed(1)}`, padL - 10, cy + 8);

      // 叠加原始波形（淡色虚线 min/max 抽稀）
      if (this.options.showRaw) {
        this._drawDecimated(ctx, raw, n, padL, plotW, yOf, xOf, {
          color: 'rgba(226,232,240,0.45)', width: 1, dash: [3, 3],
        });
      }
      // 滤波后主波形（min/max 抽稀）
      this._drawDecimated(ctx, filt, n, padL, plotW, yOf, xOf, {
        color, width: 1.1,
      });

      // STA/LTA 比值曲线（叠加开关；曲线预计算并挂在快照上）
      if (this.options.showRatio && Array.isArray(snap.ratios) && snap.ratios[c]) {
        const ratio = snap.ratios[c];
        let rMax = 1e-6;
        for (let i = 0; i < n; i += 2) if (ratio[i] > rMax) rMax = ratio[i];
        const yZero = rowTop + rowH - 5;
        const yRatio = (r) => yZero - Math.min(1.15, r / rMax) * 14;
        this._drawDecimated(ctx, ratio, n, padL, plotW, yRatio, xOf, {
          color: 'rgba(192,132,252,0.8)', width: 1,
        });
        ctx.fillStyle = 'rgba(192,132,252,0.9)';
        ctx.font = '9px ui-monospace, monospace';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'bottom';
        ctx.fillText('STA/LTA', padL + 4, yZero - 15);
      }

      // 本通道拾取标记
      const p = snap.picks[c];
      if (p && p.sample >= 0) {
        const px = xOf(p.sample);
        ctx.strokeStyle = color;
        ctx.globalAlpha = 0.9;
        ctx.lineWidth = 1.2;
        ctx.setLineDash([4, 3]);
        ctx.beginPath(); ctx.moveTo(px, rowTop + 3); ctx.lineTo(px, rowTop + rowH - 3); ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
        // 三角标记
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(px, rowTop + 1);
        ctx.lineTo(px - 4, rowTop + 7);
        ctx.lineTo(px + 4, rowTop + 7);
        ctx.closePath(); ctx.fill();
      }
    }

    this._rowScale = rowScales;

    // 台站级 P 波：全高强调虚线 + 标签
    if (sp && sp.sample >= 0) {
      const px = padL + (sp.sample / (n - 1)) * plotW;
      ctx.strokeStyle = ACCENT;
      ctx.lineWidth = 1.6;
      ctx.setLineDash([7, 5]);
      ctx.beginPath(); ctx.moveTo(px, padT - 4); ctx.lineTo(px, padT + plotH + 2); ctx.stroke();
      ctx.setLineDash([]);
      const label = `P ${sp.timeSec.toFixed(3)}s`;
      ctx.font = '700 11px ui-monospace, monospace';
      const tw = ctx.measureText(label).width;
      const bx = Math.min(w - padR - tw - 12, Math.max(padL, px - tw / 2 - 6));
      ctx.fillStyle = 'rgba(14,165,233,0.92)';
      ctx.roundRect ? ctx.roundRect(bx, padT - 20, tw + 12, 17, 4) : ctx.rect(bx, padT - 20, tw + 12, 17);
      ctx.fill();
      ctx.fillStyle = '#06121f';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, bx + 6, padT - 11);
    }

    // 回放游标 / 悬停 / 钉选
    const markSample = this.cursorSample ?? this.pinnedSample ?? this.hoverSample;
    if (markSample != null && markSample >= 0 && markSample < n) {
      const mx = padL + (markSample / (n - 1)) * plotW;
      ctx.strokeStyle = this.cursorSample != null ? 'rgba(251,191,36,0.95)' : 'rgba(226,232,240,0.8)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(mx, padT); ctx.lineTo(mx, padT + plotH); ctx.stroke();
      // 逐通道当前点
      for (let c = 0; c < cCount; c++) {
        const rowTop = padT + c * rowH;
        const cy = rowTop + rowH / 2;
        const amp = rowH / 2 - 12;
        const code = wave.channelCodes[c] ?? `CH${c + 1}`;
        const rawV = wave.data[c * n + markSample];
        const filtV = snap.filtered[c * n + markSample];
        const scale = this._rowScale[c] ?? 1;
        void code; void rawV;
        const y = cy - (filtV / scale) * amp;
        ctx.fillStyle = CHANNEL_COLORS[c % CHANNEL_COLORS.length];
        ctx.beginPath(); ctx.arc(mx, y, 2.6, 0, Math.PI * 2); ctx.fill();
      }
    }
  }

  _rowScale = null;

  _drawDecimated(ctx, arr, n, padL, plotW, yOf, xOf, style) {
    const cols = Math.max(1, Math.floor(plotW));
    ctx.save();
    ctx.strokeStyle = style.color;
    ctx.lineWidth = style.width ?? 1;
    if (style.dash) ctx.setLineDash(style.dash);
    ctx.beginPath();
    for (let col = 0; col < cols; col++) {
      const i0 = Math.floor((col / cols) * n);
      const i1 = Math.max(i0 + 1, Math.floor(((col + 1) / cols) * n));
      let mn = Infinity;
      let mx = -Infinity;
      for (let i = i0; i < i1 && i < n; i++) {
        const v = arr[i];
        if (v < mn) mn = v;
        if (v > mx) mx = v;
      }
      const x = padL + col + 0.5;
      ctx.moveTo(x, yOf(mx));
      ctx.lineTo(x, yOf(mn));
    }
    ctx.stroke();
    ctx.restore();
  }

  _handlePointer(ev, pinned) {
    if (!this.snapshot) return;
    const rect = this.canvas.getBoundingClientRect();
    const x = ev.clientX - rect.left;
    const { padL, plotW } = this._geometry();
    if (x < padL || x > padL + plotW) { this.hoverSample = null; return; }
    const n = this.snapshot.wave.samples;
    const sample = Math.max(0, Math.min(n - 1, Math.round(((x - padL) / plotW) * (n - 1))));
    if (pinned) this.pinnedSample = sample;
    else this.hoverSample = sample;
    this._draw();
    this._emitInspect(sample, pinned);
  }

  _emitInspect(sample) {
    if (!this.snapshot || sample == null) { this.onInspect(null); return; }
    const snap = this.snapshot;
    const n = snap.wave.samples;
    const channels = snap.wave.channelCodes.map((code, c) => ({
      channel: c,
      code,
      raw: Number(snap.wave.data[c * n + sample].toFixed(4)),
      filtered: Number(snap.filtered[c * n + sample].toFixed(4)),
    }));
    this.onInspect({
      sample,
      timeSec: Number((sample / snap.wave.fs).toFixed(3)),
      channels,
      stationId: snap.id,
    });
  }
}
