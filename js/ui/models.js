/**
 * PHY 典型处理模型视图：TX/RX EQ、CDR 时钟恢复、REF CLK / PLL。
 *
 * 每个模型按“架构 → 逐级运算 → 数学模型 → 动态演示 → 过程状态”组织，
 * 架构图给出信号流与每级的传递函数/当前数值，公式给出底层数学定义，
 * 动态演示用 SMIL 动画展示信号在链路中的处理过程。
 * 数值全部来自 PhyModel.snapshot()，与仿真共用同一简化模型。
 */
import { EQ_PRESETS, RX_EQ_BY_GEN, PHY_CHANNEL_LOSS, cdrText } from '../core/phy.js';
import { GEN_RATE, encodingOf } from '../core/packet.js';
import { D_STATE_INFO, P_STATES } from '../core/pm.js';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
}[c]));

const pct = (v) => `${Math.round(v * 100)}%`;
const n2 = (v) => Number(v).toFixed(2);
const n1 = (v) => Number(v).toFixed(1);

/** CDR 各锁定阶段的典型参数（用于阶段预览）。 */
const CDR_STAGE = {
  UNLOCKED: { ppm: 300, phase: 180, penalty: 6, eye: 0.25 },
  FREQ_LOCK: { ppm: 40, phase: 180, penalty: 4, eye: 0.45 },
  PHASE_LOCK: { ppm: 40, phase: 12, penalty: 2, eye: 0.7 },
  BIT_LOCK: { ppm: 0, phase: 2, penalty: 0, eye: 1 },
};

function sect(title, hint = '') {
  return `<p class="model-sect">${esc(title)}${hint ? `<span>${esc(hint)}</span>` : ''}</p>`;
}

/** 目标代际与实际工作代际可能不同（例如 Recovery.Speed 之前仍为 Gen1 2.5 GT/s）。 */
function rateTag(s) {
  const target = s.gen;
  const active = s.activeGen ?? target;
  return active === target
    ? `Gen${target} · ${s.rateGts} GT/s`
    : `目标 Gen${target} · 当前 Gen${active} ${s.rateGts} GT/s`;
}

function formula(lines, note = '') {
  return `<div class="formula">${lines.map((l) => `<div class="f-line">${l}</div>`).join('')}
    ${note ? `<div class="f-note">${note}</div>` : ''}</div>`;
}

function demo(svg, caption, guide = [], legend = '') {
  return `<div class="model-demo">${svg}<p class="demo-cap">${esc(caption)}</p>
    ${legend ? `<div class="demo-legend"><span class="lg-title">残差边界</span>${legend}</div>` : ''}
    ${guide.length ? `<ul class="demo-guide">${guide.map((g) => `<li>${g}</li>`).join('')}</ul>` : ''}</div>`;
}

function modelTable(rows) {
  return `<div class="table-scroll" style="margin-top:8px">
    <table class="compare model-table">
      <thead><tr><th>级</th><th>数学运算</th><th>当前数值</th></tr></thead>
      <tbody>${rows.map((r) => `<tr><td class="stage-col">${r[0]}</td><td>${r[1]}</td><td class="val-col">${r[2]}</td></tr>`).join('')}</tbody>
    </table>
  </div>`;
}

function kv(rows) {
  return `<dl class="kv">${rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>`;
}

/* ---------- 架构图元件 ---------- */

function archBlock(x, y, w, h, title, expr, value, tone = '', key = '') {
  const attrs = key
    ? ` data-arch="${key}" role="button" tabindex="0" aria-label="${title}"`
    : '';
  return `<g class="arch-blk ${tone}"${attrs}>
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="9"/>
    <text class="blk-title" x="${x + w / 2}" y="${y + 18}" text-anchor="middle">${title}</text>
    <text class="blk-expr" x="${x + w / 2}" y="${y + 36}" text-anchor="middle">${expr}</text>
    <text class="blk-val" x="${x + w / 2}" y="${y + 53}" text-anchor="middle">${value}</text>
  </g>`;
}

function archArrow(x1, x2, y, label = '', key = '') {
  const dir = x2 >= x1 ? 1 : -1;
  const inner = `<line class="arch-hit" x1="${x1}" y1="${y}" x2="${x2}" y2="${y}"/>
    <line class="arch-arrow" x1="${x1}" y1="${y}" x2="${x2 - 5 * dir}" y2="${y}"/>
    <polygon class="arch-head" points="${x2},${y} ${x2 - 8 * dir},${y - 4} ${x2 - 8 * dir},${y + 4}"/>
    ${label ? `<text class="arch-label" x="${(x1 + x2) / 2}" y="${y - 7}" text-anchor="middle">${label}</text>` : ''}`;
  return key
    ? `<g class="arch-link" data-arch="${key}" role="button" tabindex="0" aria-label="${label || key}">${inner}</g>`
    : inner;
}

/** 总线 / 差分对：TX / RX 两条独立通道，分段 + 斜杠表示可多条 lane。 */
function archBus(x1, x2, y, label = '', key = '', { lanes = 0 } = {}) {
  const dir = x2 >= x1 ? 1 : -1;
  const segs = 3;
  const gap = 12;
  const segLen = (Math.abs(x2 - x1) - gap * (segs - 1)) / segs;
  const row = (yy, forward, color) => {
    let out = '';
    for (let i = 0; i < segs; i += 1) {
      const sx = x1 + dir * i * (segLen + gap);
      out += `<line class="arch-arrow" style="stroke:${color}" x1="${sx}" y1="${yy}" x2="${sx + dir * segLen}" y2="${yy}"/>`;
    }
    for (let i = 0; i < segs - 1; i += 1) {
      const cx = x1 + dir * (i * (segLen + gap) + segLen + gap / 2);
      out += `<line class="arch-slash" style="stroke:${color}" x1="${cx - 2.5}" y1="${yy + 5}" x2="${cx + 2.5}" y2="${yy - 5}"/>`;
    }
    const tip = forward ? x2 : x1;
    out += `<polygon class="arch-head" style="fill:${color}" points="${tip},${yy} ${tip - 8 * dir * (forward ? 1 : -1)},${yy - 4} ${tip - 8 * dir * (forward ? 1 : -1)},${yy + 4}"/>`;
    return out;
  };
  const txY = y - 10;
  const rxY = y + 10;
  let inner = `<line class="arch-hit" x1="${x1}" y1="${y}" x2="${x2}" y2="${y}"/>`;
  inner += row(txY, true, '#22d3ee');
  inner += row(rxY, false, '#f472b6');
  inner += `<text class="arch-label" x="${x2 - 2}" y="${txY - 6}" text-anchor="end" fill="#22d3ee">TX</text>`;
  inner += `<text class="arch-label" x="${x2 - 2}" y="${rxY - 6}" text-anchor="end" fill="#f472b6">RX</text>`;
  const text = lanes ? `${label} ×${lanes}` : label;
  if (text) {
    inner += `<text class="arch-label" x="${(x1 + x2) / 2}" y="${txY - 30}" text-anchor="middle">${text}</text>`;
  }
  return key
    ? `<g class="arch-link" data-arch="${key}" role="button" tabindex="0" aria-label="${text || key}">${inner}</g>`
    : inner;
}

/** 可点击的反馈支路（宽透明描边扩大命中区）。 */
function archFeedback(d, key = 'fb', aria = '反馈支路') {
  return `<g class="arch-link" data-arch="${key}" role="button" tabindex="0" aria-label="${aria}">
    <path class="arch-hit" d="${d}"/>
    <path class="arch-feedback" d="${d}"/>
  </g>`;
}

function archDot(path, dur = '5.5s', color = '#38bdf8') {
  return `<circle r="3.2" fill="${color}" opacity="0.95">
    <animateMotion dur="${dur}" repeatCount="indefinite" path="${path}"/>
  </circle>`;
}

/* ---------- EQ：信号链架构 ---------- */

/** 各 Phase 在架构图上的动态提示（外虚线框 + 阶段徽标 + 抽头内框）。 */
const EQ_PHASE_HINT = [
  { label: 'P0 · 预设扫描 P0–P10', tap: null },
  { label: 'P1 · FS / LF 调整', tap: null },
  { label: 'P2 · pre-cursor 调整', tap: 'pre' },
  { label: 'P3 · post-cursor 收敛', tap: 'post' },
];

function textWidth(str) {
  return [...str].reduce((n, c) => n + (/[\u4e00-\u9fa5]/.test(c) ? 8 : 4.8), 0);
}

/** 阶段提示：琥珀色流动虚线框 + 上方阶段徽标。 */
function phaseBox(x, y, w, h, label) {
  const badgeW = Math.round(textWidth(label) + 16);
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12"
      fill="rgba(251,191,36,0.06)" stroke="#fbbf24" stroke-width="1.3" stroke-dasharray="6 4" pointer-events="none">
      <animate attributeName="stroke-dashoffset" from="0" to="-20" dur="1.4s" repeatCount="indefinite"/>
      <animate attributeName="stroke-opacity" values="0.5;1;0.5" dur="1.8s" repeatCount="indefinite"/>
    </rect>
    <rect x="${x}" y="${y - 24}" width="${badgeW}" height="15" rx="7"
      fill="rgba(251,191,36,0.14)" stroke="#fbbf24" stroke-opacity="0.65"/>
    <text class="arch-phase-badge" x="${x + 8}" y="${y - 13}">${label}</text>`;
}

function eqArch(s, phase = 0) {
  const y = 54;
  const h = 66;
  const w = 106;
  const mid = y + h / 2;
  const xs = [34, 168, 302, 436, 570];
  const ph = Math.max(0, Math.min(3, phase));
  const hint = EQ_PHASE_HINT[ph];
  const box = { x: xs[0] - 6, y: y - 8, w: w + 12, h: h + 16 };

  // 抽头数值按 4 字符 + 3 字符分隔排布，用于框出当前调整的系数
  const valStart = xs[0] + w / 2 - 40.5;
  const charW = 4.5;
  const tapX = hint.tap === 'pre' ? valStart : hint.tap === 'post' ? valStart + 14 * charW : null;

  return `<svg class="model-svg" viewBox="0 0 720 190" xmlns="http://www.w3.org/2000/svg">
    ${archDot(`M4,${mid} H716`)}
    ${archArrow(4, xs[0], mid, 'x[n]', 'in')}
    ${archBlock(xs[0], y, w, h, 'TX FFE', 'c₋₁z + c₀ + c₁z⁻¹',
    `${n2(s.eq.pre)} / ${n2(s.eq.cursor)} / ${n2(s.eq.post)}`, 'hot', 'ffe')}
    ${archArrow(xs[0] + w, xs[1], mid, 'y[n]', 'sig-y')}
    ${archBlock(xs[1], y, w, h, '信道', 'α₋₁z + 1 + α₁z⁻¹',
    `${s.channel.lossDb} dB · ${n2(s.channel.preIsi)}/${n2(s.channel.postIsi)}`, '', 'channel')}
    ${archArrow(xs[1] + w, xs[2], mid, 'r[n]', 'sig-r')}
    ${archBlock(xs[2], y, w, h, 'RX CTLE', 'G / (1 + s/ω_p)', `${s.rxEq.ctleDb} dB`, '', 'ctle')}
    ${archArrow(xs[2] + w, xs[3], mid, 'z₁[n]', 'sig-z1')}
    ${archBlock(xs[3], y, w, h, 'DFE', '−Σ dₖ·ŝ[n−k]', `${s.rxEq.dfeTaps} tap`, '', 'dfe')}
    ${archArrow(xs[3] + w, xs[4], mid, 'z[n]', 'sig-z')}
    ${archBlock(xs[4], y, w, h, '采样判决', 'E = 1 − ISI_res',
    `${pct(s.metrics.eyeOpening)} · COM ${n1(s.metrics.comDb)}`, s.metrics.comPass ? 'ok' : 'bad', 'sampler')}
    ${archArrow(xs[4] + w, 716, mid, 'bits', 'out')}

    <!-- 当前 Phase 的动态虚线提示 -->
    ${phaseBox(box.x, box.y, box.w, box.h, hint.label)}
    ${tapX !== null
    ? `<rect x="${(tapX - 3).toFixed(1)}" y="${y + 45}" width="${(4 * charW + 6).toFixed(1)}" height="12" rx="3"
        fill="none" stroke="#fde68a" stroke-width="1" stroke-dasharray="3 2" pointer-events="none">
        <animate attributeName="stroke-dashoffset" from="0" to="-10" dur="1s" repeatCount="indefinite"/>
      </rect>`
    : ''}

    <text class="arch-note" x="34" y="150">前馈 FFE 预失真 → 信道卷积产生 pre/post ISI → RX CTLE/DFE 抵消 → 采样器按眼开度判决</text>
    <text class="arch-note" x="34" y="168">点击方块或连线，查看该环节的数学公式与物理含义</text>
  </svg>`;
}

/* ---------- CDR：闭环架构 ---------- */

/** CDR 各锁定阶段在架构图上框选的环节。 */
const CDR_BOX = {
  UNLOCKED: { idx: 0, label: '未锁定 · 相位误差未收敛' },
  FREQ_LOCK: { idx: 2, label: '频率锁定 · VCO 频偏牵引' },
  PHASE_LOCK: { idx: 1, label: '相位锁定 · 环路收敛相位' },
  BIT_LOCK: { idx: 2, label: '位锁定 · 采样时钟稳定' },
};

function cdrArch(s, v, shown) {
  const y = 42;
  const h = 66;
  const w = 132;
  const mid = y + h / 2;
  const xs = [100, 290, 480];
  const hint = CDR_BOX[shown] || CDR_BOX.UNLOCKED;
  return `<svg class="model-svg" viewBox="0 0 720 200" xmlns="http://www.w3.org/2000/svg">
    ${archDot(`M8,${mid} H704`, '5.5s')}
    ${archFeedback('M546,108 V168 H166 V108')}
    ${archDot(`M546,108 V168 H166 V108`, '4.5s', '#c4b5fd')}
    ${archArrow(8, xs[0], mid, 'r(t) 数据边沿', 'in')}
    ${archBlock(xs[0], y, w, h, '相位检测 PD', 'φ_e = K_d(φ_in − φ_out)', `φ_e = ${v.phase}°`, 'hot', 'pd')}
    ${archArrow(xs[0] + w, xs[1], mid, 'φ_e', 'sig-pe')}
    ${archBlock(xs[1], y, w, h, '环路滤波', 'K_p + K_i / s', `${v.ppm} ppm`, '', 'lf')}
    ${archArrow(xs[1] + w, xs[2], mid, 'φ_c', 'sig-pc')}
    ${archBlock(xs[2], y, w, h, 'VCO / 采样时钟', 'f = f₀ + K_v·φ_c', cdrText(shown), shown === 'BIT_LOCK' ? 'ok' : '', 'vco')}
    <g class="arch-link" data-arch="out" role="button" tabindex="0" aria-label="输出 f_clk">
      <line class="arch-hit" x1="612" y1="${mid}" x2="704" y2="${mid}"/>
      <line class="arch-arrow" x1="612" y1="${mid}" x2="700" y2="${mid}"/>
      <polygon class="arch-head" points="704,${mid} 696,${mid - 4} 696,${mid + 4}"/>
      <text class="arch-label" x="656" y="${mid - 7}" text-anchor="middle">f_clk</text>
    </g>
    <g class="arch-link" data-arch="fb" role="button" tabindex="0" aria-label="反馈 φ_out">
      <polygon class="arch-head arch-head-fb" points="166,108 162,116 170,116"/>
      <text class="arch-label arch-label-fb" x="356" y="162" text-anchor="middle">反馈 φ_out（无分频）</text>
    </g>
    ${phaseBox(xs[hint.idx] - 6, y - 8, w + 12, h + 16, hint.label)}
    <text class="arch-note" x="14" y="188">闭环：PD 检测相位差 → 环路滤波 → VCO 调整采样时钟 → 反馈到 PD，使 φ_e → 0</text>
  </svg>`;
}

/* ---------- PLL：带 ÷N 反馈的闭环架构 ---------- */

function pllArch(s) {
  const y = 36;
  const h = 64;
  const w = 136;
  const mid = y + h / 2;
  const xs = [52, 220, 388];
  const nVal = Math.round(s.rateGts / (s.refClk.freqMHz / 1000));
  return `<svg class="model-svg" viewBox="0 0 720 200" xmlns="http://www.w3.org/2000/svg">
    ${archDot(`M8,${mid} H704`, '5.5s')}
    ${archFeedback('M456,100 V150 H346', 'fb', '反馈 f_fb（VCO → ÷N）')}
    ${archFeedback('M250,150 H120 V100', 'fb', '反馈 f_fb（÷N → PD）')}
    ${archDot(`M456,100 V150 H346 M250,150 H120 V100`, '4.5s', '#c4b5fd')}
    ${archArrow(8, xs[0], mid, 'REF CLK', 'in')}
    ${archBlock(xs[0], y, w, h, '鉴相器 PD', 'φ_e = φ_ref − φ_fb', 'φ_e → 0', 'hot', 'pd')}
    ${archArrow(xs[0] + w, xs[1], mid, 'φ_e', 'sig-pe')}
    ${archBlock(xs[1], y, w, h, '环路滤波', 'K_p + K_i / s', '锁定时间', '', 'lf')}
    ${archArrow(xs[1] + w, xs[2], mid, 'φ_c', 'sig-pc')}
    ${archBlock(xs[2], y, w, h, 'VCO', 'f = f₀ + K_v·φ_c', `${n1(s.pll.freqGHz)} GHz`, s.pll.locked ? 'ok' : '', 'vco')}
    <g class="arch-link" data-arch="out" role="button" tabindex="0" aria-label="输出 f_vco">
      <line class="arch-hit" x1="524" y1="${mid}" x2="704" y2="${mid}"/>
      <line class="arch-arrow" x1="524" y1="${mid}" x2="700" y2="${mid}"/>
      <polygon class="arch-head" points="704,${mid} 696,${mid - 4} 696,${mid + 4}"/>
      <text class="arch-label" x="612" y="${mid - 7}" text-anchor="middle">f_vco = N·f_REF</text>
    </g>
    <g class="arch-blk" data-arch="div" role="button" tabindex="0" aria-label="分频 ÷N">
      <rect x="250" y="132" width="96" height="36" rx="8"/>
      <text class="blk-title" x="298" y="147" text-anchor="middle">分频 ÷N</text>
      <text class="blk-val" x="298" y="161" text-anchor="middle">N = ${nVal}</text>
    </g>
    <g class="arch-link" data-arch="fb" role="button" tabindex="0" aria-label="反馈 f_fb">
      <polygon class="arch-head arch-head-fb" points="120,100 116,108 124,108"/>
      <text class="arch-label arch-label-fb" x="180" y="143" text-anchor="middle">f_fb</text>
    </g>
    ${phaseBox(xs[s.pll.locked ? 2 : 0] - 6, y - 8, w + 12, h + 16,
    s.pll.locked ? '已锁定 · φ_e → 0' : '未锁定 · 相位误差未收敛')}
    <text class="arch-note" x="14" y="192">闭环：VCO 输出经 ÷N 反馈到鉴相器，使 φ_e → 0；REF 频偏与 jitter 直接传递到输出时钟</text>
  </svg>`;
}

/* ---------- 动态演示 ---------- */

/** 生成方波路径（用于时钟波形演示）。 */
function squareWave(x0, yMid, period, amp, count) {
  const high = yMid - amp / 2;
  const low = yMid + amp / 2;
  let d = `M${x0},${low}`;
  for (let i = 0; i < count; i += 1) {
    d += ` h${period / 2} v${-amp} h${period / 2} v${amp}`;
  }
  return d;
}

/** EQ 各 Phase 典型预设的残差（占原始回声比例），用于柱状图边界与图例。 */
const PHASE_COLORS = ['#64748b', '#38bdf8', '#a78bfa', '#34d399'];

function eqPhaseResiduals(s) {
  const alphaPre = s.channel.preIsi;
  const alphaPost = s.channel.postIsi;
  const eff = 1 - s.rxEq.eff;
  return [2, 6, 8, s.bestPreset].map((idx, i) => {
    const p = EQ_PRESETS[idx];
    return {
      i,
      preset: p.name,
      pre: alphaPre * Math.max(0, 1 - p.pre / 0.35) * eff,
      post: alphaPost * Math.max(0, 1 - p.post / 0.45) * eff,
    };
  });
}

/** EQ 动态演示：信道回声被 FFE + CTLE/DFE 抵消，眼开度随之打开。 */
function eqDemo(s, phase = 0) {
  const base = 132;
  const cx = [186, 366, 546];
  const bw = 48;
  const ph = Math.max(0, Math.min(3, phase));
  const SHORT = ['预设扫描', 'FS/LF', 'pre-cursor', 'post-cursor'];
  const eyesPhase = [2, 6, 8, s.bestPreset].map((i) => (s.presetEyes || [])[i] ?? 0);
  const alphaPre = s.channel.preIsi;
  const alphaPost = s.channel.postIsi;
  const eff = 1 - s.rxEq.eff;
  const preRes = alphaPre * Math.max(0, 1 - s.eq.pre / 0.35) * eff;
  const postRes = alphaPost * Math.max(0, 1 - s.eq.post / 0.45) * eff;
  const hPre = 16 + alphaPre * 70;
  const hPost = 16 + alphaPost * 70;
  const hMain = 92;
  const rPre = 8 + preRes * 70;
  const rPost = 8 + postRes * 70;
  const openPct = Math.round(s.metrics.eyeOpening * 100);
  const dur = '4.5s';

  const animatedEcho = (x, h, r) => `<rect x="${x}" y="${base - h}" width="${bw}" height="${h}" fill="#38bdf8" opacity="0.75">
      <animate attributeName="height" values="${n1(h)};${n1(r)};${n1(r)};${n1(h)}" dur="${dur}" repeatCount="indefinite"/>
      <animate attributeName="y" values="${n1(base - h)};${n1(base - r)};${n1(base - r)};${n1(base - h)}" dur="${dur}" repeatCount="indefinite"/>
    </rect>`;

  const cmp = eyesPhase.map((e, i) => `<text class="demo-cmp${i === ph ? ' active' : ''}"
      x="${86 + i * 66}" y="176">P${i} ${Math.round(e * 100)}%</text>`).join('');

  // 只画当前阶段的残差边界，避免多条虚线堆叠
  const res = eqPhaseResiduals(s)[ph];
  const yp = base - (8 + res.pre * 70);
  const yq = base - (8 + res.post * 70);
  const boundary = `<line x1="${cx[0] - bw / 2 - 7}" y1="${n1(yp)}" x2="${cx[0] + bw / 2 + 7}" y2="${n1(yp)}"
      stroke="#fbbf24" stroke-width="1.4" stroke-dasharray="3 3"/>
    <line x1="${cx[2] - bw / 2 - 7}" y1="${n1(yq)}" x2="${cx[2] + bw / 2 + 7}" y2="${n1(yq)}"
      stroke="#fbbf24" stroke-width="1.4" stroke-dasharray="3 3"/>`;

  return `<svg class="model-svg" viewBox="0 0 720 200" xmlns="http://www.w3.org/2000/svg">
    <text class="demo-phase" x="16" y="20">Phase ${ph} · ${SHORT[ph]} · 预设 ${s.eq.name}</text>
    <line class="sv-axis" x1="40" y1="${base}" x2="690" y2="${base}"/>
    <text class="sv-label" x="${cx[0]}" y="${base + 13}" text-anchor="middle">−1 UI</text>
    <text class="sv-label" x="${cx[1]}" y="${base + 13}" text-anchor="middle">0（主光标）</text>
    <text class="sv-label" x="${cx[2]}" y="${base + 13}" text-anchor="middle">+1 UI</text>

    <rect class="sv-bar-ghost" x="${cx[0] - bw / 2}" y="${base - hPre}" width="${bw}" height="${hPre}"/>
    <rect class="sv-bar-ghost" x="${cx[2] - bw / 2}" y="${base - hPost}" width="${bw}" height="${hPost}"/>
    <rect x="${cx[1] - bw / 2}" y="${base - hMain}" width="${bw}" height="${hMain}" fill="#38bdf8"/>

    ${animatedEcho(cx[0] - bw / 2, hPre, rPre)}
    ${animatedEcho(cx[2] - bw / 2, hPost, rPost)}
    ${boundary}

    <text class="sv-val" x="${cx[0]}" y="${base - hPre - 5}" text-anchor="middle">α₋₁ ${n2(alphaPre)}</text>
    <text class="sv-val" x="${cx[1]}" y="${base - hMain - 5}" text-anchor="middle">cursor 1.00</text>
    <text class="sv-val" x="${cx[2]}" y="${base - hPost - 5}" text-anchor="middle">α₁ ${n2(alphaPost)}</text>
    <text class="sv-label" x="${cx[0]}" y="${base - rPre - 4}" text-anchor="middle">残 ${pct(preRes)}</text>
    <text class="sv-label" x="${cx[2]}" y="${base - rPost - 4}" text-anchor="middle">残 ${pct(postRes)}</text>

    <text class="sv-label" x="618" y="30">眼开度</text>
    <rect x="618" y="38" width="80" height="8" rx="4" fill="#12233c"/>
    <rect x="618" y="38" width="8" height="8" rx="4" fill="#34d399">
      <animate attributeName="width" values="8;${Math.max(8, Math.round(openPct * 0.8))};${Math.max(8, Math.round(openPct * 0.8))};8" dur="${dur}" repeatCount="indefinite"/>
    </rect>
    <text class="sv-val" x="658" y="62" text-anchor="middle">${openPct}%</text>
    <text class="sv-label" x="618" y="80">COM ${n1(s.metrics.comDb)} dB</text>
    <text class="sv-label" x="16" y="176">阶段对比</text>
    ${cmp}
    <text class="sv-label" x="360" y="176">残差 = 未抵消的 ISI 占比（越小眼开度越大）</text>
    <text class="sv-label" x="360" y="190">虚线 = 当前阶段残差边界（各阶段数值见下方图例）</text>
  </svg>`;
}

/** CDR 动态演示：采样相位从眼图边缘滑向眼心，恢复时钟与数据边界对齐。 */
function cdrDemo(s, v) {
  const eyePpm = Math.max(0, Math.min(300, v.ppm));
  const ppmWidth = Math.max(6, Math.round((1 - eyePpm / 300) * 240));
  const dataWave = squareWave(380, 58, 40, 34, 5);
  const clockWave = squareWave(380, 118, 40, 26, 5);
  const x0 = Math.round(180 - Math.max(0, Math.min(1, v.phase / 180)) * 100);
  const clockOff = Math.round((v.phase / 180) * 12);
  const ts = (v.phase / 360) * s.metrics.uiPs;
  const pam4 = !!s.metrics.pam4;
  const eyeShape = pam4
    ? `<path d="M60,80 C120,52 240,52 300,80" fill="none" stroke="#38bdf8" stroke-width="1.4" opacity="0.9"/>
    <path d="M60,108 C120,80 240,80 300,108" fill="none" stroke="#38bdf8" stroke-width="1.4" opacity="0.9"/>
    <path d="M60,136 C120,108 240,108 300,136" fill="none" stroke="#38bdf8" stroke-width="1.4" opacity="0.9"/>
    <line class="sv-axis" x1="60" y1="52" x2="300" y2="52" stroke-dasharray="2 4"/>
    <line class="sv-axis" x1="60" y1="80" x2="300" y2="80" stroke-dasharray="2 4"/>
    <line class="sv-axis" x1="60" y1="108" x2="300" y2="108" stroke-dasharray="2 4"/>
    <line class="sv-axis" x1="60" y1="136" x2="300" y2="136" stroke-dasharray="2 4"/>`
    : `<path d="M60,92 C120,30 240,30 300,92" fill="none" stroke="#38bdf8" stroke-width="1.4" opacity="0.9"/>
    <path d="M60,92 C120,154 240,154 300,92" fill="none" stroke="#38bdf8" stroke-width="1.4" opacity="0.9"/>`;
  const sampleYs = pam4 ? [66, 94, 122] : [58, 126];
  const sampleDots = sampleYs.map((cy) => `<circle cx="${x0}" cy="${cy}" r="3" fill="#fbbf24">
      <animate attributeName="cx" values="${x0};180;180;${x0}" dur="4.2s" repeatCount="indefinite"/>
    </circle>`).join('');

  return `<svg class="model-svg" viewBox="0 0 720 170" xmlns="http://www.w3.org/2000/svg">
    ${eyeShape}
    <line class="sv-axis" x1="60" y1="92" x2="300" y2="92" stroke-dasharray="2 4"/>
    <line x1="${x0}" y1="24" x2="${x0}" y2="160" stroke="#fbbf24" stroke-width="1.1" stroke-dasharray="4 3">
      <animate attributeName="x1" values="${x0};180;180;${x0}" dur="4.2s" repeatCount="indefinite"/>
      <animate attributeName="x2" values="${x0};180;180;${x0}" dur="4.2s" repeatCount="indefinite"/>
    </line>
    ${sampleDots}
    <text class="sv-label" x="180" y="166" text-anchor="middle">采样相位 φ = ${v.phase}° → t_s = ${n2(ts)} ps</text>
    <text class="sv-label" x="60" y="16">${pam4 ? 'PAM4 三 eye' : '眼图'} / UI ${n1(s.metrics.uiPs)} ps</text>

    <text class="sv-label" x="380" y="16">数据边沿</text>
    <path d="${dataWave}" fill="none" stroke="#60a5fa" stroke-width="1.4"/>
    <text class="sv-label" x="380" y="104">恢复时钟（锁定后对齐）</text>
    <g>
      <path d="${clockWave}" fill="none" stroke="#fbbf24" stroke-width="1.4" opacity="0.9"/>
      <animateTransform attributeName="transform" type="translate" values="${clockOff} 0;0 0;0 0;${clockOff} 0" dur="4.2s" repeatCount="indefinite"/>
    </g>

    <text class="sv-label" x="380" y="140">频偏 ${v.ppm} ppm</text>
    <rect x="380" y="146" width="240" height="6" rx="3" fill="#12233c"/>
    <rect x="380" y="146" width="6" height="6" rx="3" fill="#34d399">
      <animate attributeName="width" values="6;${ppmWidth};${ppmWidth};6" dur="4.2s" repeatCount="indefinite"/>
    </rect>
    <text class="sv-label" x="626" y="152">±300 ppm</text>
  </svg>`;
}

/** PLL 动态演示：REF 与 VCO 波形经 PLL 倍频衔接，红色区间表示 jitter。 */
function pllDemo(s) {
  // 低电平对齐连接线 y=58，波形首尾都在低电平，衔接处不会有台阶
  const refWave = squareWave(40, 43, 90, 30, 3);
  const vcoWave = squareWave(440, 43, 26, 30, 9);
  const nVal = Math.round(s.rateGts / (s.refClk.freqMHz / 1000));
  // jitter 相对 UI 极小（0.35 ps vs 125 ps），按 ×40 放大成可见的边沿抖动
  const jitterRatio = s.pll.jitterPs / Math.max(1e-6, s.metrics.uiPs);
  const jitterPx = Math.min(9, Math.max(4, jitterRatio * 26 * 40));
  const jf = jitterPx.toFixed(2);
  const jl = (-jitterPx).toFixed(2);
  const edgeX = 479;
  const edgeL = (edgeX - jitterPx).toFixed(2);
  const edgeR = (edgeX + jitterPx).toFixed(2);
  // 示波器网格
  const grid = [];
  for (let gx = 24; gx <= 704; gx += 32) {
    grid.push(`<line x1="${gx}" y1="8" x2="${gx}" y2="104" stroke="#0d2133" stroke-width="0.6"/>`);
  }
  for (let gy = 22; gy <= 104; gy += 18) {
    grid.push(`<line x1="10" y1="${gy}" x2="710" y2="${gy}" stroke="#0d2133" stroke-width="0.6"/>`);
  }
  const divPs = (s.metrics.uiPs * 4).toFixed(0);

  return `<svg class="model-svg" viewBox="0 0 720 170" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <clipPath id="pllJitterClip"><rect x="466" y="22" width="196" height="62"/></clipPath>
      <filter id="scopeGlow" x="-30%" y="-30%" width="160%" height="160%">
        <feGaussianBlur stdDeviation="1.4" result="b"/>
        <feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>
      </filter>
    </defs>

    <!-- 示波器屏幕：底噪网格 + 扫描线 -->
    <rect x="8" y="6" width="704" height="100" rx="8" fill="#04121f" stroke="#1d3149"/>
    ${grid.join('')}
    <line x1="10" y1="58" x2="710" y2="58" stroke="#123049" stroke-dasharray="2 6"/>
    <line x1="10" y1="8" x2="10" y2="104" stroke="#38bdf8" stroke-width="10" opacity="0.035">
      <animate attributeName="x1" values="10;710;710" dur="7s" repeatCount="indefinite"/>
      <animate attributeName="x2" values="10;710;710" dur="7s" repeatCount="indefinite"/>
    </line>
    <line x1="10" y1="8" x2="10" y2="104" stroke="#7dd3fc" stroke-width="1.2" opacity="0.22">
      <animate attributeName="x1" values="10;710;710" dur="7s" repeatCount="indefinite"/>
      <animate attributeName="x2" values="10;710;710" dur="7s" repeatCount="indefinite"/>
    </line>

    <text class="sv-label" x="40" y="16">REF CLK ${s.refClk.freqMHz} MHz · ${s.refClk.ppm} ppm${s.refClk.ssc ? ' · SSC' : ''}</text>
    <path d="${refWave}" fill="none" stroke="#60a5fa" stroke-width="1.4" filter="url(#scopeGlow)"/>

    <rect x="320" y="36" width="80" height="44" rx="8" fill="#0c1729" stroke="#2b4162"/>
    <text class="sv-val" x="360" y="54" text-anchor="middle">PLL</text>
    <text class="sv-label" x="360" y="68" text-anchor="middle">×${nVal}</text>
    <line class="sv-axis" x1="310" y1="58" x2="320" y2="58"/>
    <line class="sv-axis" x1="400" y1="58" x2="440" y2="58"/>

    <text class="sv-label" x="440" y="16">VCO / 比特时钟 ${n1(s.pll.freqGHz)} GHz · jitter ${s.pll.jitterPs} ps</text>
    <path d="${vcoWave}" fill="none" stroke="#fbbf24" stroke-width="1.4" opacity="0.95" filter="url(#scopeGlow)"/>

    <!-- jitter：红色边沿标记来回抖动 + 红色波形叠加，直观显示边沿不确定度 -->
    <line x1="${edgeX}" y1="22" x2="${edgeX}" y2="68" stroke="#94a3b8" stroke-width="1"
      stroke-dasharray="3 4" opacity="0.9"/>
    <g clip-path="url(#pllJitterClip)" opacity="0.85">
      <g>
        <path d="${vcoWave}" fill="none" stroke="#f87171" stroke-width="1.5" filter="url(#scopeGlow)"/>
        <animateTransform attributeName="transform" type="translate"
          values="${jl} 0;${jf} 0;${jf} 0;${jl} 0" dur="2.4s" repeatCount="indefinite"/>
      </g>
    </g>
    <line x1="${edgeL}" y1="20" x2="${edgeL}" y2="70" stroke="#f87171" stroke-width="1.8">
      <animate attributeName="x1" values="${edgeL};${edgeR};${edgeR};${edgeL}" dur="2.4s" repeatCount="indefinite"/>
      <animate attributeName="x2" values="${edgeL};${edgeR};${edgeR};${edgeL}" dur="2.4s" repeatCount="indefinite"/>
    </line>
    <line class="sv-axis" x1="466" y1="24" x2="466" y2="68" stroke-dasharray="2 3"/>
    <line class="sv-axis" x1="662" y1="24" x2="662" y2="68" stroke-dasharray="2 3"/>
    <line x1="${edgeX}" y1="68" x2="${edgeX}" y2="76" stroke="#94a3b8" stroke-width="0.8" opacity="0.8"/>
    <text class="sv-label" x="${edgeX}" y="86" text-anchor="middle">理想边沿</text>
    <text class="sv-label" x="440" y="96">红 = jitter ${s.pll.jitterPs} ps（放大 40×）</text>
    <text class="scope-tag" x="16" y="100">TRIG ↑ AUTO</text>
    <text class="scope-tag" x="704" y="100" text-anchor="end">${divPs} ps/div</text>

    <text class="sv-label" x="40" y="118">锁定时序：REF 边沿 → PLL 倍频 → VCO 边沿对齐（相位误差 → 0）</text>
    <text class="sv-label" x="40" y="136">UI = ${n1(s.metrics.uiPs)} ps · jitter/UI = ${((s.pll.jitterPs / s.metrics.uiPs) * 100).toFixed(2)}% · PLL ${s.pll.locked ? '已锁定' : '未锁定'}</text>
  </svg>`;
}

/* ---------- 三个模型 ---------- */

/** 各 Phase 的典型预设（Phase 0 初选 P2，Phase 1 调 FS/LF 到 P6，Phase 2 调 pre 到 P8，Phase 3 收敛到最佳）。 */
const EQ_PHASE_PRESET = [2, 6, 8, null];

/** 结合当前仿真阶段与预览阶段，生成用于展示的 EQ 参数。 */
function eqView(s, previewPhase) {
  const curPhase = Math.min(3, s.eq.phase);
  const phase = previewPhase == null ? curPhase : Math.max(0, Math.min(3, previewPhase));
  if (previewPhase == null || phase === curPhase) {
    return { phase, fromSim: true, eq: { ...s.eq, phase }, metrics: s.metrics, presetIndex: s.eq.presetIndex };
  }
  const presetIndex = phase === 3 ? s.bestPreset : EQ_PHASE_PRESET[phase];
  const p = EQ_PRESETS[presetIndex];
  const eye = (s.presetEyes || [])[presetIndex] ?? s.metrics.eyeOpening;
  const comDb = 20 * Math.log10(eye) + 10 + s.fecGainDb - s.cdrPenaltyDb;
  return {
    phase,
    fromSim: false,
    eq: {
      ...s.eq,
      phase,
      presetIndex,
      name: p.name,
      pre: p.pre,
      cursor: p.cursor,
      post: p.post,
      converged: phase === 3,
      eyeOpening: eye,
    },
    metrics: { ...s.metrics, eyeOpening: eye, comDb, comPass: comDb >= 3 },
    presetIndex,
  };
}

/** EQ（FFE + 信道 + CTLE/DFE）模型；previewPhase 可预览任一均衡阶段。 */
export function eqModel(s, previewPhase = null) {
  const curPhase = Math.min(3, s.eq.phase);
  const view = eqView(s, previewPhase);
  const eq = view.eq;
  const met = view.metrics;
  const sView = { ...s, eq, metrics: met };
  const eyes = s.presetEyes || [];

  const rows = EQ_PRESETS.map((p, i) => {
    const eye = eyes[i] ?? 0;
    const active = i === view.presetIndex;
    const best = i === s.bestPreset;
    return `<tr class="${active ? 'row-active' : ''}">
      <td>${p.name}${best ? ' <span class="tag-best">最佳</span>' : ''}</td>
      <td>${n2(p.pre)}</td>
      <td>${n2(p.cursor)}</td>
      <td>${n2(p.post)}</td>
      <td><span class="bar"><i style="width:${Math.round(eye * 100)}%"></i></span>${pct(eye)}</td>
    </tr>`;
  }).join('');

  const phases = ['Phase 0 · 预设扫描', 'Phase 1 · FS/LF', 'Phase 2 · pre-cursor', 'Phase 3 · post-cursor'];
  const steps = phases.map((t, i) => {
    const cls = i === view.phase ? ' active' : i < view.phase ? ' done' : '';
    return `<button type="button" class="model-step clickable${cls}" data-eq-phase="${i}"
      title="预览 ${t}">${t}</button>`;
  }).join('');

  const stageBar = `<div class="model-stage-bar">
    <div class="model-steps">${steps}</div>
    <div class="model-preview">${view.fromSim
    ? `当前仿真阶段：<b>Phase ${curPhase}</b> · 点击上方阶段可预览，运行时会自动跟随`
    : `预览阶段：<b>Phase ${view.phase}</b>（当前仿真：Phase ${curPhase}）
       <button type="button" class="model-reset" data-eq-reset>回到仿真状态</button>`}
    </div>
  </div>`;

  const preRes = s.channel.preIsi * Math.max(0, 1 - eq.pre / 0.35) * (1 - s.rxEq.eff);
  const postRes = s.channel.postIsi * Math.max(0, 1 - eq.post / 0.45) * (1 - s.rxEq.eff);

  return `<div class="model-head">
      <span class="model-badge">PHY · TX/RX EQ</span>
      ${rateTag(s)} · 信道损耗 ${s.channel.lossDb} dB
    </div>

    ${stageBar}

    ${sect('架构', '信号逐级处理 · 点击方块 / 连线查看解析')}
    ${eqArch(sView, view.phase)}

    ${sect('逐级运算')}
    ${modelTable([
    ['x[n]', '输入符号 x ∈ {−1, +1}', '1.00'],
    ['y[n]', 'c₋₁x[n+1] + c₀x[n] + c₁x[n−1]', `${n2(eq.pre)} / ${n2(eq.cursor)} / ${n2(eq.post)}`],
    ['r[n]', 'α₋₁x[n+1] + x[n] + α₁x[n−1]', `主 1.00，回声 ${n2(s.channel.preIsi)} / ${n2(s.channel.postIsi)}`],
    ['z[n]', '(1+η)·r[n] − Σ dₖ·ŝ[n−k]', `残余 ${pct(preRes)} / ${pct(postRes)}`],
    ['E', '1 − 残余 − 0.3(1−c₀)', `${pct(met.eyeOpening)} · COM ${n1(met.comDb)} dB`],
  ])}

    ${sect('建模假设')}
    <p class="model-assume">信道用 3 抽头（pre / main / post）线性近似；FFE 与 DFE 按线性叠加抵消 ISI；
      COM / 眼图为教学估算，用于展示趋势，不等同于规范中的完整 COM 算法。</p>

    ${sect('数学公式', '代入当前参数')}
    ${formula([
    'TX FFE：y[n] = c₋₁·x[n+1] + c₀·x[n] + c₁·x[n−1]，且 c₋₁ + c₀ + c₁ = 1',
    '信道：h[n] = α₋₁·δ[n+1] + δ[n] + α₁·δ[n−1]',
    '接收：z[n] = (1 + G_CTLE)·y_eq[n] − Σₖ dₖ·ŝ[n−k]（CTLE + DFE）',
    '眼开度：E = 1 − (α₋₁(1−c₋₁/0.35) + α₁(1−c₁/0.45))·(1−η) − 0.3·(1−c₀)',
    'COM = 20·lg(E) + 10 + G_FEC − P_CDR',
  ], `η = G_CTLE/20 + 0.05·N_DFE = ${n2(s.rxEq.eff)}；
     代入 c₋₁=${n2(eq.pre)}, c₀=${n2(eq.cursor)}, c₁=${n2(eq.post)}，α₋₁=${n2(s.channel.preIsi)}, α₁=${n2(s.channel.postIsi)}；
     得 E = ${n2(met.eyeOpening)}，COM = ${n1(met.comDb)} dB（阈值 3.0 dB）。`)}

    ${sect('动态演示', '回声随抽头收敛被逐步抵消 · 随阶段自动切换')}
    ${demo(eqDemo(sView, view.phase), `蓝色为信道原始回声，实心为均衡后的残余（pre ${pct(preRes)} / post ${pct(postRes)}）；右侧眼开度 ${pct(met.eyeOpening)}。`, [
    '<i class="sw blue"></i>蓝色柱＝信道产生的 pre / post 回声；实心柱＝均衡后的<b>残差</b>（残余 ISI 占原始回声的比例）。',
    `以 pre 为例，残差 ${pct(preRes)} 表示该方向 ISI 已被抵消 ${pct(1 - preRes / Math.max(1e-6, s.channel.preIsi))}；残差越小，眼开度与判决余量越大。`,
    `残差无法完全为 0：受 FFE 抽头精度、CTLE 增益与 DFE 抽头数限制；当前 <b>E=${pct(met.eyeOpening)}</b>、<b>COM=${n1(met.comDb)} dB</b>。`,
    '柱内虚线＝当前阶段残差边界；P0–P3 的 pre/post 残差数值见上方图例。',
  ], eqPhaseResiduals(s).map((r) => {
    const active = r.i === view.phase;
    return `<span class="lg-item${active ? ' active' : ''}"><i class="sw" style="background:${PHASE_COLORS[r.i]}"></i>P${r.i} ${r.preset} · pre ${pct(r.pre)} / post ${pct(r.post)}</span>`;
  }).join(''))}

    <div class="table-scroll" style="margin-top:6px">
      <table class="compare model-table">
        <thead><tr><th>预设</th><th>pre</th><th>cursor</th><th>post</th><th>均衡后眼开度</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <p class="hint">P0–P10 为 PCIe Gen3 归一化 3 抽头预设。Phase 0 扫描全部预设取初值，
      Phase 1 调 FS/LF，Phase 2/3 分别调整 pre-cursor 与 post-cursor，最终收敛到最佳预设。</p>`;
}

/** CDR（时钟数据恢复）锁定过程模型；preview 可预览任一锁定阶段。 */
export function cdrModel(s, preview = null) {
  const order = ['UNLOCKED', 'FREQ_LOCK', 'PHASE_LOCK', 'BIT_LOCK'];
  const simState = s.cdr.state;
  const simIdx = Math.max(0, order.indexOf(simState));
  const shown = preview || simState;
  const idx = Math.max(0, order.indexOf(shown));
  const useSim = !preview || preview === simState;
  const v = useSim
    ? {
      ppm: s.cdr.freqErrorPpm,
      phase: s.cdr.phaseErrorDeg,
      penalty: s.cdrPenaltyDb,
      eye: [0.25, 0.45, 0.7, 1][simIdx],
    }
    : CDR_STAGE[preview];
  const ts = (v.phase / 360) * s.metrics.uiPs;

  const steps = order.map((st, i) => {
    const cls = i === idx ? ' active' : i < idx ? ' done' : '';
    return `<button type="button" class="model-step clickable${cls}" data-cdr-stage="${st}"
      title="预览 ${cdrText(st)}">${i + 1} · ${cdrText(st)}</button>`;
  }).join('');

  const note = `<div class="model-preview">${preview && preview !== simState
    ? `预览阶段：<b>${cdrText(shown)}</b>（当前仿真：${cdrText(simState)}）
       <button type="button" class="model-reset" data-cdr-reset>回到仿真状态</button>`
    : `当前仿真状态：<b>${cdrText(simState)}</b> · 点击上方阶段可预览对应锁定过程`}
  </div>`;

  const stageBar = `<div class="model-stage-bar">
    <div class="model-steps">${steps}</div>
    ${note}
  </div>`;

  return `<div class="model-head">
      <span class="model-badge">PHY · CDR</span>
      ${rateTag(s)} · UI ${s.metrics.uiPs.toFixed(0)} ps
    </div>

    ${stageBar}

    ${sect('架构', '相位闭环 · 点击方块 / 连线查看解析')}
    ${cdrArch(s, v, shown)}

    ${sect('逐级运算')}
    ${modelTable([
    ['PD', 'φ_e = K_d·(φ_in − φ_out)', `${v.phase}°`],
    ['LF', 'K_p·φ_e + K_i·∫φ_e dt', `${v.ppm} ppm`],
    ['VCO', 'f = f₀ + K_v·φ_c', cdrText(shown)],
    ['采样', 't_s = (φ_e/360°)·UI', `${n2(ts)} ps（UI ${n1(s.metrics.uiPs)} ps）`],
    ['判决', 'F = f(state)，P_CDR = g(F)', `${pct(v.eye)} · −${n1(v.penalty)} dB`],
  ])}

    ${sect('建模假设')}
    <p class="model-assume">CDR 简化为二阶环路：鉴相器输出相位误差 φ_e，环路滤波（比例 + 积分）驱动 VCO；
      频率牵引范围按 ±300 ppm 近似，SSC 作为额外周期频偏叠加。</p>

    ${sect('数学公式', '代入当前参数')}
    ${formula([
    '频偏：Δf = (f_TX − f_RX) / f_TX × 10⁶  (ppm)',
    '环路：f_VCO = N·f_REF + K_p·φ_e + K_i·∫φ_e dt',
    '采样相位：t_s = (φ_e / 360°)·UI',
    '眼因子：F = 1.00 / 0.70 / 0.45 / 0.25（BIT / PHASE / FREQ / UNLOCK）',
    'CDR 惩罚：P_CDR = 0 / 2 / 4 / 6 dB（与 F 对应）',
  ], `当前 φ_e = ${v.phase}°，UI = ${n1(s.metrics.uiPs)} ps → t_s = ${n2(ts)} ps；
      Δf = ${v.ppm} ppm（牵引范围 ±300 ppm），F = ${n2(v.eye)}，P_CDR = ${v.penalty} dB。`)}

    ${sect('动态演示', '采样点滑向眼心，恢复时钟与数据对齐')}
    ${demo(cdrDemo(s, v), `黄色竖线为采样相位，从眼图边缘逐步滑向眼心；下方恢复时钟相对数据边沿的偏移收敛到 0。`, [
    '<i class="sw amber"></i>黄色竖线＝采样相位；黄色圆点＝判决采样点（PAM4 时为上/中/下三个眼）。',
    '恢复时钟相对数据边沿的偏移收敛到 0，表示相位锁定；竖线停在眼心即最佳采样位置。',
    `当前 <b>φ_e=${v.phase}°</b> → <b>t_s=${n2(ts)} ps</b>，眼因子 <b>F=${pct(v.eye)}</b>，CDR 惩罚 −${v.penalty} dB。`,
  ])}

    <p class="hint">锁定顺序：频率锁定（匹配发送端比特速率）→ 相位锁定（采样点对准眼心）→ 位锁定（连续无滑动）。
      未锁定时眼高/眼宽按 25% / 45% / 70% / 100% 衰减，并计入 COM 惩罚。SSC 使频偏周期变化，CDR 环路带宽需覆盖。</p>`;
}

/** REF CLK / PLL 时钟模型。 */
const REFCLK_ARCH = [
  ['Common Clock（CC）', 'RC 与 EP 共用同一个 100 MHz 源', 'SSC 同源直接传递', '服务器插槽、背板'],
  ['Independent Refclk（IR）', '两端各用本地 100 MHz 源', '通常不展频；两端 ppm 独立', 'Riser、双端口设备'],
  ['SRIS', '独立参考时钟 + 独立展频', '接收端 CDR 必须跟踪 ±ppm 与 30 kHz SSC', '线缆、存储、远端设备'],
];

const REPEATER_MECH = [
  ['输入', 'PHY 的 100 MHz 差分 REFCLK（HCSL 电平）', '先到片内 repeater，再分给 4 个 macro'],
  ['零延迟', 'PLL 反馈取自输出，使 4 路输出边沿对齐输入', '不是普通 buffer；环路内相位误差趋近 0'],
  ['扇出', '1 → 4 份，分别送到 x4 PMA macro 0–3', '每份驱动 macro 本地 PLL / 时钟树'],
  ['SSC', 'PLL 跟踪输入的 30 kHz 三角调制', '不能把 SSC 滤掉，否则 macro 内 CDR 失锁'],
  ['抖动', 'repeater 附加 jitter 计入 REFCLK 总预算', 'J_total² = J_src² + J_rep² + J_spine²'],
  ['macro skew', '4 个 macro 的到达时刻要匹配', 'skew 会直接变成 lane 间采样偏移'],
  ['边界', '只复制时钟，不恢复数据', '不能替代 Retimer，也不参与 LTSSM'],
  ['布局', '片内时钟 spine 等长、屏蔽、少分支', '与 R_EXT / 电源噪声隔离'],
];

const REF_MUX = [
  ['ref_pad', '外部 PCB / 连接器进来的 100 MHz 差分', 'CC 与板级 STAR 分配的首选输入'],
  ['ref_alt0 / ref_alt1', '片内其它 PHY 或时钟源送来的参考', '用于 STAR on Die 与 Repeat Clock'],
  ['ref_repeat', '把选定的参考再驱动出去给下一级', '只能接下一级 alt0 或 alt1，二选一'],
  ['refa / refb MUX', '为 MPLL A / B 选择参考源', '双 PLL 可独立选源与频点'],
  ['MPLL A / B', '把 100 MHz 倍频到链路速率', 'direct 模式直接供 lane 使用'],
  ['RPLL（per-lane）', '在 lane 内再倍频 / 调相', 'cascaded 模式使用'],
  ['bypass', '旁路 RPLL，直接用 MPLL 输出', '抖动与功耗的取舍'],
];

const REF_DIST = [
  ['STAR on PCB', '板上 OSC 星型连到各 PHY 的 ref_pad', '走线长、skew 大，成本低'],
  ['STAR on PKG', 'OSC 经封装星型分配到各 PHY', '走线短、skew 较小'],
  ['STAR on Die', 'OSC 进 die 后经 buffer 再分给各 PHY', '片内 skew 最小，需要额外 buffer'],
  ['Repeat Clock', 'PHY0 收 ref_pad，再用 ref_repeat 送 PHY1 的 alt1', '菊花链逐级附加 jitter，只能接 alt0 / alt1 之一'],
];

/** PHY 参考时钟输入选择与 direct / cascaded PLL 拓扑（Figure 9-2 简化）。 */
function phyRefMuxSvg() {
  const box = (x, y, w, h, title, sub, color, key) => `<g class="arch-link"${key ? ` data-arch="${key}" role="button" tabindex="0"` : ''}>
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="5" fill="#0c1729" stroke="${color}"/>
    <text class="blk-title" x="${x + w / 2}" y="${y + 18}" text-anchor="middle" style="font-size:10px">${title}</text>
    ${sub ? `<text class="blk-expr" x="${x + w / 2}" y="${y + 31}" text-anchor="middle" style="fill:${color};font-size:8.5px">${sub}</text>` : ''}
  </g>`;
  return `<svg class="model-svg" viewBox="0 0 720 330" xmlns="http://www.w3.org/2000/svg">
    <rect x="8" y="18" width="704" height="296" rx="12" fill="rgba(56,189,248,0.03)"
      stroke="#2b4162" stroke-dasharray="6 4"/>
    <text class="arch-label" x="18" y="34" style="fill:#7b93b1">PHY macro</text>

    ${box(18, 56, 112, 32, 'ref_alt0', 'on-chip', '#38bdf8', 'ref-src')}
    ${box(18, 104, 112, 32, 'ref_pad', 'external', '#38bdf8', 'ref-pad')}
    ${box(18, 152, 112, 32, 'ref_alt1', 'on-chip', '#38bdf8', 'ref-alt1')}
    <line x1="130" y1="72" x2="152" y2="72" stroke="#38bdf8" stroke-width="1.2"/>
    <line x1="130" y1="120" x2="152" y2="120" stroke="#38bdf8" stroke-width="1.2"/>
    <line x1="130" y1="168" x2="152" y2="168" stroke="#38bdf8" stroke-width="1.2"/>
    <line x1="152" y1="72" x2="152" y2="230" stroke="#38bdf8" stroke-width="1.2"/>

    ${box(164, 60, 76, 34, 'MUX A', 'refa_clk_sel', '#a78bfa', 'ref-mux')}
    ${box(164, 206, 76, 34, 'MUX B', 'refb_clk_sel', '#a78bfa')}
    <line x1="152" y1="77" x2="160" y2="77" stroke="#a78bfa" stroke-width="1.2"/>
    <line x1="152" y1="223" x2="160" y2="223" stroke="#a78bfa" stroke-width="1.2"/>

    ${box(264, 52, 104, 46, 'MPLL A', 'direct / cascaded', '#fbbf24', 'ref-mpll')}
    ${box(264, 198, 104, 46, 'MPLL B', 'direct / cascaded', '#fbbf24')}
    <line x1="240" y1="77" x2="260" y2="77" stroke="#a78bfa" stroke-width="1.2"/>
    <line x1="240" y1="223" x2="260" y2="223" stroke="#a78bfa" stroke-width="1.2"/>

    <rect x="392" y="44" width="286" height="212" rx="10" fill="rgba(52,211,153,0.04)"
      stroke="#2b4162" stroke-dasharray="5 4"/>
    <text class="arch-label" x="402" y="60" style="fill:#7b93b1">Per-lane module</text>

    ${box(404, 86, 62, 38, '4:1 MUX', 'rpll_refsel', '#34d399', 'ref-lanemux')}
    ${box(484, 86, 62, 38, 'RPLL', 'cascaded', '#34d399', 'ref-rpll')}
    ${box(564, 86, 60, 38, 'Bypass', 'tx_rpll_bypass', '#34d399')}
    <line x1="368" y1="75" x2="386" y2="75" stroke="#fbbf24" stroke-width="1.2"/>
    <line x1="386" y1="75" x2="386" y2="105" stroke="#fbbf24" stroke-width="1.2"/>
    <line x1="386" y1="105" x2="400" y2="105" stroke="#fbbf24" stroke-width="1.2"/>
    <polygon points="404,105 396,101 396,109" fill="#fbbf24"/>
    <line x1="368" y1="221" x2="386" y2="221" stroke="#fbbf24" stroke-width="1.2"/>
    <line x1="386" y1="221" x2="386" y2="105" stroke="#fbbf24" stroke-width="1.2"/>
    <line x1="466" y1="105" x2="480" y2="105" stroke="#34d399" stroke-width="1.2"/>
    <line x1="546" y1="105" x2="560" y2="105" stroke="#34d399" stroke-width="1.2"/>
    <line x1="624" y1="105" x2="670" y2="105" stroke="#34d399" stroke-width="1.2"/>
    <polygon points="674,105 666,101 666,109" fill="#34d399"/>
    <text class="arch-label" x="672" y="140" text-anchor="end" style="fill:#34d399">TX 高速时钟</text>

    ${box(164, 254, 76, 32, 'Repeat MUX', 'ref_repeat_clk_sel', '#fbbf24', 'ref-repeat')}
    <line x1="152" y1="168" x2="152" y2="270" stroke="#38bdf8" stroke-width="1.2"/>
    <line x1="152" y1="270" x2="160" y2="270" stroke="#fbbf24" stroke-width="1.2"/>
    <line x1="240" y1="270" x2="660" y2="270" stroke="#fbbf24" stroke-width="1.2"/>
    <polygon points="664,270 656,266 656,274" fill="#fbbf24"/>
    <text class="arch-label" x="470" y="288" text-anchor="middle" style="fill:#fbbf24">ref_repeat 到下一级 PHY（alt0 / alt1 二选一）</text>

    <text class="arch-note" x="18" y="312">三个参考输入先经过 MUX 分给 MPLL A / B；lane 内再用 RPLL 或 bypass 生成 TX 高速时钟。</text>
  </svg>`;
}

/** 板级参考时钟分配：STAR on PCB / PKG / Die 与 Repeat Clock（Figure 9-7 简化）。 */
function refDistSvg() {
  const panel = (x, y, title, mode) => {
    const osc = mode === 'die'
      ? `<rect x="${x + 10}" y="${y + 52}" width="58" height="28" rx="4" fill="#0c1729" stroke="#38bdf8"/>
         <text class="blk-expr" x="${x + 39}" y="${y + 70}" text-anchor="middle" style="font-size:8.5px">OSC</text>
         <rect x="${x + 78}" y="${y + 44}" width="36" height="44" rx="4" fill="#0c1729" stroke="#94a3b8"/>
         <text class="blk-expr" x="${x + 96}" y="${y + 68}" text-anchor="middle" style="font-size:8.5px">BUF</text>`
      : `<rect x="${x + 10}" y="${y + 52}" width="58" height="28" rx="4" fill="#0c1729" stroke="#38bdf8"/>
         <text class="blk-expr" x="${x + 39}" y="${y + 70}" text-anchor="middle" style="font-size:8.5px">OSC</text>`;
    const phy0y = y + 36;
    const phy1y = mode === 'repeat' ? y + 100 : y + 88;
    const phy = (px, py, label) => `<rect x="${px}" y="${py}" width="92" height="26" rx="4" fill="#0c1729" stroke="#34d399"/>
      <text class="blk-expr" x="${px + 46}" y="${py + 17}" text-anchor="middle" style="font-size:8.5px">${label}</text>`;
    return `<g>
      <rect x="${x}" y="${y}" width="338" height="140" rx="8" fill="rgba(56,189,248,0.03)" stroke="#2b4162"/>
      <text class="arch-label" x="${x + 12}" y="${y + 18}" style="fill:#7b93b1">${title}</text>
      ${osc}
      ${phy(x + 214, phy0y, 'PHY 0')}
      ${phy(x + 214, phy1y, 'PHY 1')}
      <line x1="${x + 68}" y1="${y + 66}" x2="${x + 150}" y2="${y + 66}" stroke="#38bdf8" stroke-width="1.1"/>
      <line x1="${x + 150}" y1="${y + 66}" x2="${x + 150}" y2="${phy0y + 13}" stroke="#38bdf8" stroke-width="1.1"/>
      <line x1="${x + 150}" y1="${phy0y + 13}" x2="${x + 210}" y2="${phy0y + 13}" stroke="#38bdf8" stroke-width="1.1"/>
      ${mode === 'repeat'
        ? `<line x1="${x + 306}" y1="${phy0y + 26}" x2="${x + 306}" y2="${phy1y - 4}" stroke="#fbbf24" stroke-width="1.2"/>
           <polygon points="${x + 306},${phy1y} ${x + 302},${phy1y - 8} ${x + 310},${phy1y - 8}" fill="#fbbf24"/>
           <text class="arch-label" x="${x + 298}" y="${y + 82}" text-anchor="end" style="fill:#fbbf24;font-size:8.5px">ref_repeat</text>`
        : `<line x1="${x + 150}" y1="${y + 66}" x2="${x + 150}" y2="${phy1y + 13}" stroke="#38bdf8" stroke-width="1.1"/>
           <line x1="${x + 150}" y1="${phy1y + 13}" x2="${x + 210}" y2="${phy1y + 13}" stroke="#38bdf8" stroke-width="1.1"/>`}
    </g>`;
  };
  return `<svg class="model-svg" viewBox="0 0 720 330" xmlns="http://www.w3.org/2000/svg">
    ${panel(12, 10, 'STAR on PCB', 'pcb')}
    ${panel(370, 10, 'STAR on PKG', 'pkg')}
    ${panel(12, 168, 'STAR on Die', 'die')}
    ${panel(370, 168, 'Repeat Clock', 'repeat')}
    <text class="arch-note" x="12" y="322">STAR 让各 PHY 拿到同源副本；Repeat 是菊花链，逐级附加 jitter，且下一级只能接 alt0 / alt1 之一。</text>
  </svg>`;
}

const REFRES_BG = [
  ['R_EXT 作用', '产生基准电流 / 阻抗，不直接参与数据路径；精度按比例传到驱动与端接'],
  ['共享方式', '外部 100 Ω 参考电阻全 PHY 只放 1 只，4 个 x4 PMA macro 共用'],
  ['x16 结构', '4 个 x4 PMA macro，每个 macro 含 4 条 TX + 4 条 RX lane'],
  ['校准粒度', '每 macro 有本地 replica 与码值；coarse 在 macro 内共用，fine 可逐 lane'],
  ['校准时机', '上电后、链路训练前；温度 / 电压漂移后在空闲窗口重校准'],
  ['失效表现', '开路 / 短路让码值顶到边界 → 摆幅或端接错误 → 训练失败'],
];

const REFRES_METHODS = [
  ['偏置电流校准（REFRES）', '共享 100 Ω → I_REF，调 TX 驱动电流 DAC', '摆幅精度', '1% 电阻 → 约 1% 电流误差'],
  ['端接阻抗校准（RCOMP）', 'replica 端接与共享 100 Ω 比较，调电阻阵列', '回波 / 阻抗', '差分目标 100 Ω'],
  ['逐 macro 校准', '每个 macro 独立 replica，抵消局部 PVT', 'macro 间差异', '共享同一只 100 Ω，独立码值'],
  ['逐 lane 微调', 'per-lane offset / duty / 1-tap 微调', 'lane 间失配', '粗码共享，细码独立'],
  ['背景校准', '空闲窗口周期重校准，或温度触发', 'PVT 漂移', 'L0 中冻结码值'],
  ['数字接口', 'cal start / done / error、码值回读、override', '可测试性', '寄存器 / APB'],
];

const REFRES_SEQ = [
  ['1. 上电', '等 bandgap 与共享 100 Ω 稳定，释放 REFRES', '所有 macro 保持 squelch'],
  ['2. 基准', 'I_REF 分发到 4 个 macro 的 replica', '全 PHY 共用 1 只 100 Ω'],
  ['3. TX 校准', '宏 n 的 4 条 lane 依次调驱动码', 'coarse 共用，fine 每 lane'],
  ['4. RX 校准', '宏 n 调端接阵列到 100 Ω 差分', '以共享 100 Ω 为基准'],
  ['5. 汇总', '码值写入 macro / lane 寄存器并回读', 'done / error 状态'],
  ['6. 运行', '进入训练；空闲窗口重校准', 'L0 中冻结码值'],
];

const REFRES_RULES = [
  ['REFRES ≠ REFCLK', 'REFRES 是校准引脚，REFCLK 是 100 MHz 时钟；两者不能混用'],
  ['共享 100 Ω', '全 PHY 共用 1 只外部 100 Ω（1% 或更好）；不要每个 macro 各放一只'],
  ['电阻精度', '误差是 4 个 macro 的共模项；直接按比例传到驱动电流 / 端接阻抗'],
  ['布局', '靠近引脚、短线、少过孔；需要 Kelvin 采样时按 PHY 指南处理'],
  ['校准范围', '码值有上下限；100 Ω 开路 / 短路会让码值顶到边界并报错'],
  ['校准时机', '链路训练前完成；L0 中只在平台允许的空闲窗口重校准'],
];

/** Reference Clock Repeater：x16 SerDes 内 4 个 x4 PMA macro 的时钟传递。 */
function refRepeaterSvg() {
  const out = [72, 122, 172, 222];
  const box = (x, y, w, h, title, sub, color, key) => `<g class="arch-link"${key ? ` data-arch="${key}" role="button" tabindex="0"` : ''}>
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="6" fill="#0c1729" stroke="${color}"/>
    <text class="blk-title" x="${x + w / 2}" y="${y + 20}" text-anchor="middle">${title}</text>
    <text class="blk-expr" x="${x + w / 2}" y="${y + 35}" text-anchor="middle" style="fill:${color}">${sub}</text>
  </g>`;
  return `<svg class="model-svg" viewBox="0 0 720 280" xmlns="http://www.w3.org/2000/svg">
    <rect x="150" y="44" width="240" height="180" rx="12" fill="rgba(56,189,248,0.04)"
      stroke="#2b4162" stroke-dasharray="6 4"/>
    <text class="arch-label" x="162" y="60" style="fill:#7b93b1">片内零延迟缓冲（ZDB）</text>

    ${box(12, 108, 116, 46, 'REFCLK 100 MHz', '差分 / HCSL', '#38bdf8', 'ref-src')}
    <line x1="128" y1="131" x2="160" y2="131" stroke="#38bdf8" stroke-width="1.4"/>
    <polygon points="164,131 156,127 156,135" fill="#38bdf8"/>

    ${box(164, 84, 62, 40, 'PD', '鉴相', '#38bdf8', 'ref-pd')}
    ${box(240, 84, 52, 40, 'LF', '滤波', '#38bdf8')}
    ${box(306, 84, 62, 40, 'VCO', '100 MHz', '#38bdf8', 'ref-vco')}
    <line x1="226" y1="104" x2="236" y2="104" stroke="#38bdf8" stroke-width="1.3"/>
    <line x1="292" y1="104" x2="302" y2="104" stroke="#38bdf8" stroke-width="1.3"/>
    <line x1="368" y1="104" x2="386" y2="104" stroke="#38bdf8" stroke-width="1.3"/>

    <rect x="386" y="56" width="16" height="180" rx="4" fill="#0c1729" stroke="#fbbf24"/>
    <text class="arch-label" x="394" y="48" text-anchor="middle" style="fill:#fbbf24">1 → 4</text>

    <path d="M386,210 H195 V128" fill="none" stroke="#a78bfa" stroke-width="1.3" stroke-dasharray="5 4"/>
    <polygon points="195,124 191,132 199,132" fill="#a78bfa"/>
    <text class="arch-label" x="250" y="204" style="fill:#a78bfa">反馈：4 路输出对齐输入 → 零延迟</text>

    ${out.map((y, i) => `<line x1="402" y1="${y}" x2="496" y2="${y}" stroke="#22d3ee" stroke-width="1.3"/>
      <polygon points="500,${y} 492,${y - 3.5} 492,${y + 3.5}" fill="#22d3ee"/>
      ${box(500, y - 20, 208, 40, `PMA Macro ${i} · x4`, '本地 PLL → 4 lane', '#22d3ee', i === 0 ? 'ref-fanout' : null)}`).join('')}

    <text class="arch-note" x="10" y="248">x16 SerDes = 4 × x4 PMA macro；repeater 把同一 100 MHz 参考送到 4 个 macro 的本地 PLL。</text>
    <text class="arch-note" x="10" y="266">SSC 必须被跟踪；附加 jitter 与 macro 间 skew 都计入 REFCLK 预算；它不是 Retimer。</text>
  </svg>`;
}

/** 参考电阻与校准：R_EXT → 参考电流 → 码值 → 驱动 / 端接。 */
function refCalibSvg() {
  const box = (x, y, w, h, title, sub, color, key) => `<g class="arch-link"${key ? ` data-arch="${key}" role="button" tabindex="0"` : ''}>
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="6" fill="#0c1729" stroke="${color}"/>
    <text class="blk-title" x="${x + w / 2}" y="${y + 20}" text-anchor="middle">${title}</text>
    <text class="blk-expr" x="${x + w / 2}" y="${y + 36}" text-anchor="middle" style="fill:${color}">${sub}</text>
  </g>`;
  return `<svg class="model-svg" viewBox="0 0 720 240" xmlns="http://www.w3.org/2000/svg">
    ${box(12, 74, 100, 50, 'Bandgap', 'V_REF', '#38bdf8')}
    ${box(128, 74, 92, 50, 'R_EXT · 100 Ω', '1% · 共享', '#fbbf24', 'ref-res')}
    ${box(248, 66, 94, 66, 'Current Mirror', 'I_REF → I_CAL', '#38bdf8')}
    ${box(366, 66, 94, 66, 'Replica 阵列', '驱动 / 端接', '#34d399')}
    ${box(484, 66, 96, 66, '比较器 + SAR', '逐次逼近', '#a78bfa', 'ref-cal')}
    ${box(604, 66, 104, 66, '校准码', 'TX / RX', '#34d399', 'ref-apply')}

    <line x1="112" y1="99" x2="124" y2="99" stroke="#38bdf8" stroke-width="1.3"/>
    <polygon points="128,99 120,95 120,103" fill="#38bdf8"/>
    <line x1="220" y1="99" x2="244" y2="99" stroke="#fbbf24" stroke-width="1.3"/>
    <polygon points="248,99 240,95 240,103" fill="#fbbf24"/>
    <line x1="342" y1="99" x2="362" y2="99" stroke="#38bdf8" stroke-width="1.3"/>
    <polygon points="366,99 358,95 358,103" fill="#38bdf8"/>
    <line x1="460" y1="99" x2="480" y2="99" stroke="#34d399" stroke-width="1.3"/>
    <polygon points="484,99 476,95 476,103" fill="#34d399"/>
    <line x1="580" y1="99" x2="600" y2="99" stroke="#a78bfa" stroke-width="1.3"/>
    <polygon points="604,99 596,95 596,103" fill="#a78bfa"/>

    <path d="M532,132 V164 H413 V136" fill="none" stroke="#a78bfa" stroke-width="1.3" stroke-dasharray="5 4"/>
    <polygon points="413,132 409,140 417,140" fill="#a78bfa"/>
    <text class="arch-label" x="440" y="180" text-anchor="middle" style="fill:#a78bfa">比较结果 → 调整码值，直到 replica 与参考一致</text>

    <text class="arch-note" x="10" y="208">共享 100 Ω 的精度与布局直接决定驱动电流 / 端接阻抗误差；开路或短路会让校准码顶到边界。</text>
    <text class="arch-note" x="10" y="226">校准在链路训练前完成；L0 数据流中重校准可能产生毛刺，应放在平台允许的空闲窗口。</text>
  </svg>`;
}

export function pllModel(s) {
  const nVal = s.rateGts / (s.refClk.freqMHz / 1000);
  return `<div class="model-head">
      <span class="model-badge">PHY · REF CLK / PLL</span>
      ${rateTag(s)}
    </div>

    ${sect('架构', '带 ÷N 反馈的锁频环 · 点击方块 / 连线查看解析')}
    ${pllArch(s)}

    ${sect('逐级运算')}
    ${modelTable([
    ['PD', 'φ_e = φ_ref − φ_fb', 'φ_e → 0（锁定）'],
    ['LF', 'K_p + K_i / s', '环路带宽 / 锁定时间'],
    ['VCO', 'f_vco = N·f_ref', `${n1(s.pll.freqGHz)} GHz`],
    ['÷N', 'f_fb = f_vco / N', `N = ${nVal.toFixed(0)}`],
    ['输出', 'UI = 1/f_rate，J_r = t_j/UI', `${n1(s.metrics.uiPs)} ps · ${((s.pll.jitterPs / s.metrics.uiPs) * 100).toFixed(2)}%`],
  ])}

    ${sect('建模假设')}
    <p class="model-assume">PLL 视为理想倍频器 + 相位噪声：输出频率严格为 N×REF，附加 jitter 以固定 RMS 值近似；
      REF 频偏与 SSC 直接传递到 VCO，由 CDR 跟踪。</p>

    ${sect('数学公式', '代入当前参数')}
    ${formula([
    '倍频：f_VCO = N · f_REF，N = f_rate / f_REF',
    'UI：UI = 1 / f_rate',
    'jitter 占比：J_r = t_jitter / UI',
    'SSC：Δf(t) = −(d/2)·(1 − cos(2π·f_m·t))，d = 5000 ppm，f_m = 30 kHz',
  ], `N = ${s.rateGts} / 0.1 = ${nVal.toFixed(0)}；UI = ${n1(s.metrics.uiPs)} ps；
     J_r = ${s.pll.jitterPs} / ${n1(s.metrics.uiPs)} = ${((s.pll.jitterPs / s.metrics.uiPs) * 100).toFixed(2)}%；
     SSC 峰值频偏约 −5000 ppm（三角/余弦近似）。`)}

    ${sect('动态演示', 'REF 边沿与 VCO 边沿对齐，红色叠加波形为 jitter 示意')}
    ${demo(pllDemo(s), `REF ${s.refClk.freqMHz} MHz 经 ×${nVal.toFixed(0)} 倍频得到 ${n1(s.pll.freqGHz)} GHz；
      红色叠加波形为 jitter ${s.pll.jitterPs} ps 的放大示意，边沿对齐表示已锁定。`, [
    '<i class="sw blue"></i>蓝色＝REF 时钟；<i class="sw amber"></i>黄色＝VCO 倍频时钟；<i class="sw red"></i>红色＝jitter 抖动（放大约 40×）。',
    '<i class="sw dash"></i>灰虚线＝理想边沿；红色竖线在实际边沿附近往复，偏移幅度对应 jitter。',
    `示波器网格与扫描线为示意；水平刻度 <b>${(s.metrics.uiPs * 4).toFixed(0)} ps/div</b>（4 UI/格）。`,
    `当前 <b>jitter/UI=${((s.pll.jitterPs / s.metrics.uiPs) * 100).toFixed(2)}%</b>，PLL <b>${s.pll.locked ? '已锁定' : '未锁定'}</b>。`,
  ])}

    ${sect('参考时钟架构', 'CC 共源、IR 独立源、SRIS 独立展频；接收端 CDR 的跟踪范围不同')}
    ${stateTable(['架构', '时钟来源', 'SSC', '典型场景'], REFCLK_ARCH)}
    <p class="hint">PCIe 6.2 把参考时钟参数集中在 §8.6 Refclk Specifications（部分版本编号为 §8.5）；中继器与参考电阻属于实现细节，
      按 PHY / 板级设计指南展开，规范只约束最终到引脚的抖动、SSC 与电气参数。</p>

    ${sect('Reference Clock Repeater（x16 / 4 × x4 macro）', 'x16 SerDes 内 4 个 x4 PMA macro 各需 100 MHz 参考；repeater 负责对齐、扇出与 SSC 跟踪')}
    ${demo(refRepeaterSvg(), 'x16 = 4 × x4；repeater 在片内把 100 MHz 参考复制到 4 个 macro 的本地 PLL，反馈使 4 路输出对齐输入。', [
    '<i class="sw blue"></i>输入：PHY 引脚来的 100 MHz 差分参考，先到片内鉴相器 PD。',
    '<i class="sw amber"></i>输出：1 → 4 份，分别进入 macro 0–3 的本地 PLL / 时钟树。',
    '<i class="sw green"></i>反馈：4 路输出边沿对齐输入，等效延迟接近零，而不是简单 buffer。',
    'SSC 由 PLL 跟踪；附加 jitter 与 macro 间 skew 共同吃掉参考时钟预算。',
  ])}
    ${stateTable(['环节', '机制', '关键约束'], REPEATER_MECH)}
    <p class="hint">中继器不是 Retimer：它不参与 LTSSM，也不恢复数据。它解决的是 x16 SerDes 内部 4 个 x4 macro 的
      参考时钟传递与相位对齐，不是板级到 RP / EP 的时钟扇出；需要延长链路或纠正误码时应使用 Retimer。</p>

    ${sect('PHY 参考时钟输入与 PLL 拓扑', 'ref_alt0 / ref_pad / ref_alt1 三选一；MPLL A/B + per-lane RPLL 支持 direct / cascaded')}
    ${demo(phyRefMuxSvg(), 'ref_pad 与两个 on-chip 参考先进 MUX，再分给 MPLL A / B；lane 内用 RPLL 或 bypass 生成 TX 高速时钟，ref_repeat 可送下一级。', [
    '<i class="sw blue"></i>三个参考输入：ref_pad 来自外部，alt0 / alt1 来自片内。',
    '<i class="sw amber"></i>MPLL A / B：可各自选源，direct 模式直接供 lane。',
    '<i class="sw green"></i>Per-lane：RPLL 再倍频 / 调相，或 bypass 直连 MPLL。',
    'ref_repeat 只能接下一级的 alt0 或 alt1，不能同时接两个。',
  ])}
    ${stateTable(['信号 / 模块', '作用', '约束'], REF_MUX)}

    ${sect('板级分配拓扑', 'STAR on PCB / PKG / Die 与 Repeat Clock；决定 skew、jitter 与布线成本')}
    ${demo(refDistSvg(), '四种拓扑都用同一组 PHY 参考引脚：STAR 是并行副本，Repeat 是菊花链；后者逐级累积 jitter。', [
    '<i class="sw blue"></i>STAR on PCB：OSC 在板上星型分配，成本低但走线长。',
    '<i class="sw green"></i>STAR on PKG / Die：分配点更靠近 PHY，skew 更小。',
    '<i class="sw amber"></i>Repeat Clock：PHY0 的 ref_repeat 送 PHY1，逐级附加 jitter。',
    '未使用的 alt 输入必须接地；ref_repeat 只能接 alt0 / alt1 之一。',
  ])}
    ${stateTable(['拓扑', '做法', '取舍'], REF_DIST)}

    <p class="hint">参考电阻（REFRES / RCOMP）与上电校准已拆分为独立模型「REF RES 电阻校准」，
      其中以 x16 SerDes = 4 × x4 PMA macro 为例说明共享参考、逐 macro / 逐 lane 校准与码值分发。</p>

    <p class="hint">REF CLK 为 100 MHz 差分时钟，PLL 倍频到串行比特时钟；jitter 占 UI 比例越大，采样余量越小。
      ±ppm 偏差与 SSC（0 ~ −5000 ppm 调制）由 CDR 跟踪，超出牵引范围会导致失锁。x16 内 4 个 macro 的时钟传递
      优先检查 repeater 附加抖动、macro 间 skew 与片内时钟 spine 失配；上电异常则先检查参考电阻与校准码。</p>`;
}

/** x16 SerDes = 4 × x4 PMA macro：共享 R_EXT，逐 macro 校准。 */
function refResArchSvg() {
  const box = (x, y, w, h, title, sub, color, key) => `<g class="arch-link"${key ? ` data-arch="${key}" role="button" tabindex="0"` : ''}>
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="6" fill="#0c1729" stroke="${color}"/>
    <text class="blk-title" x="${x + w / 2}" y="${y + 20}" text-anchor="middle">${title}</text>
    <text class="blk-expr" x="${x + w / 2}" y="${y + 35}" text-anchor="middle" style="fill:${color}">${sub}</text>
  </g>`;
  const macros = [0, 1, 2, 3];
  const mx = (i) => 14 + i * 170;
  return `<svg class="model-svg" viewBox="0 0 720 440" xmlns="http://www.w3.org/2000/svg">
    <text class="arch-note" x="10" y="18">x16 SerDes = 4 × x4 PMA macro；bandgap 与外部 100 Ω 参考电阻共享，4 个 macro 各自校准</text>

    ${box(16, 30, 96, 46, 'Bandgap', 'V_BG', '#38bdf8', 'ref-bg')}
    ${box(124, 30, 110, 46, 'R_EXT · 100 Ω', '1% · 全 PHY 共享', '#fbbf24', 'ref-res')}
    ${box(246, 30, 200, 46, '校准控制器', 'SAR + FSM + 码值分发', '#a78bfa', 'ref-cal')}
    ${box(458, 30, 150, 46, 'APB / 寄存器', 'start / done / error', '#94a3b8')}
    <text class="arch-label" x="179" y="88" text-anchor="middle" style="fill:#fbbf24">1 只电阻 / 4 个 macro</text>

    <line x1="112" y1="53" x2="120" y2="53" stroke="#38bdf8" stroke-width="1.3"/>
    <polygon points="124,53 116,49 116,57" fill="#38bdf8"/>
    <line x1="234" y1="53" x2="242" y2="53" stroke="#fbbf24" stroke-width="1.3"/>
    <polygon points="246,53 238,49 238,57" fill="#fbbf24"/>
    <line x1="446" y1="53" x2="454" y2="53" stroke="#a78bfa" stroke-width="1.3"/>
    <polygon points="458,53 450,49 450,57" fill="#a78bfa"/>

    <line x1="346" y1="76" x2="346" y2="112" stroke="#a78bfa" stroke-width="1.3"/>
    <line x1="94" y1="112" x2="604" y2="112" stroke="#a78bfa" stroke-width="1.3"/>
    <text class="arch-label" x="480" y="106" text-anchor="middle" style="fill:#a78bfa">共享 100 Ω 基准 + 码值总线</text>
    ${macros.map((i) => `<line x1="${mx(i) + 80}" y1="112" x2="${mx(i) + 80}" y2="128"
      stroke="#a78bfa" stroke-width="1.3"/>
      <polygon points="${mx(i) + 80},132 ${mx(i) + 76},124 ${mx(i) + 84},124" fill="#a78bfa"/>`).join('')}

    ${macros.map((i) => `<g class="arch-link" data-arch="ref-pma0" role="button" tabindex="0">
      <rect x="${mx(i)}" y="132" width="160" height="252" rx="10" fill="rgba(56,189,248,0.04)"
        stroke="#2b4162" stroke-dasharray="6 4"/>
      <text class="blk-title" x="${mx(i) + 80}" y="150" text-anchor="middle" style="font-size:10px">PMA Macro ${i} · x4</text>
      ${[0, 1, 2, 3].map((l) => `<g class="arch-link" data-arch="ref-lane" role="button" tabindex="0">
        <rect x="${mx(i) + 10}" y="${162 + l * 34}" width="140" height="26" rx="4" fill="#0c1729" stroke="#38bdf8"/>
        <text class="blk-expr" x="${mx(i) + 80}" y="${179 + l * 34}" text-anchor="middle">Lane ${l} · TX / RX</text>
      </g>`).join('')}
      ${box(mx(i) + 10, 304, 140, 40, 'Replica + 比较器', '本地码值 / 细调', '#34d399', 'ref-replica')}
    </g>`).join('')}

    <text class="arch-note" x="10" y="406">R_EXT 误差是 4 个 macro 的共模项；macro 之间与 lane 之间靠本地 replica、coarse / fine 码修正。</text>
    <text class="arch-note" x="10" y="424">校准期间保持 squelch；码值稳定并回读校验后再进入链路训练。</text>
  </svg>`;
}

/** 校准执行顺序：4 个 macro 依次（或并行）校准，再统一使能。 */
function refCalFlowSvg() {
  const boxes = [
    ['上电 / Bandgap', '#38bdf8'],
    ['Macro 0 校准', '#a78bfa'],
    ['Macro 1 校准', '#a78bfa'],
    ['Macro 2 校准', '#a78bfa'],
    ['Macro 3 校准', '#a78bfa'],
    ['写码 / 使能', '#34d399'],
  ];
  const w = 96;
  const gap = 14;
  let x = 22;
  const parts = boxes.map(([t, c], i) => {
    let out = `<rect x="${x}" y="48" width="${w}" height="46" rx="8" fill="#0c1729" stroke="${c}"/>
      <text class="blk-title" x="${x + w / 2}" y="75" text-anchor="middle" style="font-size:10px">${t}</text>`;
    if (i < boxes.length - 1) {
      out += `<line x1="${x + w}" y1="71" x2="${x + w + gap - 4}" y2="71" stroke="${c}" stroke-width="1.3"/>
        <polygon points="${x + w + gap},71 ${x + w + gap - 8},67 ${x + w + gap - 8},75" fill="${c}"/>`;
    }
    x += w + gap;
    return out;
  }).join('');
  return `<svg class="model-svg" viewBox="0 0 700 180" xmlns="http://www.w3.org/2000/svg">
    ${parts}
    <path d="M646,96 V130 H70 V98" fill="none" stroke="#fbbf24" stroke-width="1.2" stroke-dasharray="5 4"/>
    <polygon points="70,94 66,102 74,102" fill="#fbbf24"/>
    <text class="arch-label" x="350" y="146" text-anchor="middle" style="fill:#fbbf24">温度 / 电压漂移后在空闲窗口重校准（不是每条 TLP 都做）</text>
    <text class="arch-note" x="10" y="28">4 个 macro 可顺序校准，也可各自由本地引擎并行；共享 R_EXT，但 replica 与码值独立。</text>
    <text class="arch-note" x="10" y="170">每步完成后回读码值；error 置位时停止使能，避免用错误摆幅进入训练。</text>
  </svg>`;
}

/** REF RES 电阻校准：x16 SerDes / 4 × x4 PMA macro。 */
export function refResModel(ctx = {}) {
  const link = ctx.link || {};
  const gen = link.gen ?? 5;
  return `<div class="model-head">
      <span class="model-badge">PHY · REF RES / 电阻校准</span>
      Gen${gen} · x16 SerDes = 4 × x4 PMA macro · 点方块查看实现
    </div>

    ${sect('参考架构', '一颗 PHY 共享 1 只外部 100 Ω 参考电阻；4 个 x4 PMA macro 各自校准，基准与码值通过总线分发')}
    ${refResArchSvg()}

    ${sect('为什么需要参考电阻', '带隙电压很准，但驱动电流与端接阻抗会随 PVT 漂移；需要外部精密电阻做绝对基准')}
    ${stateTable(['主题', '说明'], REFRES_BG)}
    <p class="hint">外部 100 Ω 参考电阻全 PHY 只放 1 只，由 4 个 x4 macro 共用；它不直接参与数据路径，
      但设定的基准电流 / 阻抗会通过镜像与码值放大到每条 lane。因此这 1 只电阻的精度、布局与噪声会体现在
      全部 16 条 lane 的最终摆幅、端接与回波损耗上；100 Ω 的误差是共模项，macro / lane 差异再由本地 replica 吸收。</p>

    ${sect('校准实现方式', '偏置电流、端接阻抗、逐 macro、逐 lane、背景校准与数字接口')}
    ${stateTable(['方式', '做什么', '目标', '备注'], REFRES_METHODS)}

    ${sect('x16 / x4 PMA 例子', '4 个 macro × 4 条 lane = 16 条 lane；共享基准，分层校准')}
    ${demo(refCalFlowSvg(), '上电后依次校准 4 个 macro，最后统一写码并使能；运行中只在空闲窗口重校准。', [
    '<i class="sw blue"></i>上电：等 bandgap 与 R_EXT 稳定，所有 macro 保持 squelch。',
    '<i class="sw amber"></i>逐 macro：每个 macro 用自己的 replica 校准 4 条 lane。',
    '<i class="sw green"></i>写码：coarse 码在 macro 内共用，fine 码可逐 lane 不同。',
    '重校准由温度 / 电压漂移触发，避免在 L0 数据流中产生毛刺。',
  ])}

    ${sect('单条 macro 的校准链路', '共享 100 Ω → I_REF → 电流镜 → replica → 比较器 / SAR → 码值')}
    ${demo(refCalibSvg(), '共享的 100 Ω 把 bandgap 电压转换成参考电流；校准逻辑调整 replica 码值，直到驱动 / 端接与基准一致。', [
    '<i class="sw amber"></i>共享 100 Ω：全 PHY 1 只，1% 精度，直接决定电流与阻抗误差。',
    '<i class="sw blue"></i>Current Mirror：把 I_REF 复制到每个 macro 的校准支路。',
    '<i class="sw green"></i>Replica：与实际驱动 / 端接同构，便于本地比较。',
    'SAR / 比较器逐次调整码值；码值写入 lane 后才能进入训练与 L0。',
  ])}
    ${stateTable(['阶段', '动作', '判据'], REFRES_SEQ)}
    ${stateTable(['规则', '内容'], REFRES_RULES)}

    ${sect('公式与误差预算')}
    ${formula([
    '参考电流：I_REF = V_BG / R_EXT（R_EXT = 100 Ω，全 PHY 共享）',
    '驱动电流：I_TX = G · I_REF · code / 2^N',
    '端接阻抗：Z_term = R_unit · code（差分目标 100 Ω，与 R_EXT 同值）',
    '电流分辨率：I_LSB = I_REF / 2^N',
    '总误差 ≈ √((ΔR_EXT/R_EXT)² + (V_os/V_BG)² + (1/2^N)²)',
    '分层误差：σ_total² = σ_R² + σ_macro² + σ_lane²',
  ], `以共享 100 Ω、1% 电阻、8 bit 码为例：电阻贡献约 1%，量化约 0.2%，比较器失调按设计通常更小；
     100 Ω 的误差是 4 个 macro 的共模项，macro / lane 之间的差异由本地 replica 与 fine 码吸收。`)}

    ${sect('与场景的对应')}
    <p class="model-assume">本模拟器没有模拟 bandgap、比较器、SAR 或电阻网络，也不产生校准事件；模型只解释实现结构与误差来源。
      具体的 R_EXT 阻值、码位宽、校准引擎数量与寄存器定义取决于 PHY 厂商，需以对应 PHY databook 为准；
      能进入链路训练的前提是校准 done 且 error 未置位。</p>`;
}

/* ---------- PHY 时钟架构：Common Clock / SRS（SRIS）/ SNRS ---------- */

const CLOCK_MODE = [
  ['Common Clock（CC）', '1 个 100 MHz 源同时给 RP / EP', '同源 SSC，相位确定', '无频率差，只有走线 skew', '插卡、背板'],
  ['SRS（SRIS）', '两端各自 100 MHz，源独立且都开 SSC', '独立 SSC，相位无关', 'ppm 差 + SSC 由 CDR / 弹性缓冲吸收', 'Riser、线缆、双端口'],
  ['SNRS', '两端各自 100 MHz，均不开 SSC', '无 SSC', '只有 ppm 差', '低抖动本地时钟'],
];

const CLOCK_IMPL = [
  ['输入选择', 'ref_pad / alt0 / alt1 三选一，refa / refb MUX 分给 MPLL A/B', '未用 alt 输入接地'],
  ['PLL 拓扑', 'direct：MPLL 直接供 lane；cascaded：lane 内 RPLL 再倍频', '按速率与抖动预算选择'],
  ['CDR 配置', 'SRS 需跟踪独立 SSC；SNRS 只跟踪 ppm；CC 相位确定', '模式由平台 / strap 决定'],
  ['弹性缓冲', '吸收两端 ppm 差与 SSC 造成的频率漂移', '深度不足会溢出 / 下溢'],
  ['SSC 开关', 'CC / SRS 开 SSC；SNRS 关闭', '两端必须一致'],
  ['训练前提', '时钟模式与 CDR 配置完成后才进 LTSSM', 'LTSSM 不协商 SSC'],
];

const CLOCK_RULES = [
  ['SSC 必须匹配', 'CC / SRS 两端都开 SSC；SNRS 两端都关；SRS ↔ SNRS 误配会失锁或反复重训'],
  ['SRS 的 CDR', '接收端必须跟踪独立 SSC（典型 30 kHz、0 ~ −5000 ppm）与 ppm 偏差'],
  ['SNRS 的 CDR', '无 SSC，只需跟踪两端晶振的 ppm 差，环路可以更窄'],
  ['CC 的 skew', '同源但走线不等长会带来固定相位差，必须计入 lane 间采样预算'],
  ['Repeat 限制', 'ref_repeat 只能接下一级 alt0 或 alt1 之一，不能同时接两个'],
  ['弹性缓冲', 'ppm 差靠弹性缓冲吸收；深度不足会在长时间传输后溢出 / 下溢'],
];

const CLOCK_SYMPTOMS = [
  ['一端 SSC 开、一端关', 'SRS 接收端 CDR 跟不上或误判，表现为失锁、重训、BER 升高'],
  ['ppm 超出 CDR 牵引范围', '训练阶段就无法完成，反复 Recovery'],
  ['CC 走线 skew 过大', 'lane 间采样偏移，眼图水平余量下降'],
  ['Repeat 链过长', '附加 jitter 逐级累积，眼图闭合'],
  ['弹性缓冲太浅', '短包正常、长包偶发溢出 / 下溢'],
];

/** CC / SRS / SNRS 三种 PHY 时钟架构对照。 */
function clockModeSvg() {
  const panel = (x, title, mode) => {
    const src = (sx, label, color) => `<rect x="${sx}" y="58" width="96" height="32" rx="5" fill="#0c1729" stroke="${color}"/>
      <text class="blk-expr" x="${sx + 48}" y="78" text-anchor="middle" style="font-size:8.5px">${label}</text>`;
    const phy = (px, label) => `<rect x="${px}" y="146" width="96" height="34" rx="5" fill="#0c1729" stroke="#34d399"/>
      <text class="blk-title" x="${px + 48}" y="162" text-anchor="middle" style="font-size:10px">${label}</text>
      <text class="blk-expr" x="${px + 48}" y="174" text-anchor="middle" style="font-size:8.5px;fill:#34d399">PLL / CDR</text>`;
    let sources;
    if (mode === 'cc') {
      sources = src(x + 67, 'OSC · SSC', '#38bdf8');
    } else {
      const ssc = mode === 'srs';
      sources = src(x + 8, ssc ? 'OSC1 · SSC' : 'OSC1 · no SSC', '#38bdf8')
        + src(x + 126, ssc ? 'OSC2 · SSC' : 'OSC2 · no SSC', '#a78bfa');
    }
    return `<g>
      <rect x="${x}" y="18" width="230" height="252" rx="10" fill="rgba(56,189,248,0.03)" stroke="#2b4162"/>
      <text class="blk-title" x="${x + 115}" y="38" text-anchor="middle" style="font-size:10px">${title}</text>
      ${sources}
      ${phy(x + 8, 'RP PHY')}
      ${phy(x + 126, 'EP PHY')}
      <line x1="${x + 104}" y1="163" x2="${x + 122}" y2="163" stroke="#22d3ee" stroke-width="1.4"/>
      <polygon points="${x + 126},163 ${x + 118},159 ${x + 118},167" fill="#22d3ee"/>
      <text class="arch-label" x="${x + 115}" y="140" text-anchor="middle" style="font-size:8.5px;fill:#22d3ee">PCIe Link</text>
      ${mode === 'cc'
        ? `<line x1="${x + 115}" y1="90" x2="${x + 115}" y2="108" stroke="#38bdf8" stroke-width="1.2"/>
           <line x1="${x + 56}" y1="108" x2="${x + 174}" y2="108" stroke="#38bdf8" stroke-width="1.2"/>
           <line x1="${x + 56}" y1="108" x2="${x + 56}" y2="142" stroke="#38bdf8" stroke-width="1.2"/>
           <line x1="${x + 174}" y1="108" x2="${x + 174}" y2="142" stroke="#38bdf8" stroke-width="1.2"/>`
        : `<line x1="${x + 56}" y1="90" x2="${x + 56}" y2="142" stroke="#38bdf8" stroke-width="1.2"/>
           <line x1="${x + 174}" y1="90" x2="${x + 174}" y2="142" stroke="#a78bfa" stroke-width="1.2"/>`}
      <text class="arch-note" x="${x + 115}" y="206" text-anchor="middle" style="font-size:10px">${
  mode === 'cc' ? '同源、同 SSC，相位确定' : mode === 'srs' ? '独立 SSC + ppm，CDR 跟踪' : '无 SSC，仅 ppm 差'
}</text>
      <text class="arch-label" x="${x + 115}" y="228" text-anchor="middle" style="font-size:8.5px;fill:#fbbf24">${
  mode === 'cc' ? 'CC' : mode === 'srs' ? 'SRS / SRIS' : 'SNRS'
}</text>
    </g>`;
  };
  return `<svg class="model-svg" viewBox="0 0 720 290" xmlns="http://www.w3.org/2000/svg">
    ${panel(6, 'Common Clock', 'cc')}
    ${panel(246, 'SRS / SRIS', 'srs')}
    ${panel(486, 'SNRS', 'snrs')}
    <text class="arch-note" x="8" y="284">两端时钟模式必须一致；SRS 的独立 SSC 由接收端 CDR 与弹性缓冲吸收，SNRS 只处理 ppm 差。</text>
  </svg>`;
}

/** PHY 时钟架构：CC / SRS（SRIS）/ SNRS。 */
export function phyClockModel(ctx = {}) {
  const link = ctx.link || {};
  const gen = link.gen ?? 5;
  return `<div class="model-head">
      <span class="model-badge">PHY · 时钟架构 CC / SRS / SNRS</span>
      Gen${gen} · 100 MHz 参考 · 点面板与表格查看约束
    </div>

    ${sect('三种时钟架构', 'CC 同源同 SSC；SRS 独立源 + 独立 SSC；SNRS 独立源、无 SSC')}
    ${demo(clockModeSvg(), '三种架构的区别在「源是否共享」与「是否开 SSC」，直接决定接收端 CDR 与弹性缓冲的配置。', [
    '<i class="sw blue"></i>CC：一个 OSC 同时给 RP / EP，相位确定。',
    '<i class="sw amber"></i>SRS / SRIS：两端各自开 SSC，频率与相位都独立。',
    '<i class="sw green"></i>SNRS：两端各自关 SSC，只存在 ppm 差。',
    '两端模式不匹配是最常见的时钟类训练失败原因。',
  ])}
    ${stateTable(['架构', '时钟源', 'SSC', '频率 / 相位', '典型场景'], CLOCK_MODE)}

    ${sect('PHY 侧如何实现', '输入选择、PLL 拓扑、CDR 与弹性缓冲都要随模式配置')}
    ${stateTable(['环节', '实现', '约束'], CLOCK_IMPL)}
    <p class="hint">PHY 的 ref_pad / alt0 / alt1 选择、MPLL direct / cascaded、per-lane RPLL 与 CDR 带宽
      需要和板级时钟架构一起确定；参考时钟输入与分配细节见「REF CLK / PLL」模型，参考电阻见「REF RES」模型。</p>

    ${sect('规则与常见误配')}
    ${stateTable(['规则', '内容'], CLOCK_RULES)}
    ${stateTable(['现象', '可能原因'], CLOCK_SYMPTOMS)}

    ${sect('公式')}
    ${formula([
    '频率偏差：Δf / f = ppm（两端独立晶振时取差值）',
    'SSC：f(t) = f₀ · (1 − d/2 · (1 − cos(2π·f_m·t)))，d = 5000 ppm，f_m = 30 kHz',
    'SRS 跟踪条件：CDR 环路带宽需覆盖 30 kHz 调制，并由弹性缓冲吸收剩余 ppm',
    '弹性缓冲深度 ≥ ppm_total × 观测时间（按协议与实现取值）',
    '抖动预算：J_total² = J_src² + J_rep² + J_spine²',
  ], 'CC 的偏差主要来自走线 skew；SRS 同时有 ppm 与独立 SSC，接收端必须同时跟踪；SNRS 只需处理 ppm。')}

    ${sect('与场景的对应')}
    <p class="model-assume">模拟器没有实现 CDR 跟踪范围、弹性缓冲或 SSC 调制，也不根据时钟模式改变 LTSSM；
      模型只解释三种架构与配置约束。实际 SSC 深度、ppm 容差、CDR 带宽与缓冲深度以 PCIe 规范与 PHY 数据手册为准；
      训练前必须确认两端时钟模式一致。</p>`;
}

/** Gen1–6 参数差异对照，并说明“目标代际 vs 当前工作点”。 */
export function genModel(s) {
  const target = s.gen;
  const active = s.activeGen ?? target;
  const rows = [1, 2, 3, 4, 5, 6].map((g) => {
    const rate = GEN_RATE[g];
    const eq = RX_EQ_BY_GEN[g] ?? RX_EQ_BY_GEN[3];
    const isTarget = g === target;
    const isActive = g === active;
    return `<tr class="${isTarget ? 'row-active' : ''}">
      <td>Gen${g}${isActive ? ' <span class="tag-current">当前</span>' : ''}</td>
      <td>${rate.toFixed(1)} GT/s</td>
      <td>${g === 6 ? 'PAM4' : 'NRZ'}</td>
      <td>${encodingOf(g)}</td>
      <td>${PHY_CHANNEL_LOSS[g]} dB</td>
      <td>${eq.ctleDb} dB / ${eq.dfeTaps} tap</td>
      <td>${g === 6 ? '+3 dB' : '—'}</td>
      <td>${(1000 / rate).toFixed(1)} ps</td>
    </tr>`;
  }).join('');

  return `<div class="model-head">
      <span class="model-badge">PHY · Gen 对照</span>
      ${rateTag(s)} · UI ${s.metrics.uiPs.toFixed(1)} ps
    </div>

    ${sect('当前工作点')}
    ${kv([
    ['目标代际', `Gen${target}（${GEN_RATE[target]} GT/s · ${encodingOf(target)}）`],
    ['当前代际', `Gen${active}（${s.rateGts} GT/s${active === 6 ? ' · PAM4' : ' · NRZ'}）`],
    ['信道损耗', `${s.channel.lossDb} dB`],
    ['RX EQ', `CTLE ${s.rxEq.ctleDb} dB · DFE ${s.rxEq.dfeTaps} tap`],
    ['FEC', s.fecGainDb ? `+${s.fecGainDb} dB` : '未启用'],
    ['眼图', s.metrics.pam4
      ? `PAM4 · 3 eye（单眼 ${s.metrics.eyeHeightPerEyeMv.toFixed(0)} mV）`
      : `NRZ · 1 eye（${s.metrics.eyeHeightMv.toFixed(0)} mV）`],
  ])}

    ${sect('代际参数对照', '高亮行为目标代际')}
    <div class="table-scroll" style="margin-top:8px">
      <table class="compare model-table">
        <thead><tr><th>代际</th><th>速率</th><th>调制</th><th>线码</th><th>信道损耗</th><th>CTLE / DFE</th><th>FEC</th><th>UI</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>

    ${sect('差异要点')}
    <ul class="model-list">
      <li>速率每代翻倍，UI 从 400 ps 缩到 15.6 ps，眼宽与采样余量同步收紧。</li>
      <li>信道损耗 8 → 36 dB，ISI 加剧，接收端 CTLE 0 → 7 dB、DFE 0 → 2 tap 逐代增强。</li>
      <li>线码：Gen1/2 为 8b/10b（约 20% 开销），Gen3–5 为 128b/130b（约 1.5%），Gen6 为 1b/1b + FEC。</li>
      <li>Gen6 使用 PAM4：4 电平、上/中/下 3 eye，单眼高度约为 NRZ 的 1/3，靠 FEC 补偿 SNR 损失。</li>
    </ul>

    <p class="hint">“目标 Gen3 · 当前 Gen1 2.5 GT/s”不是参数错误：模型按目标代际配置信道损耗与 RX EQ，
      而 PHY 场景在 Recovery.Speed 之前仍以 2.5 GT/s 工作，完成变速后才切到目标速率。
      教学模型未单列 Gen6 PAM4 约 9.5 dB 的 SNR 惩罚，也未区分各代 FFE 预设集合。</p>`;
}

/* ---------- PM：电源管理 / 唤醒架构 ---------- */

export const L_STATE_ROWS = [
  ['L0', '正常工作态：TLP / DLLP 全速双向传输，REF CLK、主电源、PLL 全开', '开', '开', '保持', '正常传输', '—'],
  ['L0s', '待机态（仅 Non-Flit）：链路进入电气空闲 EIOS，用 FTS 快速恢复位锁，平台不参与', '开', '开', '保持', 'FTS 快速退出（仅 Non-Flit）', 'ns–µs'],
  ['L0p', 'Flit 模式低功耗态（Gen6）：只关空闲 Lane 子集，其余 Lane 继续传 Flit', '开', '开', '保持（部分 Lane 低功耗）', 'FTS 恢复被关 Lane（仅 Flit）', 'ns–µs'],
  ['L1', '低功耗待机：主电源与链路上下文保持，可关 REF CLK / PLL（取决于子状态），退出走 Recovery', '开', '可关', '保持', 'CLKREQ# → Recovery', 'µs 级'],
  ['L1.0', 'L1 子状态：REF CLK 与 PLL 都保持，退出最快', '开', '开', '保持', 'CLKREQ# + Recovery', 'µs 级'],
  ['L1.1', 'L1 子状态：关 REF CLK、保持 PLL；退出需平台先恢复参考时钟', '开', '关', '保持', 'CLKREQ# → REF CLK → Recovery', '数 µs'],
  ['L1.2', 'L1 子状态：REF CLK 与 PLL 都关；退出需 CLKREQ# 恢复时钟并重新锁定 PLL', '开（PHY 门控）', '关', '保持', 'CLKREQ# → 上电 → Recovery', '数十 µs'],
  ['L2', '低功耗睡眠：主电源与时钟关闭、仅 Vaux 供电，上下文丢失，退出需恢复主电源并全速重训练', '关（仅 Vaux）', '关', '丢失', 'Beacon / WAKE# → 主电源 → Detect 重训练', 'ms 级'],
  ['L3', '完全断电：连 Vaux 也可关闭，需上电 + Fundamental Reset 才能回到 Detect', '关（仅 Vaux）', '关', '丢失', '同 L2，链路不可用', 'ms 级'],
];

/** PCIe 6.2 §5.2 Table 5-1：链路电源状态与平台资源的关系。 */
const PM_L_SPEC = [
  ['L0 / L0p', '全速工作（Fully active Link）', 'Yes (D0)', 'Yes (D0)', '开', '开', '开', '开 / 关'],
  ['L0s', '待机（Standby state）', 'No', 'Yes¹（可选，D0）', '开', '开', '开', '开 / 关'],
  ['L1', '低功耗待机（Lower power standby）', 'Yes (D1–D3Hot)', 'Yes（可选，D0）', '开 / 关*', '开', '开 / 关‡', '开 / 关'],
  ['L2/L3 Ready\n（伪状态）', '移除电源前的暂存点（Staging point）', 'Yes³', 'No', '开 / 关*', '开', '开 / 关', '开 / 关'],
  ['L2', '低功耗睡眠（时钟与主电源关）', 'Yes⁴', 'No', '关', '关', '关', '开⁵'],
  ['L3', '完全断电（zero power）', 'n/a', 'n/a', '关', '关', '关', '关'],
  ['LDn\n（伪状态）', '回到 L0 前的过渡态', 'Yes', 'n/a', '开', '开', '开 / 关', '开 / 关'],
];

const PM_L_NOTES = [
  'L0s 退出延迟在两端使用独立参考时钟输入（而非公共分布式时钟）的链路配置中最大。',
  '内部关闭 PLL 的组件，其 L1 退出延迟最大。',
  'L2/L3 Ready 进入序列在 PME_Turn_Off / PME_TO_Ack 握手完成时启动；它不直接对应 D 状态迁移，也不对应 ASPM 策略流程。',
  '平台可选择使用 L2、转到完全断电（L3），或把链路留在 L2/L3 Ready。该进入协议由下游组件在收到并确认 PME_Turn_Off TLP Message 后启动；L2 睡眠配置支持可选（取决于 Vaux 可用性），但组件对 L2/L3 Ready 迁移的协议支持必需。',
  'L2 与 L3 的唯一区别是 Vaux 的存在与使用；L2/L3 Ready 迁移协议完成、主电源移除之前，链路已表示其可移除主电源。',
  '低功耗移动 / 手持设备可通过 CLKREQ# 时钟请求机制门控参考时钟省电；面向这类设备的组件应容忍低功耗退出时重新使能参考时钟带来的额外延迟。',
];

/** 电源管理三层：D（软件）/ L（链路）/ P（PHY），三者的来源与可见性完全不同。 */
export const PM_LAYERS = [
  ['D 状态', 'PM 软件写 PMCSR.PowerState：D0 / D1 / D2 / D3hot / D3cold', '软件可见、可控制',
    '设备功耗级别，是软件协商、保存 / 恢复上下文的入口'],
  ['L 状态', '由 D 状态与 ASPM 推导，LTSSM 执行：L0 / L0s / L0p / L1 / L1ss / L2 / L3',
    '通常不可见（仅调试 / 状态寄存器）', '链路能否传数据、时钟与上下文是否保留；D0 可处于 L0 / L0s / L1 / L0p'],
  ['P 状态', 'PHY 内部的 PIPE PowerDown 编码：P0 / P1 / P2，由 PHY 实现', '不可见，软件不直接控制',
    'PHY 电路与 PLL 的门控深度；同一 L 状态可由不同 P 档实现，不能把 P 与 L1 / L2 画等号'],
];

/** D / P 状态定义（D 为 PCI-PM 设备状态；P 为 PIPE PowerDown 编码，不是性能档）。 */
export const D_DEF = {
  D0: '工作态：全功能可用；上电或复位后先处于 D0uninitialized，软件完成配置后进入 D0active。D0 期间链路仍可由 ASPM 进出 L0s / L1 / L0p',
  D1: '轻睡眠（可选实现）：保留大部分上下文，仅关闭部分时钟；不响应 TLP，退出需软件写 PMCSR',
  D2: '深睡眠（可选实现）：关闭更多功能单元、丢失更多上下文；同样由软件驱动参与保存与恢复',
  D3hot: '主电源保持：Vcc 与 Vaux 仍在，配置空间可访问，可写 PMCSR 回 D0；D3hot ≠ L3 —— 此时 LTSSM 仍供电',
  D3cold: '主电源移除：仅 Vaux 可用，配置空间不可访问；若 Vaux 也移除则链路处于 L3，LTSSM 已断电，必须重新上电 + Fundamental Reset',
};

export const P_DEF = {
  P0: 'PIPE PowerDown=00：PHY 全速工作，PLL 与 PCLK 有效；L0 / L0p 中仍在传输的 Lane 使用',
  P1: 'PIPE PowerDown=01：PLL 保持、时钟与部分电路门控，恢复较快；浅低功耗的 PHY 实现通常用此档',
  P2: 'PIPE PowerDown=10：PLL 与大部分 PHY 电路关断，最省电、恢复最慢；深低功耗的 PHY 实现通常用此档',
};

const WAKE_ROWS = [
  ['FTS（L0s / L0p）', 'L0s（Non-Flit）/ L0p（Flit）', '在进入空闲的 Lane 上发 N_FTS 个 FTS，快速恢复位锁 / 符号锁；L0p 只影响被关闭的 Lane 子集', '无需平台参与，延迟最短'],
  ['CLKREQ#', 'L1.0 / L1.1 / L1.2', '设备拉低开漏信号 → 平台恢复 REF CLK → PLL 锁定 → Recovery', '时钟门控 / 边带上拉'],
  ['Beacon', 'L2', 'Vaux 下在差分对发送低频脉冲串 → RC 检测 → 主电源恢复 → Detect 重训练', 'Beacon 检测电路'],
  ['WAKE#', 'L2 / D3cold', '设备拉低开漏边带 → 平台恢复主电源 → 释放复位 → Detect 重训练', 'WAKE# 引脚'],
  ['PME / PM_PME', '链路可用后（L0）', 'Message 0x18 上报唤醒原因；不负责把链路拉起来', '仅需中断与软件'],
];

/** 平台 / RP / EP 的真实交互时序（按场景切换）。 */
const PM_SEQ = {
  l0s: {
    label: 'L0s / L0p 快速低功耗',
    hint: 'L0s：EIOS 进入、FTS 退出（Non-Flit）；L0p：只关部分 Lane，其余继续传 Flit（Gen6）',
    steps: [
      { from: 'RP', to: 'EP', kind: 'phy', label: '无 TLP 调度：允许进入快速低功耗' },
      { from: 'RP', to: 'EP', kind: 'phy', label: 'L0s：双向 EIOS → 发送端电气空闲' },
      { from: 'EP', to: 'RP', kind: 'phy', label: '退出：N_FTS 个 FTS → 恢复位锁 / 符号锁' },
      { from: 'RP', to: 'EP', kind: 'dllp', label: 'L0p 请求（Flit 模式）：协商可关闭的 Lane 子集' },
      { from: 'RP', to: 'EP', kind: 'phy', label: 'L0p：被选中的 Lane 进入低功耗，其余继续传 Flit' },
      { from: 'EP', to: 'RP', kind: 'phy', label: 'L0p 退出：被关 Lane 发 FTS → 恢复全宽' },
    ],
  },
  l1: {
    label: 'L1 进入 / CLKREQ# 唤醒',
    hint: 'DLLP 协商 → 关 REF CLK（L1.1）→ 电源门控（L1.2）→ CLKREQ# 唤醒 → Recovery',
    steps: [
      { from: 'EP', to: 'RP', kind: 'dllp', label: 'PM_Active_State_Request_L1（请求进入 L1）' },
      { from: 'RP', to: 'EP', kind: 'dllp', label: 'PM_Request_Ack（同意进入 L1）' },
      { from: 'RP', to: 'EP', kind: 'phy', label: '双向 EIOS → 电气空闲' },
      { from: 'EP', to: 'PLAT', kind: 'side', label: '释放 CLKREQ#（→ L1.1 关闭 REF CLK）' },
      { from: 'EP', to: 'PLAT', kind: 'side', label: 'L1.2：PHY 电源门控（保持 Vcc / Vaux）' },
      { from: 'EP', to: 'PLAT', kind: 'side', label: '拉低 CLKREQ#（唤醒）' },
      { from: 'PLAT', to: 'RP', kind: 'side', label: '恢复 REF CLK，等待稳定 → PLL 锁定' },
      { from: 'RP', to: 'EP', kind: 'phy', label: 'Recovery：TS1 → TS2 → L0' },
    ],
  },
  l2: {
    label: 'L2 进入 / Beacon 唤醒',
    hint: '关机握手 → 移除 Vcc → Beacon 唤醒 → 恢复电源与复位 → 全量重训练',
    steps: [
      { from: 'PLAT', to: 'RP', kind: 'msg', label: '软件把设备置于 D3hot / 准备 L2' },
      { from: 'RP', to: 'EP', kind: 'msg', label: 'PME_Turn_Off（要求设备准备断电）' },
      { from: 'EP', to: 'RP', kind: 'msg', label: 'PME_TO_Ack（确认可以断电）' },
      { from: 'RP', to: 'EP', kind: 'dllp', label: 'PM_Enter_L23（链路进入 L2/L3）' },
      { from: 'PLAT', to: 'EP', kind: 'side', label: '关闭 Vcc，仅保留 Vaux' },
      { from: 'EP', to: 'PLAT', kind: 'side', label: 'Beacon：差分对低频脉冲串（Vaux 供电）' },
      { from: 'PLAT', to: 'RP', kind: 'side', label: '恢复 Vcc / REF CLK，释放 PERST#' },
      { from: 'RP', to: 'EP', kind: 'phy', label: 'Detect → Polling → Configuration → L0' },
      { from: 'EP', to: 'RP', kind: 'msg', label: 'PM_PME（链路可用后上报原因）' },
    ],
  },
  hp: {
    label: '热插拔：插入 / 拔出',
    hint: 'PRSNT# → 槽位上电 → PERST# 释放 → 训练 → DLLSC 中断 → 安全拔出',
    steps: [
      { from: 'PLAT', to: 'RP', kind: 'side', label: 'PRSNT# 变为 0（插卡检测）' },
      { from: 'PLAT', to: 'RP', kind: 'msg', label: 'Slot Control：Power Controller 上电' },
      { from: 'PLAT', to: 'RP', kind: 'side', label: '电源稳定后释放 PERST#' },
      { from: 'RP', to: 'EP', kind: 'phy', label: 'Detect → Polling → Configuration → L0' },
      { from: 'RP', to: 'PLAT', kind: 'msg', label: 'DLLSC → 热插拔中断（软件读 Slot Status）' },
      { from: 'EP', to: 'PLAT', kind: 'side', label: 'Attention Button（请求安全拔出）' },
      { from: 'PLAT', to: 'RP', kind: 'msg', label: '关闭槽位电源 → 允许拔卡（MRL 开锁）' },
    ],
  },
};

const PM_SCN_ORDER = ['l0s', 'l1', 'l2', 'hp'];

const SEQ_KIND = {
  dllp: { color: '#22d3ee', name: 'DLLP' },
  msg: { color: '#fb923c', name: 'Message' },
  side: { color: '#c4b5fd', name: '边带 / 电源' },
  phy: { color: '#38bdf8', name: 'PHY / 链路' },
};

const PM_ACTORS = [
  { key: 'PLAT', x: 96, label: '平台 / ACPI', color: '#f59e0b' },
  { key: 'RP', x: 336, label: 'RP / 下游端口', color: '#38bdf8' },
  { key: 'EP', x: 576, label: 'EP / 设备', color: '#34d399' },
];

/** 时序图：三条生命线 + 编号消息 + 流动点，体现真实握手顺序。 */
function pmSeqSvg(scnKey) {
  const scn = PM_SEQ[scnKey] || PM_SEQ.l1;
  const xOf = (k) => (PM_ACTORS.find((a) => a.key === k) || PM_ACTORS[0]).x;
  const startY = 70;
  const gap = 34;
  const height = startY + scn.steps.length * gap + 18;
  const heads = PM_ACTORS.map((a) => `<g>
      <rect x="${a.x - 74}" y="8" width="148" height="24" rx="7"
        fill="rgba(15,30,51,0.95)" stroke="${a.color}" stroke-opacity="0.65"/>
      <text class="blk-title" x="${a.x}" y="24" text-anchor="middle" fill="${a.color}">${a.label}</text>
      <line x1="${a.x}" y1="34" x2="${a.x}" y2="${height - 10}"
        stroke="${a.color}" stroke-opacity="0.35" stroke-dasharray="3 5"/>
    </g>`).join('');

  const steps = scn.steps.map((st, i) => {
    const y = startY + i * gap;
    const x1 = xOf(st.from);
    const x2 = xOf(st.to);
    const dir = x2 >= x1 ? 1 : -1;
    const kind = SEQ_KIND[st.kind] || SEQ_KIND.msg;
    const mid = (x1 + x2) / 2;
    const lw = textWidth(st.label) + 12;
    return `<g>
      <circle cx="22" cy="${y}" r="8" fill="rgba(56,189,248,0.12)" stroke="${kind.color}" stroke-opacity="0.7"/>
      <text class="arch-note" x="22" y="${y + 3}" text-anchor="middle" fill="${kind.color}">${i + 1}</text>
      <line x1="${x1}" y1="${y}" x2="${x2 - 6 * dir}" y2="${y}" stroke="${kind.color}" stroke-width="1.3"/>
      <polygon points="${x2},${y} ${x2 - 8 * dir},${y - 4} ${x2 - 8 * dir},${y + 4}" fill="${kind.color}"/>
      <rect x="${mid - lw / 2}" y="${y - 20}" width="${lw}" height="13" rx="3"
        fill="#0d1a2d" fill-opacity="0.94" pointer-events="none"/>
      <text class="arch-label" x="${mid}" y="${y - 8}" text-anchor="middle">${st.label}</text>
      <circle r="2.6" fill="${kind.color}" opacity="0.9">
        <animateMotion dur="1.6s" begin="${(i * 0.42).toFixed(2)}s" repeatCount="indefinite"
          path="M${x1},${y} H${x2}"/>
      </circle>
    </g>`;
  }).join('');

  return `<svg class="model-svg" viewBox="0 0 720 ${height}" xmlns="http://www.w3.org/2000/svg">
    ${heads}${steps}
  </svg>`;
}

const PM_SIGNALS = [
  ['PERST#', '平台 → RP / EP', '低有效复位', 'Vcc 稳定后才释放；未释放前不得训练'],
  ['REF CLK', '平台 → RP / EP', '100 MHz 差分', 'L1.1 起可关闭；恢复后需等 PLL 重新锁定'],
  ['phy_ref_clk_req_n / local_ref_clk_req_n', 'PHY ↔ 控制器', '低有效请求', 'L1.1 取回 REFCLK；控制器再经 CLKREQ# 转发到平台'],
  ['phy_clk_req_n', 'PHY → 控制器', '低有效请求', 'PHY 请求 PCLK；时钟去除方案下参与 L1 子状态握手'],
  ['mac_phy_pclkchangeack / phy_mac_pclkchangeok', '控制器 ↔ PHY', '握手', 'PCLK 频率 / MAXPCLK 模式变更的确认'],
  ['aux_clk_active', '外部逻辑 → 控制器', '电平状态', '= 0 表示 pipe_clk 未切到 aux_clk，控制器停在 L1 子状态'],
  ['CLKREQ#', 'EP → 平台', '开漏、低有效', 'L1 / L1SS 唤醒；对 L2 无效'],
  ['WAKE#', 'EP → 平台', '开漏、低有效', 'L2 / D3cold 唤醒，与 Beacon 二选一'],
  ['Beacon', 'EP → RP（差分对）', '低频脉冲串', 'L2 唤醒；依赖 RC 常驻 Vaux 检测'],
  ['PME_Turn_Off / PME_TO_Ack', 'RP ↔ EP', 'Message', '进入 L2/L3 前的关机握手'],
  ['PM_Enter_L23', 'RP → EP', 'DLLP', '确认链路进入 L2/L3'],
  ['PM_Active_State_Request_L1 / Ack', 'EP ↔ RP', 'DLLP', 'ASPM 自主 L1 的请求与确认'],
  ['PM_PME', 'EP → RP', 'Message 0x18', '链路可用后上报唤醒原因'],
  ['PRSNT# / ATNBTN#', '槽位 → RP', '机械 / 按键', '热插拔事件源，与 D/L 状态独立'],
];

const PM_CONSTRAINTS = [
  ['1', 'L0s 仅用于 Non-Flit；Flit 模式（Gen6）用 L0p 替代', 'Flit 模式未定义 L0s，混用会导致状态机错误'],
  ['2', 'L0p 只关闭部分 Lane，其余 Lane 必须保持传输能力', '全部 Lane 关闭等价于进入更深的 L1'],
  ['3', 'CLKREQ# 拉低之前，平台不得关闭 REF CLK', '否则设备无法恢复时钟，只能靠复位重来'],
  ['4', 'REF CLK 稳定且 PLL 锁定后，才能进入 Recovery', '否则 TS1 无法被正确采样，训练失败'],
  ['5', 'PERST# 只能在 Vcc 稳定后释放', '复位释放过早会导致链路训练反复失败'],
  ['6', 'L2 唤醒必须从 Detect 开始全量训练', 'L2 期间链路上下文与时钟均已丢失'],
  ['7', 'PM_PME 只能在链路回到 L0 后发送', 'Message 依赖正常 TLP 路径'],
  ['8', 'Beacon / WAKE# 需要 Vaux 供电', '主电源关闭时这是唯一的唤醒手段'],
];

function pmArch(pm, link, hp, phy) {
  const lState = link.ports.RC.state;
  const rate = phy?.rateGts ?? 0;
  const lanes = link.width ?? 0;
  // TX / RX 是两条独立差分通道，方向以 RP 为视角：TX = RP → EP，RX = EP → RP
  const linkTx = 'M658,148 V228 H474 V280';
  const linkRx = 'M466,280 V220 H650 V148';
  return `<svg class="model-svg" viewBox="0 0 760 486" xmlns="http://www.w3.org/2000/svg">
    <!-- 基板 / 平台 -->
    <rect x="8" y="18" width="736" height="196" rx="12"
      fill="rgba(30,58,95,0.12)" stroke="#2b4162" stroke-dasharray="6 4"/>
    <text class="arch-note" x="20" y="36">基板 / 平台（Board）</text>

    ${archBlock(20, 52, 140, 96, '平台 / ACPI', 'Vcc · Vaux · REF CLK', 'PERST# · 唤醒检测', 'hot', 'platform')}
    ${archBlock(238, 52, 112, 96, 'RP 控制器', 'LTSSM · Slot Control', lState, '', 'rp')}
    ${archBlock(428, 52, 96, 96, 'RP PHY', 'SerDes · PLL · CDR', `${rate} GT/s`, '', 'rpphy')}
    ${archBlock(602, 52, 104, 96, 'Slot / 连接器', 'PRSNT# · ATNBTN#', `Power ${hp.powerController}`, '', 'slot')}

    ${archArrow(160, 238, 100, '电源/时钟', 'pwr')}
    ${archBus(350, 428, 100, '并行总线', 'rp-ctrl', { lanes })}
    ${archBus(524, 602, 100, '差分对', 'link', { lanes })}
    ${archDot('M160,100 H238', '3.8s', '#f59e0b')}
    ${archDot('M350,90 H428', '2.6s', '#22d3ee')}
    ${archDot('M428,110 H350', '3.4s', '#f472b6')}
    ${archDot('M524,90 H602', '2.2s', '#22d3ee')}
    ${archDot('M602,110 H524', '3s', '#f472b6')}

    <!-- 槽位电源：平台 → 连接器 → EP 卡 -->
    <path d="M90,148 V180 H654 V152" fill="none" stroke="#f59e0b" stroke-width="1.1" stroke-dasharray="4 3"/>
    <text class="arch-note" x="330" y="175" text-anchor="middle" fill="#f59e0b">Vcc / Vaux / 槽位电源</text>

    <!-- REF CLK：平台 → RP PHY -->
    <path d="M120,148 V164 H476 V150" fill="none" stroke="#fbbf24" stroke-width="1.1" stroke-dasharray="2 4"/>
    <polygon points="476,148 472,156 480,156" fill="#fbbf24"/>
    <text class="arch-note" x="300" y="158" text-anchor="middle" fill="#fbbf24">REF CLK → RP PHY</text>

    <!-- REF CLK：平台 → 连接器 → EP PHY -->
    <path d="M70,148 V196 H380 V300 H408" fill="none" stroke="#fbbf24" stroke-width="1.1" stroke-dasharray="2 4"/>
    <polygon points="412,300 404,296 404,304" fill="#fbbf24"/>
    <g class="arch-link" data-arch="refclk" role="button" tabindex="0" aria-label="REF CLK 100 MHz → EP PHY">
      <rect x="168" y="181" width="164" height="14" fill="transparent"/>
      <text class="arch-note" x="250" y="191" text-anchor="middle" fill="#fbbf24">REF CLK 100 MHz → EP PHY</text>
    </g>

    <!-- EP 卡 -->
    <rect x="400" y="246" width="308" height="140" rx="12"
      fill="rgba(30,58,95,0.12)" stroke="#2b4162" stroke-dasharray="6 4"/>
    <text class="arch-note" x="490" y="264">EP 卡（Add-in Card）</text>
    ${archBlock(412, 280, 132, 88, 'EP PHY', 'SerDes · PLL · CDR', `${rate} GT/s`, '', 'epphy')}
    ${archBlock(552, 280, 144, 88, 'EP 控制器', 'PMCSR · D / P 状态', `${pm.dstate} · ${pm.pstateName}`, '', 'ep')}

    <!-- 链路：TX / RX 两条独立差分通道（RP 视角），斜杠表示多条 lane -->
    <path d="${linkTx}" fill="none" stroke="#22d3ee" stroke-width="1.2"/>
    <path d="${linkRx}" fill="none" stroke="#f472b6" stroke-width="1.2"/>
    <line x1="512" y1="222" x2="518" y2="234" stroke="#22d3ee" stroke-width="1.1" stroke-opacity="0.9"/>
    <line x1="552" y1="222" x2="558" y2="234" stroke="#22d3ee" stroke-width="1.1" stroke-opacity="0.9"/>
    <line x1="512" y1="214" x2="518" y2="226" stroke="#f472b6" stroke-width="1.1" stroke-opacity="0.9"/>
    <line x1="552" y1="214" x2="558" y2="226" stroke="#f472b6" stroke-width="1.1" stroke-opacity="0.9"/>
    <polygon points="474,280 470,272 478,272" fill="#22d3ee"/>
    <polygon points="650,148 646,156 654,156" fill="#f472b6"/>
    <rect x="612" y="168" width="84" height="14" rx="2" fill="#1b2c45" stroke="#f59e0b" stroke-opacity="0.7"/>
    <text class="arch-note" x="654" y="178" text-anchor="middle" fill="#f59e0b">金手指</text>
    <text class="arch-label" x="636" y="196" text-anchor="end" fill="#f472b6">RX</text>
    <text class="arch-label" x="664" y="196" fill="#22d3ee">TX</text>
    <text class="arch-label" x="552" y="210" text-anchor="middle">Link：差分对（经连接器）</text>
    <circle r="3" fill="#22d3ee"><animateMotion dur="3.6s" repeatCount="indefinite" path="${linkTx}"/></circle>
    <circle r="2.6" fill="#f472b6"><animateMotion dur="4.4s" repeatCount="indefinite" path="${linkRx}"/></circle>

    <!-- CLKREQ# / WAKE# / Beacon：EP 控制器 → 连接器右侧 → Slot → 平台 -->
    <path d="M696,324 H730 V100 H712" fill="none" stroke="#c4b5fd" stroke-width="1.2" stroke-dasharray="4 3"/>
    <polygon points="706,100 714,96 714,104" fill="#c4b5fd"/>
    <g class="arch-link" data-arch="clkreq" role="button" tabindex="0" aria-label="CLKREQ# / WAKE# 边带">
      <rect x="640" y="228" width="86" height="15" fill="transparent"/>
      <text class="arch-note" x="722" y="239" text-anchor="end" fill="#c4b5fd">CLKREQ# / WAKE#</text>
    </g>
    <circle r="2.6" fill="#c4b5fd"><animateMotion dur="4.2s" repeatCount="indefinite"
      path="M696,324 H730 V100 H712"/></circle>

    <!-- 门控细节：折叠入口，点击后在浮窗里展开 -->
    <g class="arch-link" data-arch="clkgate" role="button" tabindex="0" aria-label="CLKREQ# → REF CLK 门控（RP / EP）折叠详情">
      <rect x="12" y="412" width="344" height="26" rx="13"
        fill="#0f1e33" stroke="#fbbf24" stroke-opacity="0.55" stroke-dasharray="4 3"/>
      <text class="arch-note" x="26" y="429" fill="#fbbf24">▸ CLKREQ# → REF CLK 门控（RP / EP）</text>
      <text class="arch-note" x="342" y="429" text-anchor="end" fill="#7f95b3">点击展开</text>
    </g>

    <text class="arch-note" x="16" y="462">实线＝数据通道：青色 TX（RP→EP）、粉色 RX（EP→RP）；紫色＝CLKREQ# / WAKE#；橙色虚线＝电源 / REF CLK。</text>
    <text class="arch-note" x="16" y="476">唤醒：EP 先拉低 CLKREQ# → REF CLK 恢复 → PLL 锁定 → Recovery；L2 下 CLKREQ# 无效。</text>
  </svg>`;
}

/** 四条唤醒路径的动态演示。 */
function pmWakeDemo() {
  const rows = [
    { y: 16, color: '#34d399', nodes: ['L0s / L0p', 'EIOS / 部分 Lane 休眠', 'N_FTS', 'L0'] },
    { y: 62, color: '#38bdf8', nodes: ['L1.2', 'CLKREQ#', 'REF CLK / PLL', 'Recovery → L0'] },
    { y: 108, color: '#fbbf24', nodes: ['L2', 'Beacon / WAKE#', '主电源恢复', 'Detect → 重训练'] },
    { y: 154, color: '#f472b6', nodes: ['L0', 'PM_PME', 'RC 中断', '软件读 PMCSR'] },
  ];
  const w = 132;
  const gap = 26;
  const paths = rows.map((r) => {
    let x = 20;
    let out = '';
    r.nodes.forEach((n, i) => {
      out += `<rect x="${x}" y="${r.y}" width="${w}" height="32" rx="8"
        fill="#0f1e33" stroke="${r.color}" stroke-opacity="0.75"/>
        <text class="arch-note" x="${x + w / 2}" y="${r.y + 20}" text-anchor="middle" fill="${r.color}">${n}</text>`;
      if (i < r.nodes.length - 1) {
        const x1 = x + w;
        const x2 = x + w + gap;
        out += `<line x1="${x1}" y1="${r.y + 16}" x2="${x2 - 5}" y2="${r.y + 16}" stroke="${r.color}" stroke-width="1.2"/>
          <polygon points="${x2},${r.y + 16} ${x2 - 6},${r.y + 12} ${x2 - 6},${r.y + 20}" fill="${r.color}"/>`;
      }
      x += w + gap;
    });
    out += `<circle r="2.8" fill="${r.color}"><animateMotion dur="4.4s" repeatCount="indefinite" path="M20,${r.y + 16} H${x - gap}"/></circle>`;
    return out;
  }).join('');

  return `<svg class="model-svg" viewBox="0 0 720 210" xmlns="http://www.w3.org/2000/svg">
    ${paths}
    <text class="arch-note" x="20" y="202">L0s / L0p 用 FTS 就地恢复；L1 需 CLKREQ# 要回时钟；L2 需 Beacon / WAKE# 恢复电源并全量重训练；PM_PME 只上报原因。</text>
  </svg>`;
}

function stateTable(headers, rows, activeIndex = -1) {
  const head = headers.map((h) => `<th>${h}</th>`).join('');
  const body = rows.map((r, i) => `<tr class="${i === activeIndex ? 'row-active' : ''}">${r
    .map((c) => `<td>${esc(c).replace(/\n/g, '<br>')}</td>`).join('')}</tr>`).join('');
  return `<div class="table-scroll" style="margin-top:8px">
    <table class="compare model-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>
  </div>`;
}

/** PM 电源管理模型：平台 / RP / EP 交互 + L / D / P 状态 + 唤醒路径。 */
export function pmModel(ctx, scn = 'l1') {
  const { pm, link, hotplug } = ctx;
  const lState = link.ports.RC.state;
  const scnKey = PM_SEQ[scn] ? scn : 'l1';
  const scnDef = PM_SEQ[scnKey];
  const lActive = (() => {
    const exact = L_STATE_ROWS.findIndex((r) => r[0] === lState);
    if (exact >= 0) return exact;
    return L_STATE_ROWS.findIndex((r) => lState.startsWith(`${r[0]}.`));
  })();

  // Table 5-1 中当前 L 状态对应的行（L1.x 归到 L1，L0p 归到 L0 / L0p）
  const specState = /^L1/.test(lState) ? 'L1'
    : /^L0s/.test(lState) ? 'L0s'
      : /^L0/.test(lState) ? 'L0' : lState;
  const specActive = PM_L_SPEC.findIndex((r) => r[0] === specState
    || r[0].startsWith(`${specState}（`) || r[0].startsWith(`${specState} /`));

  const dRows = Object.keys(D_STATE_INFO).map((k) => {
    const d = D_STATE_INFO[k];
    return [d.name, d.link, d.powerW === undefined ? '由 P 状态决定' : `${d.powerW} W`, D_DEF[k], d.desc];
  });
  const dActive = Object.keys(D_STATE_INFO).indexOf(pm.dstate);

  const pRows = P_STATES.map((p) => [p.name, p.pipe, p.pll, p.clk, `${p.powerW} W`, P_DEF[p.name]]);
  const pActive = P_STATES.findIndex((p) => p.name === pm.pstateName);

  return `<div class="model-head">
      <span class="model-badge">PM · 电源管理</span>
      ${pm.dstate} · ${pm.pstateName} · 链路 ${lState} · ${pm.powerW.toFixed(1)} W
    </div>

    ${sect('架构', '板级拓扑：平台 → RP 控制器 / PHY → Slot → EP 卡 · 点击方块查看机制')}
    ${pmArch(pm, link, hotplug, ctx.phy)}

    ${sect('交互模型', '平台 / RP / EP 之间的真实握手时序 · 点击切换场景')}
    <div class="model-stage-bar">
      <div class="model-steps">${PM_SCN_ORDER.map((k) => `<button type="button"
          class="model-step clickable${k === scnKey ? ' active' : ''}" data-pm-scn="${k}">${PM_SEQ[k].label}</button>`).join('')}</div>
      <div class="model-preview">${scnDef.hint}</div>
    </div>
    ${demo(pmSeqSvg(scnKey), `${scnDef.label}：编号即握手顺序，箭头方向即驱动方 → 响应方；流动点表示信号传播。`, [
    '<i class="sw blue"></i>PHY / 链路：EIOS、Recovery、Detect 等链路级动作。',
    '<i class="sw amber"></i>DLLP / Message：L1 请求确认、PME_Turn_Off、PM_PME 等带内握手。',
    '<i class="sw dash"></i>边带 / 电源：CLKREQ#、WAKE#、Beacon、Vcc/Vaux、PERST#。',
    `当前仿真：D 状态 <b>${pm.dstate}</b>，链路 <b>${lState}</b>，PME ${pm.pmeEn ? '使能' : '关闭'}。`,
  ])}

    ${sect('信号交互', '谁驱动、谁响应、电气类型与使用条件')}
    ${stateTable(['信号 / 报文', '方向', '电气 / 类型', '约束'], PM_SIGNALS)}

    ${sect('握手约束', '时序不变量：违反后会出现训练失败或唤醒失效')}
    ${stateTable(['#', '时序不变量', '违反后果'], PM_CONSTRAINTS)}

    ${sect('三层状态', 'D（软件）/ L（链路）/ P（PHY）来源不同，不能互相等同')}
    ${stateTable(['层', '来源 / 控制者', '软件可见性', '含义'], PM_LAYERS)}
    <p class="hint">D 状态由 PM 软件写 PMCSR 控制，软件可见；L 状态由 D 状态与 ASPM 推导、LTSSM 执行，软件通常不可见；
      P 状态是 PHY/PIPE 的 powerdown 编码，由 PHY 实现，不能与 L1 / L2 画等号。</p>

    ${sect('L 状态', '由 D 状态与 ASPM 推导：L0 / L0p / L0s / L1（含 L1ss 子状态）/ L2 的定义、电源、时钟、上下文与唤醒方式')}
    ${stateTable(['L 状态', '定义', '主电源', 'REF CLK', '链路上下文', '唤醒 / 退出', '退出延迟'], L_STATE_ROWS, lActive)}
    <p class="hint">L1ss 指 L1 Substates（L1.0 / L1.1 / L1.2）三个子状态，进入与退出都经 CLKREQ# 协商；L0s 只用于 Non-Flit，L0p 只用于 Flit（Gen6）。
      这些状态由 LTSSM 自动维护，软件通常只通过调试口或状态寄存器观察。</p>

    ${sect('L 状态 × 平台资源', 'PCIe 6.2 §5.2 Table 5-1：软件 / ASPM 可控性与 REF CLK、主电源、内部 PLL、Vaux 的对应关系')}
    ${stateTable(['L 状态', '说明', 'S/W Directed PM', 'ASPM', 'REF CLK', '主电源', '内部 PLL', 'Vaux'], PM_L_SPEC, specActive)}
    <p class="hint">* Yes 表示必须支持（另有说明除外）；开 / 关 表示该状态必须提供的时钟与供电；开 / 关 表示可选的设计选择；‡ 取决于平台实现。</p>
    <ol class="pm-notes">${PM_L_NOTES.map((n) => `<li>${n}</li>`).join('')}</ol>

    ${sect('D 状态', '软件层：由 PM 软件写 PMCSR.PowerState 控制，软件可见 · D1 / D2 / D3hot 的进入与退出都由软件发起')}
    ${stateTable(['D 状态', '对应链路（推导）', '典型功耗', '定义', '说明'], dRows, dActive)}
    <p class="hint">D0 期间链路可在 L0 / L0s / L0p / L1 之间自动切换；D1 / D2 / D3hot 通常推导为 L1；
      D3hot 不等于 L3 —— D3hot 时 Vcc 与 LTSSM 仍在，可写 PMCSR 回 D0，而 L3 时 LTSSM 已断电。</p>

    ${sect('P 状态', 'PHY 层：PIPE PowerDown 编码（P0 / P1 / P2），由 PHY 实现，软件不直接控制')}
    ${stateTable(['P 状态', 'PowerDown 编码', 'PLL', 'PCLK / 时钟', '典型 PHY 功耗', '定义'], pRows, pActive)}
    <p class="hint">P 状态只描述 PHY 的门控深度，不等同于链路 L 状态：同一 P 档可服务不同 L 状态，也不能由 P 档反推 L 状态（P2 ≠ L2）。
      D3cold 无法靠写 PMCSR 退出，必须经 Fundamental Reset 或重新上电。</p>

    ${sect('唤醒机制', 'L0s / L0p / CLKREQ# / Beacon / WAKE# / PME 的物理过程与适用状态')}
    ${demo(pmWakeDemo(), '四条唤醒路径：L0s / L0p 用 FTS 就地恢复，L1 用 CLKREQ# 要回参考时钟，L2 用 Beacon / WAKE# 恢复主电源，PM_PME 只上报唤醒原因。', [
    '<i class="sw green"></i>FTS：L0s（Non-Flit）与 L0p（Flit）退出时在被关闭的 Lane 上恢复位锁，无需平台参与。',
    '<i class="sw blue"></i>CLKREQ#：开漏低有效边带；仅适用 L1 及 L1 子状态。',
    '<i class="sw amber"></i>Beacon：L2 下 Vaux 供电、在差分对发低频脉冲串，RC 检测后恢复主电源。',
    '<i class="sw red"></i>PM_PME：Message 0x18，链路可用后才发出，只说明“为什么醒”。',
    `当前链路 <b>${lState}</b>，D 状态 <b>${pm.dstate}</b>，PME ${pm.pmeEn ? (pm.pmeStatus ? '<b>挂起</b>' : '使能') : '关闭'}。`,
  ])}
    ${stateTable(['唤醒源', '适用状态', '物理过程', '平台配合'], WAKE_ROWS)}

    ${sect('建模假设')}
    <p class="model-assume">把电源管理拆成三层：D 状态是软件层（PMCSR，软件可见），L 状态是链路层（由 D + ASPM 推导，LTSSM 执行），
      P 状态是 PHY 层（PIPE PowerDown 编码，由 PHY 实现）。模型只保留与唤醒相关的电源、时钟与边带，
      不模拟电压斜坡、PLL 锁定时间的具体数值；退出延迟按数量级给出。</p>

    ${sect('数学公式', '功耗与退出延迟的简化表达')}
    ${formula([
    '总功耗：P_total = P_D(dstate) + P_PHY(Pstate) + P_leak',
    'L1 退出：t_exit = t_clk + t_pll + t_recovery',
    'L2 退出：t_exit = t_pwr + t_rst + t_detect + t_train',
    'D→L（推导）：D0 → L0 / L0s / L0p / L1，D1 / D2 → L1，D3hot → L1 / L2/L3 Ready，D3cold → L2 / L3',
  ], `当前 P_D = ${pm.powerW.toFixed(1)} W（${pm.dstate}），链路 ${lState}。
     L1.2 的 t_clk 与 t_pll 占比最大；L2 额外包含主电源恢复与完整重训练，因此是 ms 级。`)}

    <p class="hint">D 状态回答“软件把设备置于什么功耗级别”，L 状态回答“链路当前能否传数据”，P 状态回答“PHY 门控到什么深度”。
      热插拔是槽位能力，与 D/L 状态独立，但同样会触发链路重新训练。</p>`;
}

/* ---------- RAS：可靠性 / 可用性 / 可维护性 ---------- */

const RAS_ERRORS = [
  ['Correctable', 'LCRC 错误经 Replay 纠正、ECC 纠正、Replay Timer 重传', 'ERR_COR（可选上报）',
    '记录 AER Correctable 计数与 Header Log，不打断链路；持续增多说明物理层裕量不足'],
  ['Non-Fatal', 'Poisoned TLP、Completion Timeout、Malformed / Unexpected Completion、Bad DLLP',
    'ERR_NONFATAL', '数据完整性受影响但链路仍可用；由软件按策略做 FLR / 驱动复位 / 重试'],
  ['Fatal', 'Surprise Down、Receiver Overflow、Training Error、DL Protocol Error', 'ERR_FATAL',
    '链路或组件不可继续工作，需要 Hot Reset / Secondary Bus Reset / 热插拔换卡后重新枚举'],
];

const RAS_MECHS = [
  ['AER', 'Correctable / Uncorrectable Status、Mask、Severity、Header Log、Source ID',
    '检测结果的“账本”：分级、屏蔽、定位到具体 Function'],
  ['DPC', '下游端口检测到不可纠正错误后立即停止转发，阻止错误 TLP 继续下泄',
    '隔离：把故障限制在受影响端口以下，保护主机与上游'],
  ['EDR', 'DPC 触发后允许 EP 在隔离状态下完成链路恢复（Enhanced DPC）',
    '缩短停机时间，恢复完成后重新使能链路'],
  ['Hot-Plug', 'Surprise Down / 链路丢失后由热插拔控制器重新上电并枚举',
    '现场可维护性：换卡即恢复，对应「热插拔」场景'],
  ['FLR', 'Function Level Reset：只复位单个 Function，同卡其它功能不受影响',
    '驱动级恢复，代价最小'],
  ['Hot Reset / SBR', '链路级 / 总线级复位，重建链路与配置空间',
    'Fatal 错误的兜底恢复，代价最大'],
];

/** 带方向箭头的高对比连线：实线＝硬件路径，虚线＝软件 / 外部处理。 */
function rasFlow(x1, y1, x2, y2, {
  color = '#f87171', width = 2.2, dash = '', head = true, key = '', anim = 0,
} = {}) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const hx = x2 - ux * 8;
  const hy = y2 - uy * 8;
  const headSvg = head
    ? `<polygon class="ras-head" style="fill:${color}"
        points="${x2},${y2} ${hx - uy * 4.2},${hy + ux * 4.2} ${hx + uy * 4.2},${hy - ux * 4.2}"/>`
    : '';
  const dotSvg = anim
    ? `<circle r="2.8" style="fill:${color}">
        <animateMotion dur="${anim}s" repeatCount="indefinite" path="M${x1},${y1} L${x2},${y2}"/>
      </circle>`
    : '';
  const style = `stroke:${color};stroke-width:${width}${dash ? `;stroke-dasharray:${dash}` : ''}`;
  const inner = `<line class="arch-hit" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>
    <line class="ras-flow" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" style="${style}"/>
    ${headSvg}${dotSvg}`;
  return key
    ? `<g class="arch-link" data-arch="${key}" role="button" tabindex="0" aria-label="${key}">${inner}</g>`
    : inner;
}

/** 检测点：一个可点击的层次探针（PHY / DL / TL）。 */
function rasTap(x, y, w, h, title, expr, color) {
  return `<g class="arch-link" data-arch="detect" role="button" tabindex="0" aria-label="${title}">
    <rect class="ras-tap" x="${x}" y="${y}" width="${w}" height="${h}" rx="8" style="stroke:${color}"/>
    <text class="blk-title" x="${x + w / 2}" y="${y + 17}" text-anchor="middle">${title}</text>
    <text class="blk-expr" x="${x + w / 2}" y="${y + 31}" text-anchor="middle" style="fill:${color}">${expr}</text>
  </g>`;
}

function rasArch(aer, dpc) {
  const ERR = '#f87171';
  const EXT = '#f472b6';
  const REC = '#34d399';
  return `<svg class="model-svg" viewBox="0 0 720 344" xmlns="http://www.w3.org/2000/svg">
    <!-- 设备 / 端口边界：检测、分级、隔离都在设备内部 -->
    <rect class="ras-boundary" x="6" y="30" width="556" height="280" rx="14"/>
    <text class="ras-sub" x="16" y="46">设备 / 端口边界：PHY · DL · TL + AER + DPC</text>

    <!-- 输入：PHY / DL / TL 三个检测点 -->
    ${rasTap(24, 64, 112, 44, 'PHY 检测', '编码 / Disparity', '#fbbf24')}
    ${rasTap(24, 118, 112, 44, 'DL 检测', 'LCRC / Replay', '#22d3ee')}
    ${rasTap(24, 172, 112, 44, 'TL 检测', 'ECRC / Poison', '#60a5fa')}
    ${rasFlow(136, 86, 204, 86, { color: '#fbbf24', anim: 3.2 })}
    ${rasFlow(136, 140, 204, 140, { color: '#22d3ee', anim: 3.6 })}
    ${rasFlow(136, 194, 204, 194, { color: '#60a5fa', anim: 4 })}

    <!-- 分级：MUX（软件配置 Severity / Mask 作为选择端） -->
    <g class="arch-link" data-arch="severity" role="button" tabindex="0" aria-label="分级 MUX">
      <path class="ras-mux" d="M206,64 L206,216 L296,184 L296,96 Z"/>
      <text class="blk-title" x="240" y="128" text-anchor="middle">分级</text>
      <text class="blk-expr" x="240" y="142" text-anchor="middle">MUX</text>
      <text class="ras-sub" x="240" y="155" text-anchor="middle">AER Severity</text>
      <text class="ras-tag" x="240" y="170" text-anchor="middle" style="fill:#fbbf24">3 类严重级别</text>
    </g>
    ${rasFlow(250, 22, 250, 62, { color: '#a78bfa', dash: '5 4' })}
    <text class="ras-tag" x="258" y="18" style="fill:#c4b5fd">Severity / Mask 配置（软件写寄存器）</text>

    <!-- 分级输出 → 隔离门 -->
    ${rasFlow(296, 140, 350, 140, { color: ERR, width: 2.6, anim: 2.6 })}
    <g class="arch-link" data-arch="contain" role="button" tabindex="0" aria-label="DPC 隔离门">
      <path class="ras-gate" d="M352,106 L352,174 L384,140 Z"/>
      <path class="ras-gate" d="M416,106 L416,174 L384,140 Z"/>
      <text class="blk-title" x="384" y="192" text-anchor="middle">DPC 隔离</text>
      <text class="ras-sub" x="384" y="205" text-anchor="middle">Egress Control</text>
    </g>
    ${rasFlow(416, 140, 470, 140, { color: ERR, width: 2.4, head: false })}

    <!-- 上报：虚线出边界，交给外部的系统 RAS 处理 / 中断服务程序 -->
    ${rasFlow(470, 138, 470, 60, { color: ERR, width: 2.2, head: false })}
    ${rasFlow(470, 60, 582, 60, { color: EXT, dash: '6 4' })}
    <text class="ras-tag" x="520" y="50" text-anchor="middle" style="fill:#f9a8d4">ERR_* Message</text>
    <g class="arch-link" data-arch="report" role="button" tabindex="0" aria-label="系统 RAS 处理程序">
      <rect class="ras-ext" x="584" y="34" width="126" height="58" rx="10"/>
      <text class="blk-title" x="647" y="54" text-anchor="middle">系统 RAS 处理</text>
      <text class="ras-sub" x="647" y="67" text-anchor="middle">中断服务程序 ISR / 固件</text>
      <text class="ras-sub" x="647" y="80" text-anchor="middle">读 AER 日志 · 定策略</text>
    </g>

    <!-- 恢复：外部处理程序回写设备（虚线） -->
    ${rasFlow(647, 94, 647, 252, { color: REC, dash: '6 4', head: false })}
    ${rasFlow(647, 252, 458, 252, { color: REC, dash: '6 4' })}
    <text class="ras-tag" x="540" y="240" text-anchor="middle" style="fill:#6ee7b7">恢复请求：写寄存器 / 复位</text>
    <g class="arch-link" data-arch="recover" role="button" tabindex="0" aria-label="恢复动作">
      <rect class="ras-tap" x="344" y="228" width="112" height="48" rx="8" style="stroke:${REC}"/>
      <text class="blk-title" x="400" y="247" text-anchor="middle">恢复动作</text>
      <text class="blk-expr" x="400" y="262" text-anchor="middle" style="fill:${REC}">FLR · Hot Reset · 换卡</text>
    </g>

    <text class="ras-sub" x="16" y="296">当前：AER 纠正 ${aer.correctable} · Non-Fatal ${aer.nonfatal} · Fatal ${aer.fatal} · DPC ${dpc.state}</text>

    <!-- 图例 -->
    <line class="ras-flow" x1="12" y1="332" x2="40" y2="332" style="stroke:${ERR};stroke-width:2.2"/>
    <polygon class="ras-head" style="fill:${ERR}" points="40,332 34,329 34,335"/>
    <text class="ras-sub" x="46" y="335">硬件检测 / 数据路径</text>
    <line class="ras-flow" x1="186" y1="332" x2="214" y2="332" style="stroke:${EXT};stroke-width:2.2;stroke-dasharray:6 4"/>
    <polygon class="ras-head" style="fill:${EXT}" points="214,332 208,329 208,335"/>
    <text class="ras-sub" x="220" y="335">软件 / 外部 RAS 处理</text>
  </svg>`;
}

/** RAS 可靠性与可维护性模型：错误检测、分级、上报、隔离与恢复。 */
export function rasModel(ctx) {
  const { aer, dpc } = ctx;
  const activeErr = aer.fatal > 0 ? 2 : aer.nonfatal > 0 ? 1 : aer.correctable > 0 ? 0 : -1;

  return `<div class="model-head">
      <span class="model-badge">RAS · 可靠性 / 可维护性</span>
      AER 纠正 ${aer.correctable} · Non-Fatal ${aer.nonfatal} · Fatal ${aer.fatal} · DPC ${dpc.state}
    </div>

    ${sect('架构', 'PHY / DL / TL 三路探针 → 分级 MUX → DPC 隔离门；实线为硬件路径，虚线为软件 / 外部 RAS 处理 · 点击方块查看细节')}
    ${rasArch(aer, dpc)}

    ${sect('错误分级', 'Correctable 可自愈；Non-Fatal 需软件介入；Fatal 必须复位链路')}
    ${stateTable(['级别', '典型来源', '上报消息', '系统动作'], RAS_ERRORS, activeErr)}
    <p class="hint">分级由 AER Uncorrectable Error Severity 决定；同一错误可被配置为 Non-Fatal 或 Fatal。Poisoned TLP 属于可检测但不可纠正的数据完整性错误。</p>

    ${sect('机制对照', 'AER / DPC / EDR / 热插拔 / FLR 各自解决 RAS 的不同环节')}
    ${stateTable(['机制', '作用', '在 RAS 中的定位'], RAS_MECHS)}

    ${sect('检测层次', '错误在哪一层被发现，决定了它能否被纠正')}
    ${stateTable(['层', '检测手段', '可纠正性'], [
    ['PHY', '8b/10b 或 128b/130b 编码违例、Disparity、Lane 同步丢失', '多数需重训链路（Fatal / 链路级）'],
    ['Data Link', 'LCRC、序列号、Replay Timer、Bad DLLP', 'LCRC 可经 Replay 纠正（Correctable）'],
    ['Transaction', 'ECRC、Malformed TLP、Poisoned TLP、Completion Timeout、UR/CA', '数据完整性错误通常 Non-Fatal'],
    ['链路状态', 'Surprise Down、Receiver Overflow、Training Error', 'Fatal，需要复位或换卡'],
  ])}
    <p class="hint">模型只覆盖 PCIe 基础 RAS（AER / DPC / 热插拔 / 复位）；CXL 的 RAS 能力与 RAS Capability 寄存器不在本模型范围内。DOE、IDE 等安全相关机制见「安全与可信」分组。</p>

    ${sect('数学公式', '错误率、可用性与恢复时间的简化表达')}
    ${formula([
    '残留误码：BER_eff = BER_raw × (1 − 纠错 / 重传覆盖)',
    '可用性：A = MTBF / (MTBF + MTTR)',
    '恢复时间：t_recover = t_detect + t_contain + t_reset + t_retrain',
    'DPC 收益：MTTR ↓（隔离后只恢复受影响端口，不必整机重启）',
  ], `AER 累计：纠正 ${aer.correctable} 次、Non-Fatal ${aer.nonfatal} 次、Fatal ${aer.fatal} 次；DPC 状态 ${dpc.state}。
     恢复动作越“重”（FLR → Hot Reset → 热插拔），t_reset 与 t_retrain 占比越大。`)}

    ${sect('场景对照')}
    <p class="model-assume">「AER 错误上报 + Hot Reset」场景演示检测 → 分级 → ERR_* 上报 → Hot Reset 恢复；
      「DPC · 下游端口隔离 + RP PIO」场景演示隔离 → Egress Control → UR Completion → 软件恢复；
      「LTSSM 电源管理」场景中的热插拔段落对应 PRSNT# → 上电 → PERST# → 训练 → DLLSC。
      模型不模拟具体寄存器位与 ECRC 计算细节，计数与状态直接取自仿真模型。</p>`;
}

/* ---------- Ordering：PCIe 事务排序（PCIe 6.0 Table 2-42） ---------- */

const ORD_HEAD = ['行（后发）\\ 列（先发）', 'Posted Request', 'Read Request', 'NP with Data', 'Completion'];

const ORD_ROWS = [
  ['Posted Request\n（MWr / Message）', ['a) No', 'b) Y/N'], 'Yes', 'Yes', ['a) Y/N', 'b) Yes']],
  ['Read Request\n（MRd / IORd / CfgRd）', ['a) No', 'b) Y/N'], 'Y/N', 'Y/N', 'Y/N'],
  ['NP with Data\n（CfgWr / IOWr / Atomic）', ['a) No', 'b) Y/N'], 'Y/N', 'Y/N', 'Y/N'],
  ['Completion\n（Cpl / CplD）', ['a) No', 'b) Y/N'], 'Yes', 'Yes', ['a) Y/N', 'b) No']],
];

const ORD_EXCEPTIONS = [
  ['RO = 1（Relaxed Ordering）', 'Posted 可超越 Posted；NPR with Data / Completion 可超越 Posted', 'A2b / C2b / D2b'],
  ['IDO = 1（ID-Based Ordering）', 'Requester ID（或 PASID）不同时，请求可超越 Posted', 'A2b / B2b / C2b / D2b'],
  ['同一 Transaction ID 的 Completion', '不得互相超越，保证同一 MRd 的多个 CplD 按地址升序返回', 'D5b'],
  ['I/O / Configuration Write Completion', '允许超越 Posted Request', 'D2b'],
  ['不同 TC', '无任何排序要求，可任意超越；TC 到 VC 的映射必须唯一', '§2.4.1'],
  ['不同 VC', '同一 TC 不允许映射到多个 VC，因此跨 VC 同样无排序约束', '§2.4.1'],
];

const ORD_P_TYPES = new Set(['MWr', 'MSG', 'Msg', 'PM_PME']);
const ORD_NP_TYPES = new Set(['MRd', 'CfgRd0', 'CfgRd1', 'CfgWr0', 'CfgWr1', 'IORd', 'IOWr', 'TR', 'PRQ']);
const ORD_CPL_TYPES = new Set(['Cpl', 'CplD']);

/** PCIe 6.0 Table J-1：9 条摘要规则及其背后的系统需求。 */
const J_RULES = [
  ['P 必须能超越先发的 NP', 'dl'],
  ['P 不得超越先发的 P，除非后发 P 的 RO=1，或 IDO=1 且 Requester ID 不同', 'pc'],
  ['P 可选择超越先发的 Cpl', 'perf'],
  ['Cpl 必须能超越先发的 NP', 'dl'],
  ['Cpl 不得超越先发的 P，除非 Cpl 的 RO=1，或 IDO=1 且 Completer / Requester ID 不同', 'pc'],
  ['不同 Transaction ID 的 Cpl 可选择超越先发的 Cpl', 'perf'],
  ['NP 可选择超越先发的 NP', 'perf'],
  ['NP 可选择超越先发的 Cpl', 'perf'],
  ['NP 不得超越先发的 P，除非 IDO=1 且 Requester ID 不同，或（仅 NP 写）RO=1', 'pc'],
];

const J_REQ = {
  dl: ['Deadlock Avoidance', 'ord-req dl'],
  pc: ['Producer-Consumer Model', 'ord-req pc'],
  perf: ['Performance Optimization', 'ord-req perf'],
};

function ordCounts(sim) {
  const out = { p: 0, np: 0, cpl: 0 };
  if (!sim || !sim.events) return out;
  for (const e of sim.events) {
    if (e.dir !== 'TX') continue;
    if (ORD_P_TYPES.has(e.type)) out.p += 1;
    else if (ORD_NP_TYPES.has(e.type)) out.np += 1;
    else if (ORD_CPL_TYPES.has(e.type)) out.cpl += 1;
  }
  return out;
}

function ordTone(text) {
  const v = String(text).replace(/^[ab]\)\s*/, '');
  if (v === 'Yes') return 'ord-yes';
  if (v === 'No') return 'ord-no';
  return 'ord-opt';
}

function ordCell(v) {
  if (Array.isArray(v)) {
    return `<td class="ord-cell">${v
      .map((t) => `<span class="${ordTone(t)}">${t}</span>`).join('<br>')}</td>`;
  }
  return `<td class="ord-cell ${ordTone(v)}">${v}</td>`;
}

function orderMatrix() {
  const head = ORD_HEAD.map((h) => `<th>${esc(h)}</th>`).join('');
  const body = ORD_ROWS.map(([name, ...cells]) => `<tr>
    <td class="ord-row">${esc(name).replace(/\n/g, '<br>')}</td>${cells.map(ordCell).join('')}</tr>`).join('');
  return `<div class="table-scroll" style="margin-top:8px">
    <table class="compare model-table ord-table">
      <thead><tr>${head}</tr></thead><tbody>${body}</tbody>
    </table>
  </div>`;
}

function orderingSvg() {
  const blk = (x, y, text, color) => `<rect x="${x}" y="${y - 12}" width="90" height="24" rx="6"
      fill="#0c1729" stroke="${color}" stroke-width="1.4"/>
    <text class="ord-blk" x="${x + 45}" y="${y + 3}" text-anchor="middle" style="fill:${color}">${text}</text>`;
  const lane = (y, label, color) => `<text class="ord-lane" x="118" y="${y + 3}" text-anchor="end"
      style="fill:${color}">${label}</text>
    <line x1="126" y1="${y}" x2="700" y2="${y}" stroke="#22314c"/>`;
  const blocked = (fromX, toX, y, label) => `<line x1="${fromX}" y1="${y}" x2="${toX + 7}" y2="${y}"
      stroke="#f87171" stroke-width="1.8" stroke-dasharray="4 3"/>
    <polygon points="${toX},${y} ${toX + 8},${y - 4} ${toX + 8},${y + 4}" fill="#f87171"/>
    <line x1="${(fromX + toX) / 2}" y1="${y - 10}" x2="${(fromX + toX) / 2}" y2="${y + 10}"
      stroke="#f87171" stroke-width="2.2"/>
    <text class="ord-lane" x="${(fromX + toX) / 2}" y="${y - 16}" text-anchor="middle"
      style="fill:#f87171">${label}</text>`;
  return `<svg class="model-svg" viewBox="0 0 720 292" xmlns="http://www.w3.org/2000/svg">
    <line x1="126" y1="32" x2="684" y2="32" stroke="#3b5578"/>
    <polygon points="690,32 682,28 682,36" fill="#3b5578"/>
    <text class="ord-lane" x="700" y="20" text-anchor="end">时间 →</text>

    ${lane(78, 'Posted（P）', '#fbbf24')}
    ${lane(148, 'Non-Posted（NP）', '#38bdf8')}
    ${lane(218, 'Completion（Cpl）', '#34d399')}

    <!-- P → P：后发的 MWr flag 不得超越先发的 MWr data -->
    ${blk(130, 78, 'MWr data', '#fbbf24')}
    ${blk(290, 78, 'MWr flag', '#fbbf24')}
    ${blocked(290, 224, 78, 'P 不得超越 P')}

    <!-- NP 可超越 P：防死锁 -->
    ${blk(130, 148, 'MRd', '#38bdf8')}
    <path d="M222,138 Q238,110 256,94" fill="none" stroke="#34d399" stroke-width="2" stroke-dasharray="5 4"/>
    <polygon points="259,90 248,95 256,102" fill="#34d399"/>
    <text class="ord-lane" x="268" y="120" style="fill:#34d399">NP 可超越 P</text>

    <!-- Cpl 必须能超越 NP；同 TxID 的 Cpl 不得互相超越 -->
    ${blk(130, 218, 'CplD #1', '#34d399')}
    ${blk(290, 218, 'CplD #2', '#34d399')}
    ${blocked(290, 224, 218, '同 TxID 不得超越')}
    <line x1="168" y1="204" x2="168" y2="166" stroke="#34d399" stroke-width="2" stroke-dasharray="5 4"/>
    <polygon points="168,162 163,170 173,170" fill="#34d399"/>
    <text class="ord-lane" x="180" y="184" style="fill:#34d399">Cpl 必须能超越 NP</text>

    <text class="ord-lane" x="126" y="252">绿色虚线 = 必须 / 允许超越（防死锁）；红色禁行条 = 不得超越（强序）</text>
    <text class="ord-lane" x="126" y="270">P→P 强序支撑生产者 / 消费者模型；不同 TC / VC 之间无排序要求</text>
  </svg>`;
}

/** Figure J-1 结构：RC（CPU + RAM dest）↔ Link ↔ EP（Status + Manager + RAM source）。 */
function producerConsumerSvg() {
  const DUR = 24;
  const box = (x, y, w, h, text, color) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="6"
      fill="#0c1729" stroke="${color}" stroke-width="1.4"/>
    <text class="ord-blk" x="${x + w / 2}" y="${y + h / 2 + 3}" text-anchor="middle" style="fill:${color}">${text}</text>`;
  const pulse = (t0, inner) => `<g opacity="0.4">
    <animate attributeName="opacity" values="0.4;0.4;1;1;0.4"
      keyTimes="0;${t0.toFixed(3)};${(t0 + 0.04).toFixed(3)};0.96;1"
      dur="${DUR}s" repeatCount="indefinite"/>${inner}</g>`;
  // 链路上的小报文框：沿 path 在 [t0,t1] 内移动，其余时间隐藏
  const msg = (text, color, path, t0, t1, w = 46) => {
    const a = t0.toFixed(3);
    const b = (t0 + 0.015).toFixed(3);
    const c = t1.toFixed(3);
    const d = Math.min(0.99, t1 + 0.015).toFixed(3);
    return `<g opacity="0">
      <animate attributeName="opacity" values="0;0;1;1;0;0"
        keyTimes="0;${a};${b};${c};${d};1" dur="${DUR}s" repeatCount="indefinite"/>
      <rect x="${-w / 2}" y="-9" width="${w}" height="18" rx="4" fill="#0c1729" stroke="${color}" stroke-width="1.3"/>
      <text class="ord-blk" x="0" y="3" text-anchor="middle" style="fill:${color}">${text}</text>
      <animateMotion dur="${DUR}s" repeatCount="indefinite" calcMode="linear"
        keyTimes="0;${a};${c};1" keyPoints="0;0;1;1" path="${path}"/>
    </g>`;
  };
  const port = (x, y, color) => `<circle cx="${x}" cy="${y}" r="3.4" fill="#0b1423"
      stroke="${color}" stroke-width="1.8"/>`;
  const comp = (x, y, w, h, title, sub, color) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="8"
      fill="#0c1729" stroke="${color}" stroke-width="1.5"/>
    <text class="ord-blk" x="${x + w / 2}" y="${y + h / 2 - 2}" text-anchor="middle" style="fill:${color}">${title}</text>
    <text class="ord-lane" x="${x + w / 2}" y="${y + h / 2 + 12}" text-anchor="middle" style="fill:${color}">${sub}</text>`;
  return `<svg class="model-svg" viewBox="0 0 720 460" xmlns="http://www.w3.org/2000/svg">
    <!-- RC / EP 边界 -->
    <rect x="16" y="56" width="276" height="324" rx="12" fill="rgba(30,58,95,0.14)"
      stroke="#2b4162" stroke-dasharray="7 5"/>
    <text class="ord-lane" x="28" y="74" style="fill:#8fb3d9">RC（CPU + RAM + Root Port）</text>
    <rect x="480" y="56" width="224" height="324" rx="12" fill="rgba(30,58,95,0.14)"
      stroke="#2b4162" stroke-dasharray="7 5"/>
    <text class="ord-lane" x="692" y="74" text-anchor="end" style="fill:#8fb3d9">EP（Endpoint）</text>

    <!-- RC：CPU / RAM(dest) / RP -->
    ${pulse(0.64, box(32, 78, 130, 60, 'CPU（Consumer）', '#38bdf8'))}
    ${box(32, 300, 130, 38, 'RAM（dest）', '#fbbf24')}
    ${comp(196, 78, 72, 278, 'RP', 'Root Port', '#a78bfa')}

    <!-- EP：EP 控制器 / Status / Manager / RAM(source) -->
    ${comp(500, 78, 60, 278, 'EP', 'Endpoint', '#a78bfa')}
    <rect x="576" y="86" width="120" height="38" rx="6" fill="#0c1729" stroke="#64748b" stroke-width="1.4">
      <animate attributeName="stroke" values="#64748b;#64748b;#34d399;#34d399;#64748b"
        keyTimes="0;0.64;0.71;0.96;1" dur="${DUR}s" repeatCount="indefinite"/>
    </rect>
    <text class="ord-blk" x="636" y="102" text-anchor="middle" style="fill:#94a3b8">Status Register</text>
    <text class="ord-blk" x="636" y="118" text-anchor="middle" style="fill:#94a3b8">flag = 0
      <animate attributeName="opacity" values="1;1;0;0;1" keyTimes="0;0.64;0.71;0.96;1"
        dur="${DUR}s" repeatCount="indefinite"/>
    </text>
    <text class="ord-blk" x="636" y="118" text-anchor="middle" style="fill:#34d399">flag = 1
      <animate attributeName="opacity" values="0;0;1;1;0" keyTimes="0;0.64;0.71;0.96;1"
        dur="${DUR}s" repeatCount="indefinite"/>
    </text>
    ${pulse(0.04, box(576, 176, 120, 40, 'Manager（Producer）', '#fbbf24'))}
    ${box(576, 300, 120, 38, 'RAM（source）', '#94a3b8')}

    <!-- Link：RP ↔ EP -->
    <rect x="268" y="84" width="232" height="260" rx="12" fill="rgba(30,58,95,0.12)"
      stroke="#2b4162" stroke-dasharray="6 4"/>
    <text class="ord-lane" x="376" y="76" text-anchor="middle" style="fill:#8fb3d9">Link（同一链路 · 双向）</text>

    <!-- RX：CPU → RP → EP → Status Register（y=96，端口 22px 间距） -->
    <line x1="162" y1="96" x2="570" y2="96" stroke="#38bdf8" stroke-width="1.6" stroke-dasharray="5 4"/>
    <polygon points="576,96 566,92 566,100" fill="#38bdf8"/>
    ${port(268, 96, '#a78bfa')}${port(500, 96, '#a78bfa')}
    ${msg('NP_S#1', '#38bdf8', 'M162,96 L544,96', 0.10, 0.22, 58)}
    ${msg('NP_S#2', '#38bdf8', 'M162,96 L544,96', 0.74, 0.84, 58)}

    <!-- Status ↔ Manager：读 flag -->
    <line x1="636" y1="124" x2="636" y2="172" stroke="#94a3b8" stroke-width="1.4" stroke-dasharray="3 3"/>
    <polygon points="636,176 632,168 640,168" fill="#94a3b8"/>
    <text class="ord-lane" x="610" y="152" text-anchor="end" style="fill:#94a3b8">读 flag</text>

    <!-- TX：Manager → EP → RP → RAM(dest)，P_D 与 CPL_S 共用 -->
    <path d="M636,216 L636,260 L560,260 L560,319 L500,319" fill="none" stroke="#fbbf24" stroke-width="1.4" stroke-dasharray="4 3"/>
    <line x1="500" y1="319" x2="162" y2="319" stroke="#94a3b8" stroke-width="1.6"/>
    <polygon points="162,319 172,315 172,323" fill="#94a3b8"/>
    ${port(500, 319, '#a78bfa')}${port(268, 319, '#a78bfa')}

    ${msg('P_D1', '#fbbf24', 'M500,319 L162,319', 0.03, 0.17, 40)}
    ${msg('P_D2', '#fbbf24', 'M500,319 L162,319', 0.30, 0.46, 40)}
    ${msg('P_D3', '#fbbf24', 'M500,319 L162,319', 0.46, 0.62, 40)}

    <!-- CPL_S：经 RP 内部上行到 CPU 右侧（与 RX 端口相距 22px） -->
    <path d="M500,319 L286,319 L286,118 L268,118 L196,118 L162,118" fill="none"
      stroke="#34d399" stroke-width="1.4" stroke-dasharray="4 3"/>
    <polygon points="162,118 170,114 170,122" fill="#34d399"/>
    ${port(268, 118, '#34d399')}
    ${msg('CPL#1·f0', '#34d399', 'M500,319 L286,319 L286,118 L268,118 L196,118 L162,118', 0.20, 0.52, 54)}
    ${msg('CPL#2·f1', '#34d399', 'M500,319 L286,319 L286,118 L268,118 L196,118 L162,118', 0.86, 0.99, 54)}

    <!-- 规则：CPL_S 不得越过 P_D -->
    <line x1="352" y1="310" x2="352" y2="328" stroke="#f87171" stroke-width="2.4"/>
    <text class="ord-lane" x="320" y="292" style="fill:#f87171">CPL_S 不得越过 P_D</text>
    <text class="ord-lane" x="300" y="364" style="fill:#7b93b1">P_D / CPL 共用 TX 方向；CPL#1→0，CPL#2→1</text>

    <!-- CPU ↔ RAM(dest)：Consumer 读目的数据 -->
    <line x1="90" y1="300" x2="90" y2="142" stroke="#38bdf8" stroke-width="1.4" stroke-dasharray="4 3"/>
    <polygon points="90,138 86,146 94,146" fill="#38bdf8"/>
    <text class="ord-lane" x="100" y="230" style="fill:#38bdf8">读 dest 数据</text>

    <!-- Manager ← RAM(source)；P_S 置 flag -->
    <line x1="600" y1="300" x2="600" y2="220" stroke="#94a3b8" stroke-width="1.4" stroke-dasharray="3 3"/>
    <polygon points="600,216 596,224 604,224" fill="#94a3b8"/>
    <line x1="660" y1="176" x2="660" y2="128" stroke="#fbbf24" stroke-width="1.6" stroke-dasharray="4 3"/>
    <polygon points="660,124 655,133 665,133" fill="#fbbf24"/>
    ${msg('P_S', '#fbbf24', 'M660,176 L660,126', 0.64, 0.70, 36)}

    <!-- 目的数据缓冲 -->
    <rect x="32" y="344" width="130" height="12" rx="4" fill="rgba(251,191,36,0.06)" stroke="#3a5578"/>
    <rect x="32" y="344" width="0" height="12" rx="4" fill="rgba(251,191,36,0.25)" stroke="#fbbf24">
      <animate attributeName="width" values="0;0;130;130;0" keyTimes="0;0.02;0.64;0.96;1"
        dur="${DUR}s" repeatCount="indefinite"/>
    </rect>
    <text class="ord-lane" x="32" y="372" style="fill:#7b93b1">目的数据缓冲（随 P_D 填充）</text>

    <text class="ord-lane" x="126" y="400">① Manager 读 RAM(source) → P_D #1–#3 经 RP/EP 的同一 TX lane 发往 RAM(dest)，可多个同时在途</text>
    <text class="ord-lane" x="126" y="420">② CPU 轮询 2 次：NP_S#1 早在 P_D 完成前发出 → CPL#1 返回 flag=0；P_S 置 1 后 NP_S#2 → CPL#2（最后）返回 flag=1</text>
    <text class="ord-lane" x="126" y="440">③ CPL 不超越 P_D，可与 P_D 夹杂；无关 CFG 读可置 RO=1，无法保证顺序时改用中断或分离地址</text>
  </svg>`;
}

function jTable() {
  const body = J_RULES.map(([text, tag], i) => `<tr>
    <td>${i + 1}</td><td>${esc(text)}</td>
    <td><span class="${J_REQ[tag][1]}">${J_REQ[tag][0]}</span></td></tr>`).join('');
  return `<div class="table-scroll" style="margin-top:8px">
    <table class="compare model-table j-table">
      <thead><tr><th>No.</th><th>规则（Table J-1 摘要）</th><th>系统需求</th></tr></thead>
      <tbody>${body}</tbody>
    </table>
  </div>`;
}

/** PCIe 事务排序模型：Table 2-42 矩阵、RO / IDO 例外与死锁避免。 */
export function orderingModel(ctx = {}) {
  const c = ordCounts(ctx.sim);
  return `<div class="model-head">
      <span class="model-badge">ORDERING · 事务排序</span>
      同一 TC 内：Posted ${c.p} · Non-Posted ${c.np} · Completion ${c.cpl}
    </div>

    ${sect('规则矩阵', 'PCIe 6.0 Table 2-42：行是后发事务、列是先发事务；只在同一 TC 内适用')}
    ${orderMatrix()}
    <p class="hint">Yes = 行必须能超越列（否则可能死锁）；Y/N = 无要求（可超越也可被阻塞）；No = 不得超越（生产者 / 消费者强序）。<br>
      a) 默认规则，b) RO / IDO 等例外条款。</p>

    ${sect('例外与边界', 'RO / IDO / 同一 TxID / 跨 TC · VC')}
    ${stateTable(['属性 / 条件', '作用', '条款'], ORD_EXCEPTIONS)}

    ${sect('直观模型', '三条队列之间的超越关系：绿色虚线表示允许 / 必须超越，红色禁行条表示不得超越')}
    ${demo(orderingSvg(), '箭头方向即“后发事务试图超越先发事务”；标注直接写在该路径旁边，与 Table 2-42 的单元一一对应。', [
    '<i class="sw amber"></i>Posted：MWr / Message，默认保持先后（RO / IDO 例外）。',
    '<i class="sw blue"></i>Non-Posted：MRd / CfgRd 等，可被 Completion 超越；能超越 Posted 是防死锁的前提。',
    '<i class="sw green"></i>Completion：必须能超越 Non-Posted；同一 TxID 之间保持顺序。',
    '跨 TC / VC 无排序要求，软件需用屏障或同一 TC 来保证顺序。',
  ])}

    ${sect('生产-消费者模型', 'PCIe 6.0 Figure J-1：Posted 数据与 Completion 之间的强序')}
    ${demo(producerConsumerSvg(), 'Figure J-1 结构：RC（CPU + RAM dest + RP）↔ EP（EP 控制器 + Status + Manager + RAM source）；24 秒慢放，CPL#1 夹在 P_D1 与 P_D2 之间，CPL 不超越 P_D，最后一次 CPL#2 携带 flag=1。', [
    '<i class="sw amber"></i>P_D：Posted 数据写，按顺序到达目的 RAM。',
    '<i class="sw blue"></i>NP_S：CPU 轮询状态寄存器（本例轮询 2 次：NP_S#1 / NP_S#2）。',
    '<i class="sw green"></i>CPL：状态读的完成；不越过已发出的 P_D，可夹杂其间，最后一次 CPL#2 返回 flag=1。',
    '无关流量（如配置读）可置 RO=1 允许超越；队列无法保证顺序时，改用中断或分离地址。',
  ])}
    <p class="hint">该强序只在同一 TC 内约束“生产者 → 消费者”序列；其他 P / Cpl 可置 RO=1、IDO=1 或使用不同 TC 摆脱约束。
      若某组件（如 RC 的 CPL 接收队列）绕过排序，必须用中断或把数据与 flag 放在不同地址来保证正确性。</p>

    ${sect('规则摘要', 'PCIe 6.0 Table J-1：9 条摘要规则及其背后的系统需求')}
    ${jTable()}
    <p class="hint">Deadlock Avoidance = 必须能超越；Producer-Consumer Model = 不得超越（强序）；Performance Optimization = 可选超越。</p>

    ${sect('形式化表示', '把排序规则写成偏序与可超越关系')}
    ${formula([
    'pass(row, col) ∈ {必须超越, 可超越, 不得超越}',
    '同一 TC：定义偏序 ≺_TC；TC₁ ≠ TC₂ ⇒ 无约束',
    '死锁避免：pass(NP, P) 与 pass(Cpl, NP) 不能同时为“不得超越”',
    '生产者 / 消费者：W(data) ≺ W(flag) 由 P→P 强序保证',
  ], '当前场景的 TLP 计数只统计发送方向（TX），用于对照三类事务；排序规则本身不改变仿真事件顺序。')}

    ${sect('与场景的对应')}
    <p class="model-assume">「内存写」场景是 Posted 请求，「内存读」场景是 Non-Posted 请求 + Completion，
      「设备枚举」场景包含 CfgRd（Read Request）与 CfgWr（NP with Data）。
      模型只解释排序规则与属性，不建模 VC 仲裁、Switch 内部队列深度与 Completion 合并；
      RO / IDO / PASID 的厂商实现差异不在展开范围内。</p>`;
}

/* ---------- DOE：数据对象交换（PCIe 6.2 §6.30） ---------- */

const DOE_REGS = [
  ['+00h', 'Capability Header'],
  ['+04h', 'Capabilities'],
  ['+08h', 'Control'],
  ['+0Ch', 'Status'],
  ['+10h', 'Write Data Mailbox'],
  ['+14h', 'Read Data Mailbox'],
];

const DOE_OBJECTS = [
  ['0001h / 00h', 'DOE Discovery', '必须实现；Index 00h 返回自身', '软件枚举本实例支持的类型'],
  ['0001h / 01h', 'CMA-SPDM', '承载 SPDM 消息', '设备身份认证与度量'],
  ['0001h / 02h', 'Secured CMA-SPDM', '承载 SPDM 安全会话', 'IDE_KM 等密钥管理的传输层'],
  ['0001h / 03h', 'CMA/SPDM + Connection ID', '多软件实体共享一个 DOE 实例', '第 4 DW 给出最大 Connection ID'],
  ['0001h / 04h', 'Secured CMA/SPDM + Connection ID', '安全会话 + Connection ID', '需同时支持 01h / 03h'],
  ['0001h / 05h', 'Async Message', '设备异步发起的数据对象', '第 4 DW 必选'],
];

const DOE_RULES = [
  ['完成时限', 'Go=1 后 1 s 内 Ready=1；否则 Error=1', '超时视为失败，软件可写 Abort 收尾'],
  ['中止', 'Control.Abort=1 → 清 Ready / Error（≤1 s）', 'Abort 是软件唯一的清错手段'],
  ['传输互斥', '一个数据对象传完前不得开始下一个', '多个 feature 需软件串行化'],
  ['FLR', 'FLR 中止进行中的传输；期间写邮箱丢弃、读邮箱 UR 或全 0', '复位后允许置 Error'],
  ['访问粒度', '邮箱读写必须全字节使能，每次 1 DW', '非全字节使能行为未定义'],
  ['P2P', 'DOE 依赖配置请求，不能直接用于 Function 间对等操作', '需要系统软件中继'],
  ['中断', '可选 MSI / MSI-X，不支持 INTx', 'Ready / Error 由 0 变 1 时触发'],
];

function doeChip(x, y, w, h, title, sub) {
  return `<g class="arch-link" data-arch="doe-feature" role="button" tabindex="0" aria-label="${title}">
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="6" fill="#0c1729" stroke="#3a5578"/>
    <text class="blk-title" x="${x + w / 2}" y="${y + 17}" text-anchor="middle">${title}</text>
    <text class="blk-expr" x="${x + w / 2}" y="${y + 32}" text-anchor="middle">${sub}</text>
  </g>`;
}

function doeArch() {
  const regY = 44;
  const regH = 168;
  const rows = DOE_REGS.map(([off, name], i) => {
    const yy = regY + 46 + i * 20;
    return `<line x1="198" y1="${yy - 13}" x2="360" y2="${yy - 13}" stroke="#22314c"/>
      <text class="blk-expr" x="200" y="${yy}" style="fill:#7b93b1">${off}</text>
      <text class="blk-title" x="238" y="${yy}" style="font-size:10px">${name}</text>`;
  }).join('');
  return `<svg class="model-svg" viewBox="0 0 720 300" xmlns="http://www.w3.org/2000/svg">
    <rect x="170" y="26" width="536" height="224" rx="14" fill="rgba(30,58,95,0.12)"
      stroke="#2b4162" stroke-dasharray="7 5"/>
    <text class="arch-note" x="180" y="42">设备 / Function（DOE 位于配置空间）</text>

    ${archBlock(12, 86, 144, 84, '系统固件 / 软件', 'CfgRd / CfgWr', '每次 1 DW', '', 'doe-sw')}
    ${archArrow(156, 186, 128, '', 'doe-cfg')}

    <g class="arch-link" data-arch="doe-regs" role="button" tabindex="0" aria-label="DOE 扩展能力寄存器">
      <rect x="190" y="${regY}" width="180" height="${regH}" rx="9" fill="#0c1729" stroke="#3a5578"/>
      <text class="blk-title" x="280" y="${regY + 20}" text-anchor="middle">DOE 扩展能力</text>
      <text class="blk-expr" x="280" y="${regY + 34}" text-anchor="middle">6 个 32-bit 寄存器</text>
      ${rows}
    </g>
    <text class="arch-label" x="196" y="${regY + regH + 16}" style="fill:#7b93b1">Go / Abort 在 +08h，Busy / Ready / Error 在 +0Ch</text>

    ${archArrow(370, 402, 128, 'DO', 'doe-object')}

    ${archBlock(404, 56, 168, 78, 'DOE 实例', '按 Vendor ID + Type 分发', '2 DW … 2^18 DW', 'hot', 'doe-engine')}
    ${doeChip(404, 146, 80, 44, 'Discovery', '00h · 必选')}
    ${doeChip(492, 146, 80, 44, 'CMA-SPDM', '01h / 02h')}
    ${doeChip(404, 194, 80, 44, 'Secured', '会话 / 密钥')}
    ${doeChip(492, 194, 80, 44, 'IDE_KM', '经安全会话')}

    ${archArrow(574, 618, 128, '', 'doe-io')}
    ${archBlock(620, 86, 84, 84, 'Function', '度量 / 密钥', '特性实现', '', 'doe-consumer')}

    <text class="arch-note" x="12" y="266">DOE 不产生 TLP：数据对象通过配置读写搬运，因此带宽低、逐 DW 往返，也不能直接做 Function 间 P2P。</text>
    <text class="arch-note" x="12" y="284">Discovery 负责枚举；CMA-SPDM / IDE_KM 负责认证与密钥；Async Message 允许设备主动上报。</text>
  </svg>`;
}

function doeFlowSvg() {
  const SW = 120;
  const DEV = 500;
  const msg = (y, t0, toDev, color, label) => {
    const a = t0.toFixed(3);
    const b = (t0 + 0.015).toFixed(3);
    const c = (t0 + 0.10).toFixed(3);
    const d = (t0 + 0.115).toFixed(3);
    const path = toDev ? `M${SW},${y} L${DEV},${y}` : `M${DEV},${y} L${SW},${y}`;
    return `${label ? `<text class="arch-label" x="${(SW + DEV) / 2}" y="${y - 7}" text-anchor="middle">${label}</text>` : ''}
      <g opacity="0">
      <animate attributeName="opacity" values="0;0;1;1;0;0"
        keyTimes="0;${a};${b};${c};${d};1" dur="10s" repeatCount="indefinite"/>
      <circle r="3" fill="${color}"><animateMotion dur="10s" repeatCount="indefinite" calcMode="linear"
        keyTimes="0;${a};${c};1" keyPoints="0;0;1;1" path="${path}"/></circle>
    </g>`;
  };
  const arrow = (y, color, toDev = true) => {
    const tip = toDev ? DEV : SW;
    const dir = toDev ? 1 : -1;
    return `<line x1="${SW}" y1="${y}" x2="${DEV}" y2="${y}" stroke="${color}" stroke-width="1.3"/>
      <polygon points="${tip},${y} ${tip - 7 * dir},${y - 3.5} ${tip - 7 * dir},${y + 3.5}" fill="${color}"/>`;
  };
  return `<svg class="model-svg" viewBox="0 0 720 270" xmlns="http://www.w3.org/2000/svg">
    <line x1="${SW}" y1="46" x2="${SW}" y2="226" stroke="#22314c" stroke-dasharray="4 4"/>
    <line x1="${DEV}" y1="46" x2="${DEV}" y2="226" stroke="#22314c" stroke-dasharray="4 4"/>
    <rect x="${SW - 72}" y="24" width="144" height="22" rx="6" fill="#0c1729" stroke="#3a5578"/>
    <text class="blk-title" x="${SW}" y="39" text-anchor="middle">系统固件 / 软件</text>
    <rect x="${DEV - 40}" y="24" width="80" height="22" rx="6" fill="#0c1729" stroke="#3a5578"/>
    <text class="blk-title" x="${DEV}" y="39" text-anchor="middle">DOE 实例</text>
    <text class="arch-label" x="20" y="140" style="fill:#7b93b1">时间 ↓</text>

    ${arrow(64, '#38bdf8')}${msg(64, 0.02, true, '#38bdf8', '① CfgWr DW0…DWn → Write Data Mailbox')}
    ${arrow(94, '#38bdf8')}${msg(94, 0.13, true, '#38bdf8', '② CfgWr Control.Go = 1')}
    <rect x="430" y="108" width="140" height="24" rx="6" fill="rgba(251,191,36,0.08)" stroke="#fbbf24"/>
    <text class="arch-label" x="500" y="124" text-anchor="middle" style="fill:#fbbf24">③ Busy=1 · 解析 / 执行特性</text>
    ${arrow(154, '#34d399', false)}${msg(154, 0.34, false, '#34d399', '④ Status.Ready=1（≤1 s，否则 Error=1）')}
    ${arrow(184, '#38bdf8')}${msg(184, 0.50, true, '#38bdf8', '⑤ CfgRd Read Data Mailbox ×N')}
    ${arrow(214, '#38bdf8')}${msg(214, 0.72, true, '#38bdf8', '⑥ 回写 Read Mailbox 确认 → 清 Ready')}

    <text class="arch-note" x="12" y="246">可选：Ready / Error 由 0 变 1 触发 MSI/MSI-X；任意时刻写 Abort=1 可在 1 s 内中止并清 Ready / Error。</text>
    <text class="arch-note" x="12" y="264">Discovery 是唯一必选特性：软件按 Index 递增查询，直到 Next Index = 00h 为止。</text>
  </svg>`;
}

/** DOE 数据对象交换模型：配置空间邮箱 + 请求/响应数据对象。 */
export function doeModel(ctx = {}) {
  const link = ctx.link || {};
  const gen = link.gen ?? 4;
  const width = link.width ?? 8;
  return `<div class="model-head">
      <span class="model-badge">DOE · 数据对象交换</span>
      Gen${gen} ×${width} · 走配置请求 · 每个数据对象 2 DW 起
    </div>

    ${sect('架构', '软件通过配置读写访问邮箱；DOE 实例按 Vendor ID + Type 把数据对象交给对应特性 · 点击方块查看细节')}
    ${doeArch()}

    ${sect('邮箱寄存器', 'DOE 扩展能力固定 24 B，数据靠两个邮箱逐 DW 搬运')}
    ${stateTable(['偏移', '寄存器', '作用'], [
    ['+00h', 'Capability Header', '扩展能力 ID、版本、Next Capability'],
    ['+04h', 'Capabilities', 'Capability Version、Interrupt Support、中断向量号'],
    ['+08h', 'Control', 'DOE Go（启动）、Abort（中止）、Interrupt Enable、Attention'],
    ['+0Ch', 'Status', 'DOE Busy、Data Object Ready、DOE Error、Interrupt Status'],
    ['+10h', 'Write Data Mailbox', '每写 1 DW 拼入一个数据对象；读完即清'],
    ['+14h', 'Read Data Mailbox', '每读 1 DW；读完最后 1 DW 后回写一次作为确认'],
  ])}
    <p class="hint">邮箱只支持 32-bit 全字节使能访问；一次数据对象传输就是 N 次配置写 + N 次配置读，天然是低带宽、高往返开销的路径。</p>

    ${sect('数据对象格式', 'DW0 说明「谁定义的、什么类型」，DW1 给出长度与 Connection ID')}
    ${stateTable(['字段', '位置', '含义'], [
    ['Vendor ID', 'DW0 [15:0]', '定义该数据对象类型的厂商；PCI-SIG 为 0001h'],
    ['Data Object Type', 'DW0 [23:16]', '类型编号，由 Vendor ID 对应的厂商定义'],
    ['Length', 'DW1 [17:0]', '以 DW 计，含头部 2 DW；0002h = 2 DW，0000h = 2^18 DW，0001h 非法'],
    ['Connection ID', 'DW1 [29:18]', '仅使用 Connection ID 的类型有效，其余保留'],
  ])}

    ${sect('PCI-SIG 数据对象类型', 'Vendor ID = 0001h')}
    ${stateTable(['ID', '名称', '说明', '典型用途'], DOE_OBJECTS)}
    <p class="hint">长度不匹配、长度过短或类型不支持时，整个数据对象被静默丢弃；长度偏长则只处理期望部分。Discovery 必须在索引 00h 出现，索引无效时返回 Vendor ID = FFFFh。</p>

    ${sect('动态演示', '一次请求 / 响应：写邮箱 → Go → Ready → 读邮箱 → 回写确认')}
    ${demo(doeFlowSvg(), '往返全部走配置请求，每一步都对应一次 Non-Posted 配置访问；设备侧处理超过 1 s 会置 Error 而不是 Ready。', [
    '<i class="sw blue"></i>写：软件逐 DW 填 Write Data Mailbox，最后一次写 Control.Go=1。',
    '<i class="sw amber"></i>处理：Busy=1，DOE 实例解析头部并交给特性实现；期间软件不应再写邮箱。',
    '<i class="sw green"></i>读：Ready=1 后逐 DW 读 Read Data Mailbox，读完回写一次让实例清 Ready。',
    '超时或错误：Error=1，必须由软件写 Abort=1 清除；FLR 也会中止进行中的传输。',
  ])}

    ${sect('协议约束', '时限、互斥、复位与拓扑限制')}
    ${stateTable(['约束', '规则', '后果'], DOE_RULES)}

    ${sect('数学公式', '把邮箱访问看成逐 DW 的往返，而不是突发传输')}
    ${formula([
    't_DO ≈ N_DW × t_CfgWr + t_proc + N_DW × t_CfgRd',
    't_CfgWr ≈ t_TLP + t_Completion（Non-Posted，逐 DW 串行）',
    '完成条件：t_proc ≤ 1 s，否则 Status.Error = 1',
    '有效吞吐 ≈ 4 B / (t_CfgWr + t_CfgRd) ≪ 链路带宽',
  ], `当前链路 Gen${gen} ×${width}：数据对象大小由 Length 决定，2 DW 到 2^18 DW。
     DOE 的价值在「可达性与标准化」，不在吞吐；大对象应交给普通内存 TLP。`)}

    ${sect('与场景的对应')}
    <p class="model-assume">DOE 复用「设备枚举」场景里的配置请求通路，是枚举完成后由固件 / 驱动发起的带内管理通道。
      本模拟器目前没有实现 DOE 邮箱寄存器与 SPDM 会话，也没有重放 DOE 事件；模型只做协议级讲解，
      不表示数据对象会出现在时间轴或事件日志里。DOE 也不能替代 TLP 数据通路。</p>`;
}

/* ---------- IDE：完整性与数据加密（PCIe 6.2 §6.33，TDISP 第 11 章） ---------- */

const IDE_FIELDS = [
  ['Byte 0 [7:4]', 'Fmt = 1001b', '端到端 TLP Prefix'],
  ['Byte 0 [3:0]', 'Type = 0010b', '标识 IDE Prefix'],
  ['Byte 1 [7:0]', 'PR_Sent_Counter', '非 UIO Non-Posted 请求 / 完成的重放计数；Posted 保留'],
  ['Byte 2 [7:0]', 'Stream_ID', 'IDE 流标识'],
  ['Byte 3 [7:4]', 'Sub-Stream[3:0]', '0000 Posted / 0001 Non-Posted / 0010 Completion / 0111 非 IDE 的 OHC-C'],
  ['Byte 3 [3]', 'P', '含 PCRC；仅当 M=1 才可置位'],
  ['Byte 3 [2]', 'M', '含 MAC；不聚合时必须为 1'],
  ['Byte 3 [1]', 'K', '密钥集：K0 / K1'],
  ['Byte 3 [0]', 'T', 'TLP 源自 TEE / TVM（TDISP 使用）'],
];

const IDE_CAP_STRUCT = [
  ['+00h', 'Extended Capability Header', 'Capability ID = 0030h，Capability Version = 1h'],
  ['+04h', 'IDE Capability Register', 'Link / Selective / Flow-Through 能力、算法、TC 数与流数'],
  ['+08h', 'IDE Control Register', 'bit2 = Flow-Through IDE Stream Enabled'],
  ['Link 块 ×0–8', 'Link IDE Stream Control + Status', '每个 TC 一个块（最多 8 个）'],
  ['Selective 块 ×0–255', 'Capability + Control + Status + RID / Address Association', '每个流一个块，最多 256 个'],
  ['RID 关联', 'Association Register 1 / 2', 'RID Limit / RID Base，Register 2 的 bit0 为 V'],
  ['地址关联', 'Association Register 1–3', 'Memory Base / Limit，Register 1 的 bit0 为 V'],
];

const IDE_CAP_BITS = [
  ['0', 'Link IDE Stream Supported', '存在 Link IDE 块'],
  ['1', 'Selective IDE Streams Supported', '存在 Selective IDE 块'],
  ['2', 'Flow-Through IDE Stream Supported', 'Switch / Root Port 可透传 Selective 流'],
  ['4', 'Aggregation Supported', '支持 TLP 聚合'],
  ['5', 'PCRC Supported', '支持明文 CRC'],
  ['6', 'IDE_KM Protocol Supported', '支持 IDE_KM 响应者角色'],
  ['7', 'Selective IDE for CfgReq Supported', '配置请求也可关联 Selective 流'],
  ['12:8', 'Supported Algorithms', '00000b = AES-GCM 256 密钥 / 96 b MAC'],
  ['15:13', 'Number of TCs Supported for Link IDE', '000b = 1 个 TC … 111b = 8 个 TC'],
  ['23:16', 'Number of Selective IDE Streams Supported', '0 = 1 条流 … 255 = 256 条流'],
];

const IDE_STREAM_CTRL = [
  ['0', 'Stream Enable', '置 1 后由 IDE_KM 触发；清 0 立即回 Insecure'],
  ['3:2 / 5:4 / 7:6', 'Tx Aggregation Mode NPR / PR / CPL', '00 不聚合 … 11 最多 8 个'],
  ['8', 'PCRC Enable', '含载荷的发送 TLP 必须带 PCRC'],
  ['9', 'Selective IDE for CfgReq Enable', '仅 Root Port 有效'],
  ['18:14', 'Selected Algorithm', '00000b = AES-GCM 256 / 96 b'],
  ['21:19', 'TC', '该流关联的 Traffic Class'],
  ['22', 'Default Stream', '仅 EP Upstream Port；同一 TC 只能一个'],
  ['23', 'TEE-Limited Stream', 'TDISP 增补：该流只允许 T=1 的 TLP'],
  ['31:24', 'Stream ID', '两个 Partner 端口必须一致'],
  ['Status 3:0', 'Stream State', '0000 = Insecure，0010 = Secure'],
  ['Status 31', 'Received Integrity Check Fail Message', 'RW1C；收到完整性检查失败消息'],
];

const IDE_KM_OBJS = [
  ['00h', 'QUERY', 'Req → Resp', '查询 PortIndex 对应端口的能力与配置'],
  ['01h', 'QUERY_RESP', 'Resp → Req', 'PortIndex / MaxPortIndex / Bus / Segment / DevFn + IDE 能力结构'],
  ['02h', 'KEY_PROG', 'Req → Resp', 'PortIndex + Stream ID + 子流 + RxTxB + Key Set + 256 b Key + 64 b IFV'],
  ['03h', 'KP_ACK', 'Resp → Req', 'Status：00 成功 / 01 长度错 / 02 PortIndex 不支持 / 03 字段不支持 / 04 失败'],
  ['04h', 'K_SET_GO', 'Req → Resp', '启用指定 Key Set；接收端必须先于发送端'],
  ['05h', 'K_SET_STOP', 'Req → Resp', '停用并销毁指定 Key Set'],
  ['06h', 'K_GOSTOP_ACK', 'Resp → Req', '确认可以接收下一条 IDE_KM 请求'],
];

const IDE_KM_RULES = [
  ['传输', '必须放在 Secured-SPDM 会话内；未安全传输的数据对象丢弃且不得响应'],
  ['Object ID', 'DW0 bits[7:0] = Protocol ID 00h（IDE）；bits[15:8] = Object ID 00h–06h'],
  ['PortIndex', '00h = 本端口；01h–FFh = 该端口代表的其它端口'],
  ['密钥', '256 b；每个 Sub-Stream × 方向独立；一条流共 6 把'],
  ['Key Set', 'K0 / K1 两套；初始建议 K=0；切换后旧 bank 失效直到重新编程'],
  ['时限', 'KP_ACK ≤1 s；K_SET_GO 后 10 ms 内开始用新键 / 可收新键；K_SET_STOP 10 ms 内销毁'],
  ['会话绑定', '同一条流的密钥必须由同一个 SPDM 会话编程；换会话须先销毁旧密钥并转 Insecure'],
  ['顺序', '先给两个 Partner 端口的接收端发 K_SET_GO，再给发送端发 K_SET_GO'],
  ['DOE 触发', '触发 IDE 的配置写先用非 IDE Completion 返回，再启动 IDE'],
];

const IDE_STREAMS = [
  ['Link IDE', '一条链路上某个 TC 的全部 TLP（Selective 关联的除外）', '无 Switch，或逐跳全部启用', '直连 RC ↔ EP'],
  ['Selective IDE', '按 Stream_ID / 地址等规则选定的 TLP', '可跨 Switch 逐跳建立，也可 EP ↔ EP', 'TDISP / P2P / 多租户'],
  ['Flow-Through Selective', 'Switch 只转发、不改写选定流', '跨 Switch 端到端', '把中间 Switch 排除出 TCB'],
];

const IDE_STATES = [
  ['Insecure', '流未建立，或检测到危及安全的条件', '端口必须阻止「本应加密」的 TLP 发出'],
  ['Ready', '配置完成、密钥已就绪（软件可见的概念子状态）', '硬件不跟踪，由系统软件判定'],
  ['Secure', 'Enable=1 且密钥、校验均正常', '正常收发 IDE TLP'],
  ['TEE Not Locked', '任一必需 IDE 流不在 Secure', 'TDISP 禁止 TDI 进入 RUN'],
  ['TEE Locked', '所有必需 IDE 流均为 Secure', '允许 TEE 访问设备接口'],
];

const IDE_ERRORS = [
  ['IDE Check Failed', 'MAC 校验失败、K 位 / 子流 / 序列等规则违例', '丢弃 TLP 并报错（AER 可选状态位）'],
  ['PCRC Check Failed', '解密后明文 CRC 不符，说明加解密逻辑出错', 'Non-Fatal；数据不应继续使用'],
  ['Misrouted IDE TLP', '流未使能、两端 Flit / Non-Flit 不一致或路由错误', '不转发、不产生 Completion'],
];

function ideDashed(x1, y1, x2, y2, color = '#a78bfa') {
  return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${color}"
    stroke-width="1.3" stroke-dasharray="4 4"/>`;
}

function ideArch(link) {
  const gen = link.gen ?? 4;
  const width = link.width ?? 8;
  const flit = link.flitMode ? 'FM · OHC-C + Trailer' : 'NFM · IDE Prefix';
  return `<svg class="model-svg" viewBox="0 0 720 310" xmlns="http://www.w3.org/2000/svg">
    <!-- 数据平面 -->
    ${archBlock(12, 42, 100, 84, 'TL 明文 TLP', 'Header + Data', 'A / P', '', 'ide-plain')}
    ${archArrow(112, 140, 84, '', 'ide-in')}
    ${archBlock(142, 42, 110, 84, 'IDE TX 引擎', 'AES-GCM', '加密 + 认证', 'hot', 'ide-gcm')}
    ${archArrow(252, 280, 84, '', 'ide-enc')}
    ${archBlock(282, 42, 118, 84, '线上 IDE TLP', flit, '4 B + 12 B', '', 'ide-wire')}
    ${archArrow(400, 436, 84, '', 'ide-link')}
    ${archBlock(438, 42, 96, 84, '物理链路', 'Retimer / Switch', '攻击面', '', 'ide-link2')}
    ${archArrow(534, 566, 84, '', 'ide-rx')}
    ${archBlock(568, 42, 140, 84, 'IDE RX 引擎', '校验 MAC → 解密', '失败即丢弃', '', 'ide-rx')}
    <text class="arch-note" x="12" y="140">数据平面：明文 TLP → AES-GCM 加密 → 线上（前缀 + 密文 + MAC）→ 对端校验并解密</text>

    <!-- 控制平面 -->
    <rect x="6" y="160" width="708" height="100" rx="12" fill="rgba(167,139,250,0.05)"
      stroke="#3b3358" stroke-dasharray="6 4"/>
    <text class="arch-note" x="16" y="176">控制平面：配置 IDE Cap / Stream Control → 认证 → 安全会话 → 密钥管理 → 启用流（虚线 = 配置 / 密钥，不是数据）</text>
    ${archBlock(12, 184, 132, 66, '系统固件 / 软件', '配置 IDE Cap / 流', '中央权威', '', 'ide-ctrl')}
    ${archArrow(144, 176, 217, '', 'ide-spdm')}
    ${archBlock(178, 184, 148, 66, 'DOE + CMA-SPDM', '认证 / 安全会话', '01h / 02h', '', 'ide-spdm2')}
    ${archArrow(326, 358, 217, '', 'ide-km')}
    ${archBlock(360, 184, 150, 66, 'IDE_KM', 'KEY_PROG / K_SET_GO', 'K_SET_STOP / ACK', 'hot', 'ide-km2')}
    ${archArrow(510, 542, 217, '', 'ide-keys')}
    ${archBlock(544, 184, 164, 66, '密钥库', '256 b × 3 子流 × Rx/Tx', 'K 位选择 bank', '', 'ide-keys2')}

    ${ideDashed(626, 184, 640, 140, '#a78bfa')}
    ${ideDashed(600, 184, 600, 140, '#a78bfa')}
    <text class="arch-label" x="652" y="152" text-anchor="end" style="fill:#c4b5fd">编程密钥 / 启停流</text>

    <text class="arch-note" x="10" y="278">当前配置：Gen${gen} ×${width} · ${flit}</text>
    <text class="arch-note" x="10" y="296">IDE 只保护两个 IDE 端点之间的链路；端口以内（片上）的隔离由 TEE / TDISP 负责，不在 IDE 范围内。</text>
  </svg>`;
}

function ideTlpSvg() {
  const box = (x, y, w, h, title, sub, color, key = '') => `<g class="arch-link"${key ? ` data-arch="${key}" role="button" tabindex="0"` : ''}>
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="5" fill="#0c1729" stroke="${color}"/>
    <text class="blk-title" x="${x + w / 2}" y="${y + 17}" text-anchor="middle">${title}</text>
    <text class="blk-expr" x="${x + w / 2}" y="${y + 31}" text-anchor="middle" style="fill:${color}">${sub}</text>
  </g>`;
  return `<svg class="model-svg" viewBox="0 0 720 270" xmlns="http://www.w3.org/2000/svg">
    <text class="arch-label" x="20" y="26" style="fill:#7b93b1">线上 IDE TLP（Non-Flit Mode）</text>
    ${box(20, 38, 92, 44, 'IDE Prefix', '4 B', '#38bdf8', 'ide-prefix')}
    ${box(116, 38, 148, 44, 'Header（A）', '认证不加密', '#a78bfa', 'ide-header')}
    ${box(268, 38, 210, 44, 'Data Payload → C', 'AES-GCM 加密', '#fbbf24', 'ide-payload')}
    ${box(482, 38, 62, 44, 'PCRC', '可选 4 B', '#94a3b8')}
    ${box(548, 38, 100, 44, 'MAC', '96 b = 12 B', '#34d399', 'ide-mac')}

    <line x1="20" y1="94" x2="264" y2="94" stroke="#a78bfa" stroke-width="1.2"/>
    <text class="arch-label" x="20" y="108" style="fill:#c4b5fd">A = Prefix ‖ Header（参与认证，不加密）</text>
    <line x1="268" y1="94" x2="478" y2="94" stroke="#fbbf24" stroke-width="1.2"/>
    <text class="arch-label" x="268" y="108" style="fill:#fbbf24">P → C（加密）；MAC 覆盖 A 与 C</text>

    <rect x="96" y="136" width="250" height="64" rx="9" fill="#0c1729" stroke="#3a5578"/>
    <text class="blk-title" x="221" y="156" text-anchor="middle">AES-GCM(K, IV)</text>
    <text class="blk-expr" x="221" y="172" text-anchor="middle">A → GHASH；P → CTR 加密</text>
    <text class="blk-val" x="221" y="188" text-anchor="middle">输出 C + 96 b MAC</text>
    <line x1="221" y1="112" x2="221" y2="132" stroke="#7dd3fc" stroke-width="1.3"/>
    <polygon points="221,136 217,128 225,128" fill="#7dd3fc"/>
    <text class="arch-label" x="230" y="126" style="fill:#7dd3fc">A + P</text>
    ${archArrow(346, 392, 168, 'C + MAC', 'ide-out')}

    <rect x="398" y="136" width="136" height="64" rx="9" fill="#0c1729" stroke="#34d399"/>
    <text class="blk-title" x="466" y="156" text-anchor="middle">对端校验</text>
    <text class="blk-expr" x="466" y="172" text-anchor="middle" style="fill:#34d399">MAC 一致 → 解密交付</text>
    <text class="blk-expr" x="466" y="188" text-anchor="middle" style="fill:#f87171">MAC 不符 → 丢弃 + 报错</text>

    <g opacity="0.4">
      <animate attributeName="opacity" values="0.25;0.25;1;1;0.25" keyTimes="0;0.35;0.42;0.72;0.8"
        dur="9s" repeatCount="indefinite"/>
      <text class="arch-label" x="556" y="122" style="fill:#f87171">攻击：改 1 bit / 删 TLP / 重排</text>
      <line x1="556" y1="128" x2="532" y2="140" stroke="#f87171" stroke-width="1.6" stroke-dasharray="4 3"/>
      <polygon points="530,141 538,134 540,142" fill="#f87171"/>
    </g>

    <text class="arch-note" x="20" y="228">每个 TLP 固定开销 = 4 B 前缀（FM 为 OHC-C）+ 12 B MAC；PCRC 另加 4 B。MAC 计入 Header Credit，不占 Data Credit。</text>
    <text class="arch-note" x="20" y="246">聚合 n 个 TLP 时 MAC 只算一次：开销 ≈ 4 + 12/n 字节/TLP，规范建议约 4 个一组。</text>
    <text class="arch-note" x="20" y="264">部分包头加密可把地址与字节使能移入 P，降低侧信道暴露，但路由所需字段仍保持明文。</text>
  </svg>`;
}

/** IDE Prefix（NFM）逐字节 / 逐位布局：1 DW = 4 B。 */
function idePrefixSvg() {
  const BX = [56, 206, 356, 506];
  const CW = 17;
  const cell = (x, y, color) => `<rect x="${x}" y="${y}" width="${CW - 1}" height="28" rx="2"
    fill="#0c1729" stroke="${color}"/>`;
  const bits = (x, y, n) => Array.from({ length: n }, (_, i) => `<text class="blk-val"
    x="${x + i * CW + (CW - 1) / 2}" y="${y - 5}" text-anchor="middle">${7 - i}</text>`).join('');
  const hex = (x, values) => values.map((v, i) => `<text class="blk-title"
    x="${x + i * CW + (CW - 1) / 2}" y="65" text-anchor="middle" style="font-size:10px">${v}</text>`).join('');

  const byte0 = `${cell(BX[0], 46, '#38bdf8')}${cell(BX[0] + CW, 46, '#38bdf8')}${cell(BX[0] + 2 * CW, 46, '#38bdf8')}${cell(BX[0] + 3 * CW, 46, '#38bdf8')}
    ${cell(BX[0] + 4 * CW, 46, '#a78bfa')}${cell(BX[0] + 5 * CW, 46, '#a78bfa')}${cell(BX[0] + 6 * CW, 46, '#a78bfa')}${cell(BX[0] + 7 * CW, 46, '#a78bfa')}
    ${hex(BX[0], ['1', '0', '0', '1', '0', '0', '1', '0'])}`;
  const byte1 = Array.from({ length: 8 }, (_, i) => cell(BX[1] + i * CW, 46, '#fbbf24')).join('');
  const byte2 = Array.from({ length: 8 }, (_, i) => cell(BX[2] + i * CW, 46, '#34d399')).join('');
  const byte3 = Array.from({ length: 4 }, (_, i) => cell(BX[3] + i * CW, 46, '#f472b6')).join('')
    + ['#22d3ee', '#22d3ee', '#22d3ee', '#22d3ee'].map((c, i) => cell(BX[3] + (4 + i) * CW, 46, c)).join('');

  return `<svg class="model-svg" viewBox="0 0 720 190" xmlns="http://www.w3.org/2000/svg">
    ${BX.map((x, i) => `<text class="arch-label" x="${x + 4 * CW - 4}" y="26" text-anchor="middle">+${i}</text>`).join('')}
    ${BX.map((x) => bits(x, 46, 8)).join('')}

    ${byte0}${byte1}${byte2}${byte3}

    <text class="blk-expr" x="${BX[0] + 2 * CW}" y="92" text-anchor="middle">Fmt = 1001b</text>
    <text class="blk-expr" x="${BX[0] + 6 * CW}" y="92" text-anchor="middle" style="fill:#c4b5fd">Type = 0010b</text>
    <text class="blk-expr" x="${BX[1] + 4 * CW}" y="92" text-anchor="middle" style="fill:#fbbf24">PR_Sent_Counter[7:0]</text>
    <text class="blk-expr" x="${BX[2] + 4 * CW}" y="92" text-anchor="middle" style="fill:#34d399">Stream_ID[7:0]</text>
    <text class="blk-expr" x="${BX[3] + 2 * CW}" y="92" text-anchor="middle" style="fill:#f472b6">Sub-Stream[3:0]</text>
    ${['P', 'M', 'K', 'T'].map((t, i) => `<text class="blk-expr" x="${BX[3] + (4 + i) * CW + (CW - 1) / 2}"
      y="92" text-anchor="middle" style="fill:#22d3ee">${t}</text>`).join('')}

    <text class="arch-note" x="56" y="122">Byte 3：P = PCRC · M = MAC · K = 密钥集（K0/K1）· T = TEE/TVM；M 在不聚合时必须为 1，P 只能在 M=1 时置位。</text>
    <text class="arch-note" x="56" y="140">Sub-Stream：0000 Posted · 0001 Non-Posted · 0010 Completion · 0111 含 OHC-C 但非 IDE 的 TLP。</text>
    <text class="arch-note" x="56" y="158">整前缀 1 DW = 4 B，必须位于所有其它 End-to-End Prefix 之前；Flit Mode 改用 OHC-C，MAC/PCRC 放在 Trailer。</text>
    <text class="arch-note" x="56" y="176">PR_Sent_Counter 只对非 UIO 的 Non-Posted 请求与完成有效，Posted 请求中该字段保留。</text>
  </svg>`;
}

/** IDE 模型：控制平面建立流，数据平面做 AES-GCM；并给出开销估算。 */
export function ideModel(ctx = {}) {
  const link = ctx.link || {};
  const gen = link.gen ?? 4;
  const width = link.width ?? 8;
  const flit = !!link.flitMode;
  const prefix = 4;
  const mac = 12;
  const mss = 256;
  const pctOf = (o) => `${(o / (mss + o) * 100).toFixed(1)}%`;
  const agg4 = prefix + mac / 4;
  return `<div class="model-head">
      <span class="model-badge">IDE · 完整性 / 数据加密</span>
      Gen${gen} ×${width} · ${flit ? 'FM：OHC-C + Trailer' : 'NFM：IDE Prefix + MAC'} · 密钥 256 b
    </div>

    ${sect('架构', '数据平面在 TL 与 DL 之间加解密；控制平面先认证、再编程密钥、最后启用流 · 点击方块查看细节')}
    ${ideArch(link)}

    ${sect('两种流的范围', 'Link IDE 保护整条链路；Selective IDE 只保护选定 TLP，可跨 Switch 逐跳建立')}
    ${stateTable(['类型', '保护对象', '部署边界', '典型用途'], IDE_STREAMS)}
    <p class="hint">同一对端口可以同时使用 Link IDE 与 Selective IDE：Selective 关联的 TLP 用该流的密钥，其余 TLP 用 Link IDE 的密钥。
      Selective IDE 不支持 I/O 请求；配置请求与完成可选保护；本地前缀在 Selective 流中不参与 MAC。</p>

    ${sect('IDE TLP 前缀布局（NFM）', 'IDE Prefix 固定 1 DW = 4 B，必须位于所有其它端到端前缀之前 · 逐字节 / 逐位')}
    ${demo(idePrefixSvg(), 'Byte 0 的 Fmt=1001b 表示端到端 TLP Prefix，Type=0010b 表示 IDE；Byte 3 低位是 P / M / K / T 四个标志。', [
    '<i class="sw blue"></i>Byte 0：Fmt / Type，接收端据此识别这是 IDE Prefix。',
    '<i class="sw amber"></i>Byte 1：PR_Sent_Counter，用于检测 Non-Posted 请求的重放 / 丢失。',
    '<i class="sw green"></i>Byte 2：Stream_ID，决定使用哪条流的密钥。',
    'Byte 3：Sub-Stream 选子流，P 带 PCRC、M 带 MAC、K 选密钥集、T 标记 TEE/TVM。',
  ])}
    ${stateTable(['字节 / 位', '字段', '含义'], IDE_FIELDS)}

    ${sect('动态演示', '明文进、密文出；对端先验 MAC 再解密，失败直接丢弃')}
    ${demo(ideTlpSvg(), 'A 是认证数据（前缀 + Header），P 是明文载荷；加密后只传 C 与 MAC。任何篡改都会让对端的 GHASH 结果不匹配。', [
    '<i class="sw blue"></i>IDE Prefix / OHC-C：告诉接收端「用哪个流、哪个子流、哪套密钥」。',
    '<i class="sw amber"></i>Payload 加密：AES-GCM 的 CTR 部分产生密文，长度不变。',
    '<i class="sw green"></i>MAC：96 b 认证标签，覆盖 A 与 C；对端校验通过后才解密交付。',
    'PCRC 用于发现加解密逻辑自身的故障，不替代 MAC；ECRC 与 IDE 不能同时使用。',
  ])}

    ${sect('IDE 扩展能力（IDE CAP）', '结构 ID 0030h、Version 1h；Header → Capability → Control → Link 块 ×0–8 → Selective 块 ×0–255')}
    ${stateTable(['部分', '关键内容', '说明'], IDE_CAP_STRUCT)}
    ${stateTable(['位', 'IDE Capability Register', '含义'], IDE_CAP_BITS)}
    ${stateTable(['位', 'Stream Control / Status 字段', '含义'], IDE_STREAM_CTRL)}
    <p class="hint">Stream Enable 清 0 会立即把流置回 Insecure；Selected Algorithm、PCRC、RID Base/Limit 与 V 位必须在 Enable 之前配置。
      Default Stream 只适用于 Endpoint Upstream Port，同一 TC 只能有一个默认流。</p>

    ${sect('IDE 密钥管理（IDE_KM）', '基于 SPDM 安全会话：QUERY → KEY_PROG ×6 → K_SET_GO（先 Rx 后 Tx）→ K_GOSTOP_ACK')}
    ${stateTable(['Object ID', '数据对象', '方向', '内容 / 作用'], IDE_KM_OBJS)}
    ${stateTable(['规则', '内容'], IDE_KM_RULES)}
    <p class="hint">KEY_PROG 的 Key 长度由 Selected Algorithm 决定（本版本为 256 b），IFV 为 64 b 且在建立流与换钥时从 0000_0001h 开始。
      两个 Key Set 支持不中断业务的热切换：先编程备用 bank，再翻转 K 位，旧 bank 在收到新键的 TLP 后失效。</p>

    ${sect('建立流程', '认证 → 安全会话 → 编程密钥 → 触发启用；IDE_KM 只是其中一个环节')}
    ${stateTable(['步骤', '做什么', '依靠'], [
    ['1. 身份', '确认两个 Partner 端口所在组件的身份与度量', 'CMA-SPDM / 平台策略 / 隐式信任'],
    ['2. 会话', '建立 SPDM 安全会话，保证密钥传输机密且完整', 'DOE 01h / 02h，或 MCTP'],
    ['3. 密钥', 'QUERY 读能力；对 3 个子流 × Rx/Tx 各发一次 KEY_PROG，收 KP_ACK', 'IDE_KM：256 b Key + 64 b IFV'],
    ['4. 启用', '先给两端发 K_SET_GO(Rx)，再发 K_SET_GO(Tx)，最后置 Stream Enable', '10 ms 内生效；K_GOSTOP_ACK 确认'],
  ])}
    <p class="hint">IDE_KM 的请求 / 响应本身必须放在 Secured-SPDM 里传递；未受保护的 IDE_KM 数据对象必须丢弃且不响应。
      每个流 3 个子流 × Rx/Tx 共 6 把密钥，收发与子流之间不得复用。</p>

    ${sect('状态与错误', '流状态决定能不能发；错误决定丢弃还是继续')}
    ${stateTable(['状态', '条件', '行为'], IDE_STATES)}
    ${stateTable(['错误', '触发', '处理'], IDE_ERRORS)}
    <p class="hint">K 位切换后接收端必须切到新密钥并作废旧 bank；同流其它子流不受影响。换钥不需要把流停下来。</p>

    ${sect('开销估算', '把 MAC 摊到每个 TLP 上，再和载荷比')}
    ${formula([
    'C = AES-GCM_Enc(K, IV, P)；MAC = GHASH_H(A, C) ⊕ E_K(J0)',
    `每 TLP 开销 = ${prefix} B 前缀 + ${mac} B MAC（+4 B PCRC）`,
    `聚合 4 个 TLP：开销 ≈ ${prefix} + ${mac}/4 = ${agg4.toFixed(1)} B/TLP`,
    `有效带宽 ≈ 链路带宽 × MSS / (MSS + 开销)`,
  ], `${mss} B 载荷时：不聚合 ${prefix + mac} B → ${pctOf(prefix + mac)}；聚合 4 个 ${agg4.toFixed(1)} B → ${pctOf(agg4)}。
     估算只含字节开销，不含加解密延迟、聚合等待与重传；Gen${gen} ×${width} 的线速为链路速率扣除编码开销后的值。`)}

    ${sect('与场景的对应')}
    <p class="model-assume">IDE 叠加在现有 TLP 通路之上：模型里的 Gen / Lane / Flit 配置跟随顶栏，但本模拟器不对真实 TLP 做 AES-GCM，
      也不生成 IDE Prefix / MAC，因此时间轴里不会有 IDE 事件。TDISP（第 11 章）用 T 位把 TLP 关联到 TVM，
      并要求受保护链路启用 IDE；IDE 只保证端口到端口的机密性与完整性，片上隔离与访问控制仍由 TSM / DSM 负责。</p>`;
}

/* ---------- TDISP：TEE 设备接口安全协议（PCIe 6.2 第 11 章） ---------- */

const TDISP_ROLES = [
  ['TVM', 'TEE 虚拟机', 'TDI 的拥有者；T 位 TLP 的归属方'],
  ['TSM', '主机侧 TEE 安全管理器', '发起 TDISP、绑定 IDE 流、代表 TVM 决策'],
  ['DSM', '设备侧安全管理器', '锁定 TDI 配置、执行 TDISP 请求'],
  ['TDI', 'TEE 设备接口', 'Function / PF / VF 中可分配给 TVM 的安全子集'],
  ['VMM / PF', '资源管理', '配置 TDI，但不在 TVM 的 TCB 内'],
];

const TDISP_STATES = [
  ['CONFIG_UNLOCKED', '默认状态；VMM 配置 TDI', '拒绝 T=1 的内存请求；STOP 可回到这里', '81h 82h 83h 85h 87h'],
  ['CONFIG_LOCKED', 'LOCK_INTERFACE 后锁定配置', '仍拒绝 T=1 请求；跟踪配置变化', '84h 85h 86h 87h'],
  ['RUN', 'START_INTERFACE 后运行', 'TVM 可访问；T=1 只能走绑定流', '84h 85h 87h 88h 89h 8Ah'],
  ['ERROR', '检测到安全违规', '不暴露机密数据；清理后经 STOP 回 UNLOCKED', '85h 87h'],
];

const TDISP_CONFIG_BITS = [
  ['Device Capabilities +04h bit30', 'TEE-IO Supported', '置 1 表示 Function 实现 TDISP；T 位按 TDISP 解释'],
  ['IDE Capability +04h bit24', 'TEE-Limited Stream Supported', '允许 Selective IDE 只承载 T=1 的 TLP'],
  ['Selective IDE Stream Control bit23', 'TEE-Limited Stream', 'Enable 后变 RO；仅 T=1 的 TLP 可关联该流'],
  ['IDE Prefix / OHC-C Sub-Stream', '000 / 001 / 010 / 0111', 'Posted / Non-Posted / Completion / 非 IDE 的 OHC-C'],
];

const TDISP_CAPS = [
  ['DSM_CAPS', '4 B', 'DSM 能力标志，当前保留（全 0）'],
  ['REQ_MSGS_SUPPORTED', '16 B', '请求码位图：bit index = 请求码 − 80h'],
  ['LOCK_INTERFACE_FLAGS_SUPPORTED', '2 B', '设备支持的 LOCK FLAGS 子集'],
  ['DEV_ADDR_WIDTH', '1 B', '设备地址位数；52 表示支持 Address[51:0]'],
  ['NUM_REQ_THIS', '1 B', '单个 TDI 允许的未完成请求数'],
  ['NUM_REQ_ALL', '1 B', '该 DSM 下所有 TDI 允许的未完成请求数'],
];

const TDISP_LOCK_FLAGS = [
  ['NO_FW_UPDATE', '1 = 锁定 / 运行期间禁止固件更新', '升级前必须先 STOP 回 CONFIG_UNLOCKED'],
  ['System CLS', '0 = 64 B，1 = 128 B', '与 LN Requester 的 Cache Line Size 校验一致'],
  ['LOCK_MSIX', '锁定 MSI-X Table 与 PBA', '未锁定则不得出现在 DEVICE_INTERFACE_REPORT 中'],
  ['BIND_P2P', '允许后续 BIND_P2P_STREAM', '需同时给出有效的 P2P 地址掩码'],
  ['ALL_REQUEST_REDIRECT', '所有 ATS 已翻译请求上送 RC 做访问检查', '防止 TDI 内部地址绕过访问控制'],
];

const TDISP_REPORT = [
  ['INTERFACE_INFO', 'bit0 禁止固件更新；bit1 无 PASID DMA；bit2 有 PASID DMA；bit3 ATS；bit4 PRS'],
  ['MSI_X_MESSAGE_CONTROL', 'MSI-X 未支持或 Table 未锁定时必须为 0'],
  ['LNR_CONTROL / TPH_CONTROL', '对应能力未支持，或 MSI-X 未锁定时必须为 0'],
  ['MMIO_RANGE_COUNT', '报告中的 MMIO 范围个数 N'],
  ['MMIO_RANGE', '每项 16 B：起始 4K 页（加 MMIO_REPORTING_OFFSET）+ 页数 + 属性'],
  ['Range 属性', 'bit0 MSI-X Table；bit1 PBA；bit2 IS_NON_TEE_MEM；bit3 可更新；bits31:16 Range ID'],
];

const TDISP_LOCK_ERRORS = [
  ['INTERFACE_ID 不属于该设备', 'INVALID_INTERFACE（0101h）'],
  ['TDI 不在 CONFIG_UNLOCKED', 'INVALID_INTERFACE_STATE（0004h）'],
  ['默认流不匹配 / 子流密钥缺失 / 密钥非本 SPDM 会话 / 多个默认流 / 非 TC0', 'INVALID_REQUEST（0001h）'],
  ['PF BAR、ROM、VF BAR 重叠，或 Resizable BAR 尺寸不支持', 'INVALID_DEVICE_CONFIGURATION（0104h）'],
  ['Phantom Functions、页大小、CLS、TPH ST 模式不支持', 'INVALID_DEVICE_CONFIGURATION（0104h）'],
];

const TDISP_START_STOP = [
  ['START 86h', 'nonce 必须等于 LOCK 生成值，TDI 必须在 CONFIG_LOCKED；成功后销毁 nonce', 'INVALID_NONCE / INVALID_INTERFACE_STATE'],
  ['STOP 87h', '中止在途操作、DMA 完成或中止、ATS 失效、PRI 收尾、擦除机密、回收密钥', '完成后回 CONFIG_UNLOCKED'],
];

const TDISP_MSGS = [
  ['81h', 'GET_TDISP_VERSION', 'N/A', '读版本；V1.0 编码为 10h'],
  ['82h', 'GET_TDISP_CAPABILITIES', 'N/A', '读协议能力'],
  ['83h', 'LOCK_INTERFACE_REQUEST', 'CONFIG_UNLOCKED', '锁定配置；携带 IDE Stream ID 与 nonce'],
  ['84h', 'GET_DEVICE_INTERFACE_REPORT', 'CONFIG_LOCKED / RUN', '返回 TDI 报告供 TVM 评估'],
  ['85h', 'GET_DEVICE_INTERFACE_STATE', '所有状态', '查询 TDI 当前状态'],
  ['86h', 'START_INTERFACE_REQUEST', 'CONFIG_LOCKED', '校验 nonce，把 TDI 置入 RUN'],
  ['87h', 'STOP_INTERFACE_REQUEST', '所有状态', '清理机密数据并回到 CONFIG_UNLOCKED'],
  ['88h / 89h', 'BIND / UNBIND_P2P_STREAM', 'RUN', '绑定 / 解绑 P2P 用的 Selective IDE 流'],
  ['8Ah', 'SET_MMIO_ATTRIBUTE_REQUEST', 'RUN', '更新指定 MMIO 范围的属性'],
];

const TDISP_TLP_RULES = [
  ['T 位', 'T=1 表示 TLP 属于 TVM', '只有绑定到该 TDI 的 IDE 流可承载；Completion 的 T 位必须与请求一致'],
  ['Requester 请求', 'CONFIG_LOCKED / RUN 才可发 T=1', '未绑定 P2P 的 TLP 必须走锁定时的 default stream'],
  ['内存读', '仅 RUN，且 T=1', '完成后仍须 RUN 才处理，否则拒绝'],
  ['内存写', '仅 RUN，且 T=1', 'MSI / MSI-X 中断按下一行处理'],
  ['MSI / MSI-X', 'MSI 与未锁定的 MSI-X 用 T=0；已锁定并报告的 MSI-X 用 T=1', 'CONFIG_LOCKED 只允许 T=0 的中断'],
  ['Completer 规则', 'IS_NON_TEE_MEM=0 的内存必须同时满足 T=1、RUN、绑定流', '任一条件不满足即拒绝'],
  ['I/O 请求', 'TDI 不得依赖 I/O 资源', '避免绕过 MMIO / DMA 访问控制'],
  ['ATS / PRI', '失效请求、失效完成、Page Request、PRG 按第 11.4.10 节', 'T 位与流绑定规则同样适用'],
  ['P2P', '仅 RUN；需 ATS + 绑定的 Selective IDE 流', 'TSM 与 VMM 协调 ACS 重定向'],
];

const TDISP_ERRORS = [
  ['配置变更', '锁定后 TDI 配置被修改', '转 ERROR'],
  ['FLR', '对 TDI 做功能级复位', '转 ERROR；PF 复位影响下属 VF TDI'],
  ['Requester ID 改变', '身份不再可信', '转 ERROR'],
  ['IDE 流 Insecure', '绑定到 TDI 的流失去安全状态', '转 ERROR'],
  ['不可恢复的数据完整性错误', '中毒 TLP 等无法恢复的错误', '转 ERROR'],
];

function tdispBox(x, y, w, h, title, sub, color, key) {
  const ty = y + Math.round(h * 0.38);
  const sy = y + Math.round(h * 0.62);
  return `<g class="arch-link" data-arch="${key}" role="button" tabindex="0" aria-label="${title}">
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="8" fill="#0c1729" stroke="${color}"/>
    <text class="blk-title" x="${x + w / 2}" y="${ty}" text-anchor="middle">${title}</text>
    <text class="blk-expr" x="${x + w / 2}" y="${sy}" text-anchor="middle" style="fill:${color}">${sub}</text>
  </g>`;
}

function tdispArch() {
  return `<svg class="model-svg" viewBox="0 0 720 470" xmlns="http://www.w3.org/2000/svg">
    <!-- Host -->
    <rect x="8" y="28" width="704" height="146" rx="14" fill="rgba(30,58,95,0.12)"
      stroke="#2b4162" stroke-dasharray="7 5"/>
    <text class="arch-note" x="18" y="42">TEE I/O Capable Host</text>

    ${tdispBox(20, 44, 96, 42, 'VMM', '资源分配', '#94a3b8', 'tdisp-vmm')}
    ${tdispBox(128, 44, 96, 42, 'Legacy VM', '信任 VMM', '#94a3b8', 'tdisp-legacy')}
    ${tdispBox(236, 44, 96, 42, 'TVM', 'TEE 虚拟机', '#38bdf8', 'tdisp-tvm')}
    ${tdispBox(344, 44, 96, 42, 'TVM', 'TEE 虚拟机', '#38bdf8', 'tdisp-tvm2')}
    ${tdispBox(456, 44, 236, 42, 'TEE Security Manager（TSM）', '认证 · TDISP · IDE 密钥', '#a78bfa', 'tdisp-tsm')}

    ${tdispBox(20, 104, 140, 42, 'TEE memory', '机密 / 可选完整性', '#34d399', 'tdisp-mem')}
    ${tdispBox(172, 104, 140, 42, 'Non-TEE memory', '无机密性保证', '#94a3b8', 'tdisp-mem2')}
    ${tdispBox(324, 104, 140, 42, 'TA / IOMMU', 'HPA → TDI', '#a78bfa', 'tdisp-ta')}
    <text class="arch-label" x="480" y="130" style="fill:#7b93b1">HPA · RID / PASID</text>

    <line x1="284" y1="88" x2="348" y2="102" stroke="#38bdf8" stroke-width="1.3"/>
    <polygon points="352,104 344,100 347,93" fill="#38bdf8"/>
    <line x1="392" y1="88" x2="392" y2="100" stroke="#38bdf8" stroke-width="1.3"/>
    <polygon points="392,104 388,96 396,96" fill="#38bdf8"/>
    <path d="M90,146 L90,158 L394,158 L394,150" fill="none" stroke="#34d399" stroke-width="1.3"/>
    <polygon points="394,146 390,154 398,154" fill="#34d399"/>
    <text class="arch-label" x="240" y="170" text-anchor="middle" style="fill:#34d399">MMIO / DMA</text>

    <!-- Fabric -->
    <rect x="8" y="186" width="704" height="52" rx="12" fill="rgba(56,189,248,0.05)"
      stroke="#2b4162" stroke-dasharray="5 4"/>
    <text class="arch-note" x="360" y="204" text-anchor="middle">PCIe Fabric（Switches need not be trusted）</text>
    <text class="arch-note" x="360" y="221" text-anchor="middle">数据面必须 IDE；管理面走 SPDM / TDISP 安全会话</text>

    <g class="arch-link" data-arch="tdisp-msg" role="button" tabindex="0" aria-label="SPDM / TDISP 安全会话">
      <line x1="574" y1="88" x2="574" y2="264" stroke="#a78bfa" stroke-width="1.4" stroke-dasharray="6 4"/>
      <polygon points="574,268 570,260 578,260" fill="#a78bfa"/>
    </g>
    <text class="arch-label" x="582" y="170" style="fill:#c4b5fd">SPDM / TDISP（DOE）</text>

    <g class="arch-link" data-arch="tdisp-data" role="button" tabindex="0" aria-label="MMIO / DMA 数据通路">
      <path d="M450,148 L450,178 L650,178 L650,262" fill="none" stroke="#22d3ee" stroke-width="1.4"/>
      <polygon points="650,266 646,258 654,258" fill="#22d3ee"/>
    </g>
    <text class="arch-label" x="642" y="212" text-anchor="end" style="fill:#22d3ee">MMIO / DMA + IDE</text>

    <!-- Device -->
    <rect x="8" y="250" width="704" height="180" rx="14" fill="rgba(30,58,95,0.12)"
      stroke="#2b4162" stroke-dasharray="7 5"/>
    <text class="arch-note" x="18" y="264">TEE I/O Capable Device</text>

    ${tdispBox(20, 274, 96, 42, 'PF', '管理接口', '#f87171', 'tdisp-pf')}
    ${tdispBox(128, 274, 96, 42, 'TDI', 'TDISP 接口', '#34d399', 'tdisp-tdi')}
    ${tdispBox(236, 274, 96, 42, 'TDI', 'TDISP 接口', '#34d399', 'tdisp-tdi2')}
    ${tdispBox(344, 274, 96, 42, 'TDI', 'TDISP 接口', '#34d399', 'tdisp-tdi3')}
    ${tdispBox(456, 274, 140, 42, 'DSM', '设备侧信任代理', '#a78bfa', 'tdisp-dsm')}
    ${tdispBox(608, 274, 84, 42, 'ATC', 'ATS 缓存', '#a78bfa', 'tdisp-atc')}

    <line x1="116" y1="295" x2="124" y2="295" stroke="#f87171" stroke-width="1.3" stroke-dasharray="4 3"/>
    <line x1="452" y1="295" x2="444" y2="295" stroke="#a78bfa" stroke-width="1.4"/>
    <polygon points="440,295 448,291 448,299" fill="#a78bfa"/>

    <g class="arch-link" data-arch="tdisp-statechip" role="button" tabindex="0" aria-label="TDISP 状态">
      <rect x="128" y="326" width="96" height="30" rx="6" fill="#0c1729" stroke="#3a5578"/>
      <text class="blk-expr" x="176" y="345" text-anchor="middle">TDISP state</text>
      <rect x="236" y="326" width="96" height="30" rx="6" fill="#0c1729" stroke="#3a5578"/>
      <text class="blk-expr" x="284" y="345" text-anchor="middle">TDISP state</text>
      <rect x="344" y="326" width="96" height="30" rx="6" fill="#0c1729" stroke="#3a5578"/>
      <text class="blk-expr" x="392" y="345" text-anchor="middle">TDISP state</text>
    </g>

    <g class="arch-link" data-arch="tdisp-cert" role="button" tabindex="0" aria-label="设备证书与私钥">
      <rect x="456" y="326" width="236" height="52" rx="8" fill="#0c1729" stroke="#a78bfa" stroke-dasharray="4 3"/>
      <text class="blk-title" x="574" y="344" text-anchor="middle">ModelCert · per-part DevPrivKey</text>
      <text class="blk-expr" x="574" y="360" text-anchor="middle" style="fill:#c4b5fd">DevCert（设备身份与度量）</text>
    </g>

    <text class="arch-note" x="20" y="404">PF 由 VMM 中的 PF 驱动管理，不在 TVM 的 TCB 内；TDI 可以是整个设备、非 IOV Function、PF（含下属 VF）或单个 VF。</text>
    <text class="arch-note" x="20" y="422">TDI 在任何时刻只有一个 TDISP 状态；DSM 独立于 PF，负责锁定、报告、启动、停止与配置跟踪。</text>

    <!-- 图例 -->
    <rect x="20" y="448" width="10" height="8" rx="2" fill="#38bdf8"/>
    <text class="arch-label" x="36" y="456" style="fill:#7dd3fc">在 TVM 的 TCB（接受设备的 TVM）</text>
    <rect x="240" y="448" width="10" height="8" rx="2" fill="#34d399"/>
    <text class="arch-label" x="256" y="456" style="fill:#6ee7b7">在所有 TVM 的 TCB</text>
    <rect x="430" y="448" width="10" height="8" rx="2" fill="#f87171"/>
    <text class="arch-label" x="446" y="456" style="fill:#fca5a5">不在 TVM 的 TCB</text>
  </svg>`;
}

function tdispStateSvg() {
  const box = (x, y, title, sub, codes, color) => `<rect x="${x}" y="${y}" width="150" height="74" rx="9"
      fill="#0c1729" stroke="${color}"/>
    <text class="blk-title" x="${x + 75}" y="${y + 20}" text-anchor="middle">${title}</text>
    <text class="blk-expr" x="${x + 75}" y="${y + 38}" text-anchor="middle" style="fill:${color}">${sub}</text>
    <text class="blk-val" x="${x + 75}" y="${y + 58}" text-anchor="middle">可收：${codes}</text>`;
  return `<svg class="model-svg" viewBox="0 0 720 330" xmlns="http://www.w3.org/2000/svg">
    ${box(30, 88, 'CONFIG_UNLOCKED', '默认 / VMM 配置', '81h 82h 83h 85h 87h', '#94a3b8')}
    ${box(270, 88, 'CONFIG_LOCKED', '配置已锁定', '84h 85h 86h 87h', '#fbbf24')}
    ${box(510, 88, 'RUN', 'TVM 可访问', '84h 85h 87h 88h 89h 8Ah', '#34d399')}
    ${box(270, 210, 'ERROR', '安全违规', '85h 87h', '#f87171')}

    ${archArrow(180, 266, 125, 'LOCK 83h', 'tdisp-lock')}
    ${archArrow(420, 506, 125, 'START 86h', 'tdisp-start')}

    <line x1="345" y1="162" x2="345" y2="206" stroke="#f87171" stroke-width="1.4"/>
    <polygon points="345,210 341,202 349,202" fill="#f87171"/>
    <text class="arch-label" x="352" y="188" style="fill:#f87171">错误</text>

    <line x1="585" y1="162" x2="432" y2="208" stroke="#f87171" stroke-width="1.3" stroke-dasharray="4 3"/>
    <polygon points="428,210 437,208 434,201" fill="#f87171"/>
    <text class="arch-label" x="522" y="194" style="fill:#f87171">错误</text>

    <path d="M270,247 C170,247 105,215 105,166" fill="none" stroke="#38bdf8" stroke-width="1.4"/>
    <polygon points="105,162 101,170 109,170" fill="#38bdf8"/>
    <text class="arch-label" x="122" y="262" style="fill:#7dd3fc">STOP 87h</text>

    <text class="arch-note" x="30" y="316">CONFIG_LOCKED / RUN = locked；CONFIG_UNLOCKED / ERROR = unlocked。STOP 可从任意状态回到 CONFIG_UNLOCKED。</text>
  </svg>`;
}

function tdispFlowSvg() {
  const TSM = 170;
  const DSM = 560;
  const rows = [
    [64, '① GET_TDISP_VERSION (81h)'],
    [98, '② GET_TDISP_CAPABILITIES (82h)'],
    [132, '③ LOCK_INTERFACE_REQUEST (83h) · IDE Stream ID + nonce'],
    [166, '④ GET_DEVICE_INTERFACE_REPORT (84h)'],
    [200, '⑤ START_INTERFACE_REQUEST (86h) · 校验 nonce'],
  ];
  const step = (y, i, label) => {
    const t0 = 0.04 + i * 0.12;
    const a = t0.toFixed(3);
    const b = (t0 + 0.012).toFixed(3);
    const c = (t0 + 0.07).toFixed(3);
    const d = (t0 + 0.082).toFixed(3);
    return `<line x1="${TSM}" y1="${y}" x2="${DSM}" y2="${y}" stroke="#38bdf8" stroke-width="1.3"/>
      <polygon points="${DSM},${y} ${DSM - 7},${y - 3.5} ${DSM - 7},${y + 3.5}" fill="#38bdf8"/>
      <text class="arch-label" x="${(TSM + DSM) / 2}" y="${y - 7}" text-anchor="middle">${label}</text>
      <g opacity="0">
        <animate attributeName="opacity" values="0;0;1;1;0;0"
          keyTimes="0;${a};${b};${c};${d};1" dur="9s" repeatCount="indefinite"/>
        <circle r="3" fill="#38bdf8"><animateMotion dur="9s" repeatCount="indefinite" calcMode="linear"
          keyTimes="0;${a};${c};1" keyPoints="0;0;1;1" path="M${TSM},${y} L${DSM},${y}"/></circle>
      </g>`;
  };
  const tail = (y) => `<line x1="${TSM}" y1="${y}" x2="${DSM}" y2="${y}" stroke="#34d399" stroke-width="1.3"/>
    <polygon points="${DSM},${y} ${DSM - 7},${y - 3.5} ${DSM - 7},${y + 3.5}" fill="#34d399"/>
    <text class="arch-label" x="${(TSM + DSM) / 2}" y="${y - 7}" text-anchor="middle" style="fill:#34d399">⑦ STOP_INTERFACE_REQUEST (87h) → CONFIG_UNLOCKED</text>`;
  return `<svg class="model-svg" viewBox="0 0 720 330" xmlns="http://www.w3.org/2000/svg">
    <line x1="${TSM}" y1="44" x2="${TSM}" y2="288" stroke="#22314c" stroke-dasharray="4 4"/>
    <line x1="${DSM}" y1="44" x2="${DSM}" y2="288" stroke="#22314c" stroke-dasharray="4 4"/>
    <rect x="${TSM - 40}" y="20" width="80" height="22" rx="6" fill="#0c1729" stroke="#a78bfa"/>
    <text class="blk-title" x="${TSM}" y="35" text-anchor="middle">TSM</text>
    <rect x="${DSM - 40}" y="20" width="80" height="22" rx="6" fill="#0c1729" stroke="#a78bfa"/>
    <text class="blk-title" x="${DSM}" y="35" text-anchor="middle">DSM</text>

    ${rows.map(([y, label], i) => step(y, i, label)).join('')}
    <rect x="410" y="222" width="270" height="24" rx="6" fill="rgba(52,211,153,0.08)" stroke="#34d399"/>
    <text class="arch-label" x="545" y="238" text-anchor="middle" style="fill:#34d399">⑥ RUN：T=1 的 TLP 只走绑定到 TDI 的 IDE 流</text>
    ${tail(268)}

    <text class="arch-note" x="12" y="310">每条请求都有对应响应；状态不合法或请求码不支持时返回 TDISP_ERROR（7Fh）。</text>
  </svg>`;
}

/** TDISP 模型：TSM / DSM 管理 TDI 状态机，并用 IDE + T 位承载 TVM 数据。 */
export function tdispModel(ctx = {}) {
  const link = ctx.link || {};
  const gen = link.gen ?? 4;
  const width = link.width ?? 8;
  const flit = link.flitMode ? 'OHC-C' : 'IDE Prefix';
  return `<div class="model-head">
      <span class="model-badge">TDISP · TEE 设备接口</span>
      Gen${gen} ×${width} · ${flit} 的 T 位 · TDISP V1.0（10h）
    </div>

    ${sect('架构', '按 Figure 11-2 组织：VMM / Legacy VM 不在 TVM 的 TCB，TVM 只信任 TSM；设备侧 PF 不受信任，DSM 管理 TDI · 点击方块查看细节')}
    ${tdispArch()}
    <p class="hint">信任边界（图例）：蓝色 = 只在接受设备的 TVM 的 TCB；绿色 = 在所有 TVM 的 TCB；灰色 / 红色 = 不在 TVM 的 TCB。
      TVM 的 MMIO 请求经 TA 用 HPA 路由到 TDI；TDI 发出的请求带 RID（可选 PASID），T 位把它们关联到 TVM。</p>

    ${sect('角色分工', '谁在 TVM 的信任边界内，谁只负责资源管理')}
    ${stateTable(['角色', '定位', '职责'], TDISP_ROLES)}
    <p class="hint">TSM 的职责：分配内存 / CPU / TDI、维护 IOMMU 等访问控制、用 TDISP 管理 TDI 状态、建立并刷新 IDE 密钥。
      DSM 的职责：设备身份认证与度量、编程 IDE 密钥、锁定 / 报告 / 附加 / 分离 TDI、隔离 TVM 数据。</p>

    ${sect('能力与配置（.cap）', 'TDISP 能力由配置位与 TDISP_CAPABILITIES 共同描述')}
    ${stateTable(['位置', '字段', '含义'], TDISP_CONFIG_BITS)}
    ${stateTable(['字段', '大小', '含义'], TDISP_CAPS)}
    <p class="hint">REQ_MSGS_SUPPORTED 的 bit index 等于请求码减 80h；未置位的请求码必须返回 UNSUPPORTED_REQUEST。
      DEV_ADDR_WIDTH 让 TSM 知道设备能寻址多少位，NUM_REQ_THIS / NUM_REQ_ALL 限制未完成请求数量。</p>

    ${sect('TDI 状态机', 'TSM 驱动 TDI 走完 配置 → 锁定 → 运行 → 停止 的生命周期；每个状态只接受固定消息')}
    ${tdispStateSvg()}
    ${stateTable(['状态', '进入条件', '行为', '允许的消息'], TDISP_STATES)}
    <p class="hint">只有 CONFIG_LOCKED 与 RUN 是 locked；ERROR 与 CONFIG_UNLOCKED 是 unlocked。进入 ERROR 时不得再暴露 TVM 机密数据，清理可延迟到 STOP。</p>

    ${sect('消息与顺序', '先认证、再锁定、再报告、最后启动；请求 / 响应都必须在安全会话内')}
    ${demo(tdispFlowSvg(), 'LOCK 携带 IDE Stream ID 与设备生成的 nonce；START 校验同一 nonce，确保两次转换发生在同一个 SPDM 安全会话中。', [
    '<i class="sw blue"></i>81h / 82h：读版本与能力，不依赖 TDI 状态。',
    '<i class="sw amber"></i>83h：VMM 配置完成后锁定；携带 IDE Stream ID 与 nonce。',
    '<i class="sw green"></i>84h / 86h：TVM 先看报告再批准；START 校验 nonce 后进入 RUN。',
    '87h：任意状态都可 STOP，清理机密数据并回到 CONFIG_UNLOCKED。',
  ])}
    ${stateTable(['码', '请求', '合法状态', '作用'], TDISP_MSGS)}
    <p class="hint">不支持的请求码必须返回 ERROR_CODE=UNSUPPORTED_REQUEST 的 TDISP_ERROR（7Fh）；未定义响应码按 TDISP_ERROR 处理。
      LOCK 响应携带 32 B START_INTERFACE_NONCE，TDI 离开 CONFIG_LOCKED 或进入 ERROR 时必须销毁。</p>

    ${sect('锁定参数与失败条件', 'LOCK 不是简单置位：它绑定 IDE 流、MMIO 偏移与一组锁定策略')}
    ${stateTable(['FLAGS 位', '含义', '影响'], TDISP_LOCK_FLAGS)}
    ${stateTable(['失败条件', '错误码'], TDISP_LOCK_ERRORS)}
    <p class="hint">MMIO_REPORTING_OFFSET 会加到之后所有报告地址上，避免把主机物理地址泄露给 TVM；BIND_P2P_ADDRESS_MASK 在匹配 Selective IDE 地址关联前先清掉元数据位。</p>

    ${sect('启动与停止', 'START 消费 nonce；STOP 负责把设备里的 TVM 痕迹清干净')}
    ${stateTable(['消息', '动作', '错误 / 结果'], TDISP_START_STOP)}

    ${sect('TDI 报告', 'DEVICE_INTERFACE_REPORT 可能分段返回，TVM 据此建立 MMIO 映射')}
    ${stateTable(['字段', '内容'], TDISP_REPORT)}
    <p class="hint">报告按 OFFSET / LENGTH 分段：响应里 PORTION_LENGTH 是本次长度，REMAINDER_LENGTH 是剩余长度，为 0 表示结束。
      MMIO 范围按 BAR 升序报告，Range ID 低 3 位表示 BAR 等价指示（BEI）。</p>

    ${sect('TLP 规则', 'T 位把 TLP 绑定到 TVM；IDE 流把这条通路加密')}
    ${stateTable(['对象', '规则', '说明'], TDISP_TLP_RULES)}
    <p class="hint">配置请求不要求加密，但锁定后的配置写入会被 DSM 跟踪；一旦影响到 TDI 安全属性，就按 ERROR 处理。RCiEP 等不需要 IDE 的场景可用等价的 T 位指示。</p>

    ${sect('错误与降级', '锁定后任何可疑变化都转 ERROR，而不是继续运行')}
    ${stateTable(['触发', '条件', '结果'], TDISP_ERRORS)}

    ${sect('消息格式与安全传输', '所有 TDISP 消息共享固定头部，并作为 Secured-SPDM 的 Application Data 传输')}
    ${formula([
    '帧：TDISPVersion(1 B) + MessageType(1 B) + Reserved(2 B) + INTERFACE_ID(12 B) + payload',
    '版本：Major[7:4] / Minor[3:0]；V1.0 = 10h',
    '安全传输：Secured-SPDM，AEAD 使用 AES-256-GCM',
    'nonce 绑定：LOCK 生成 → START 校验；非法状态 → TDISP_ERROR(7Fh)',
  ], `当前链路 Gen${gen} ×${width}：TDISP 消息本身是管理面流量，经 DOE 逐 DW 搬运；
     TVM 的真实数据走 IDE 流，T 位放在 ${flit} 中，链路开销按 IDE 模型计算。`)}

    ${sect('与场景的对应')}
    <p class="model-assume">本模拟器没有实现 TDISP 寄存器、TDISP 消息或 TDI 状态，也不重放 GET_* / LOCK / START 事件；
      模型只解释协议与状态机。TDISP 依赖的 IDE、DOE 分别见同组的「IDE 完整性 / 数据加密」与「DOE 数据对象交换」。
      设备内部的隔离、密钥保护与 PF 防篡改属于设备安全架构，规范只给出要求，不规定实现。</p>`;
}

/* ---------- MCTP：管理组件传输协议（DSP0236 / DSP0238） ---------- */

const MCTP_BACKGROUND = [
  ['规范分层', 'DSP0236（MCTP Base）+ DSP0238（PCIe VDM 绑定）+ DSP0237（SMBus 绑定）+ DSP0239（介质标识）'],
  ['定位', '与操作系统无关的平台管理传输；上电前即可用于带内 / 带外管理'],
  ['承载协议', 'MCTP Control、PLDM、NC-SI、SPDM、厂商 VDM'],
  ['寻址', '8-bit EID 逻辑地址；Bus Owner 负责分配；PCIe 物理地址用 Requester ID'],
  ['封包', 'SOM / EOM + Packet Sequence + Msg Tag 支持多包消息与请求 / 响应匹配'],
  ['介质', 'PCIe VDM、SMBus、I3C、串口等；跨介质必须经 Bus Owner 转发'],
];

const MCTP_VDM_FIELDS = [
  ['Fmt / Type', 'Fmt = 11b；Type[4:3] = 10b，Type[2:0] = 路由', 'Route to RC 000b / Route by ID 010b / Broadcast 011b'],
  ['TC / Attr / TD', 'TC = 000b；Attr = 00b 或 01b；TD 按 ECRC 能力设置', 'MCTP 固定使用 TC0'],
  ['Length', 'PCIe VDM Data 的 DW 数', '至少支持基线 64 B（16 DW）'],
  ['Requester ID', '发送端 BDF / ARI', '端点捕获它作为物理地址'],
  ['Target ID', '目的 BDF / ARI', '仅 Route by ID 有效；其它路由忽略'],
  ['Vendor ID', '1AB4h（DMTF）', '高字节在 Byte 10'],
  ['Message Code', '0111_1111b', 'Type 1 VDM'],
  ['MCTP VDM Code', '0000b', '与其它 DMTF VDM 区分'],
  ['Pad Len', '0–3 字节 00h', '把 VDM Data 补齐到 DWORD'],
];

const MCTP_HDR_FIELDS = [
  ['Hdr Version', '4 bit', '0001b = MCTP Base + 本 PCIe VDM 绑定'],
  ['Destination EID', '8 bit', '00h = Null，FFh = Broadcast'],
  ['Source EID', '8 bit', '未分配 EID 时为 Null'],
  ['SOM / EOM', '各 1 bit', '消息起始 / 结束；多包消息中间包的 EOM=0'],
  ['Packet Sequence', '2 bit', '同一消息内的包序号'],
  ['Msg Tag / TO', '3 bit + 1 bit', '消息标签与所有权，用于匹配请求 / 响应'],
  ['IC', '1 bit', '完整性检查字段存在标志'],
  ['Message Type', '8 bit', '00h = MCTP Control；其它为 PLDM / NC-SI / SPDM / 厂商'],
];

const MCTP_ROUTING = [
  ['Route to Root Complex（000b）', 'Discovery Notify、对 Broadcast 请求的响应', '端点 → Bus Owner；其它情况可忽略目的 EID'],
  ['Route by ID（010b）', '端点之间、Bus Owner 发给单个端点', '必须给出 Target ID；目的地 EID = FFh 时丢弃'],
  ['Broadcast from RC（011b）', 'Prepare / Endpoint Discovery', '目的 EID = FFh；其它消息使用该路由应丢弃'],
];

const MCTP_DISCOVERY = [
  ['Discovery Notify', 'Route to RC', 'Dest = Null', '总线号 / 段号变化后上报；源 EID 可为 Null'],
  ['Discovery Notify Response', 'Route by ID', 'Dest = Null', 'Bus Owner 确认收到'],
  ['Prepare for Endpoint Discovery', 'Broadcast', 'Dest = FFh', '所有端点把 Discovered 置为 0；建议重试 MN1 次'],
  ['Endpoint Discovery', 'Broadcast', 'Dest = FFh', '只有 Discovered = 0 的端点响应'],
  ['Endpoint Discovery Response', 'Route to RC', 'Dest = Bus Owner EID', '携带端点物理地址与能力'],
  ['Set Endpoint ID', 'Route by ID', 'Dest = Null 或旧 EID', 'Bus Owner 分配 EID；端点置 Discovered = 1'],
];

const MCTP_TIMING = [
  ['MT1', '≤120 ms', '请求接收结束到响应开始'],
  ['MT2', '≥ MT1 + 2×MT3（≈126 ms），≤ MT4', '重试前最短等待'],
  ['MT3', '≤3 ms', '单跳传输延迟'],
  ['MT3a', '≤100 ms', '多包消息的包间隔'],
  ['MT4', '5–6 s', 'Instance ID 过期 / 响应窗口'],
  ['TRECLAIM', '5 s', '端点无响应超过该时间后可回收 EID'],
  ['MN1', '2 次重试（共 3 次）', 'Prepare / 控制请求重试次数'],
];

function mctpBox(x, y, w, h, title, sub, color, key) {
  const ty = y + Math.round(h * 0.38);
  const sy = y + Math.round(h * 0.62);
  return `<g class="arch-link" data-arch="${key}" role="button" tabindex="0" aria-label="${title}">
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="8" fill="#0c1729" stroke="${color}"/>
    <text class="blk-title" x="${x + w / 2}" y="${ty}" text-anchor="middle">${title}</text>
    <text class="blk-expr" x="${x + w / 2}" y="${sy}" text-anchor="middle" style="fill:${color}">${sub}</text>
  </g>`;
}

function mctpArch() {
  return `<svg class="model-svg" viewBox="0 0 720 450" xmlns="http://www.w3.org/2000/svg">
    <rect x="8" y="24" width="502" height="224" rx="14" fill="rgba(30,58,95,0.12)"
      stroke="#2b4162" stroke-dasharray="7 5"/>
    <text class="arch-note" x="18" y="40">RISC-V Server SoC / Host</text>

    ${mctpBox(20, 54, 150, 50, 'Management Firmware', '平台管理', '#f87171', 'mctp-fw')}
    ${mctpBox(20, 120, 150, 50, 'Bus Owner Proxy', '代 BMC 转发', '#34d399', 'mctp-proxy')}
    ${mctpBox(190, 120, 110, 50, 'MCTP Stack', '组包 / 路由', '#34d399', 'mctp-hoststack')}
    ${mctpBox(320, 54, 120, 46, 'PCIe RC #1', 'Root Complex', '#38bdf8', 'mctp-rc1')}
    ${mctpBox(320, 166, 120, 46, 'PCIe RC #2', 'Root Complex', '#38bdf8', 'mctp-rc2')}

    <line x1="95" y1="104" x2="95" y2="116" stroke="#34d399" stroke-width="1.3"/>
    <polygon points="95,120 91,112 99,112" fill="#34d399"/>
    <line x1="170" y1="145" x2="186" y2="145" stroke="#34d399" stroke-width="1.3"/>
    <polygon points="190,145 182,141 182,149" fill="#34d399"/>
    <line x1="300" y1="145" x2="310" y2="145" stroke="#38bdf8" stroke-width="1.3"/>
    <line x1="310" y1="77" x2="310" y2="189" stroke="#38bdf8" stroke-width="1.3"/>
    <line x1="310" y1="77" x2="316" y2="77" stroke="#38bdf8" stroke-width="1.3"/>
    <polygon points="320,77 312,73 312,81" fill="#38bdf8"/>
    <line x1="310" y1="189" x2="316" y2="189" stroke="#38bdf8" stroke-width="1.3"/>
    <polygon points="320,189 312,185 312,193" fill="#38bdf8"/>

    ${mctpBox(530, 54, 170, 64, 'PCIe EP', 'MCTP Sensor', '#34d399', 'mctp-ep1')}
    ${mctpBox(530, 150, 170, 84, 'PCIe EP', 'MCTP + SMBus Sensor', '#34d399', 'mctp-ep2')}
    <line x1="440" y1="77" x2="526" y2="77" stroke="#22d3ee" stroke-width="1.4"/>
    <polygon points="530,77 522,73 522,81" fill="#22d3ee"/>
    <text class="arch-label" x="483" y="70" text-anchor="middle" style="fill:#22d3ee">PCIe VDM</text>
    <line x1="440" y1="189" x2="526" y2="189" stroke="#22d3ee" stroke-width="1.4"/>
    <polygon points="530,189 522,185 522,193" fill="#22d3ee"/>
    <text class="arch-label" x="483" y="182" text-anchor="middle" style="fill:#22d3ee">PCIe VDM</text>

    <rect x="8" y="282" width="704" height="132" rx="14" fill="rgba(52,211,153,0.05)"
      stroke="#2b4162" stroke-dasharray="7 5"/>
    <text class="arch-note" x="18" y="298">BMC Management SoC（MCTP Bus Owner）</text>

    ${mctpBox(20, 308, 120, 50, 'PCIe EP', 'BMC 侧端点', '#38bdf8', 'mctp-bmcep')}
    ${mctpBox(160, 308, 110, 50, 'MCTP Stack', 'mctp 内核 / 用户态', '#34d399', 'mctp-bmcstack')}
    ${mctpBox(290, 308, 210, 50, 'OpenBMC（mctpd）', 'Bus Owner · EID 分配 · 路由表', '#a78bfa', 'mctp-busowner')}
    ${mctpBox(520, 308, 90, 50, 'SMBus', '带外管理', '#fbbf24', 'mctp-smbus')}
    ${mctpBox(630, 308, 70, 50, 'LAN', 'Redfish', '#94a3b8', 'mctp-lan')}

    <line x1="140" y1="333" x2="156" y2="333" stroke="#38bdf8" stroke-width="1.3"/>
    <polygon points="160,333 152,329 152,337" fill="#38bdf8"/>
    <line x1="270" y1="333" x2="286" y2="333" stroke="#34d399" stroke-width="1.3"/>
    <polygon points="290,333 282,329 282,337" fill="#34d399"/>
    <line x1="500" y1="333" x2="516" y2="333" stroke="#fbbf24" stroke-width="1.3"/>
    <polygon points="520,333 512,329 512,337" fill="#fbbf24"/>

    <path d="M380,212 L380,262 L395,262 L395,304" fill="none" stroke="#94a3b8"
      stroke-width="1.3" stroke-dasharray="5 4"/>
    <polygon points="395,308 391,300 399,300" fill="#94a3b8"/>
    <text class="arch-label" x="403" y="266" style="fill:#94a3b8">PCIe Interface（Host ↔ BMC）</text>

    <path d="M660,234 L660,264 L560,264 L560,304" fill="none" stroke="#fbbf24" stroke-width="1.3"/>
    <polygon points="560,308 556,300 564,300" fill="#fbbf24"/>
    <text class="arch-label" x="594" y="258" text-anchor="middle" style="fill:#fbbf24">SMBus</text>

    <text class="arch-note" x="10" y="434">MCTP 端点通过 PCIe VDM 或 SMBus 接入；跨介质的消息必须经 Bus Owner 转发，PCIe 路由对 MCTP 透明。</text>
  </svg>`;
}

function mctpPacketSvg() {
  const box = (x, y, w, h, title, sub, color, key) => `<g class="arch-link"${key
    ? ` data-arch="${key}" role="button" tabindex="0" aria-label="${title}"` : ''}>
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="6" fill="#0c1729" stroke="${color}"/>
    <text class="blk-title" x="${x + w / 2}" y="${y + 20}" text-anchor="middle">${title}</text>
    <text class="blk-expr" x="${x + w / 2}" y="${y + 36}" text-anchor="middle" style="fill:${color}">${sub}</text>
  </g>`;
  return `<svg class="model-svg" viewBox="0 0 720 240" xmlns="http://www.w3.org/2000/svg">
    <text class="arch-label" x="20" y="26" style="fill:#7b93b1">MCTP over PCIe VDM（Non-Flit Mode）· 点字段查看 Figure 1 / 2 / 3 布局</text>

    ${box(16, 40, 210, 54, 'PCIe VDM Header', '16 B · Fmt/Type/TC/Length/ID', '#38bdf8', 'mctp-pkt-vdm')}
    ${box(234, 40, 92, 54, 'MCTP Header', '5 B · EID / Tag', '#a78bfa', 'mctp-pkt-mctp')}
    ${box(334, 40, 240, 54, 'Message Payload', 'N B · DWORD 对齐', '#fbbf24')}
    ${box(582, 40, 50, 54, 'Pad', '0–3 B', '#94a3b8')}
    ${box(640, 40, 64, 54, 'Trailer', 'ECRC / MAC', '#34d399', 'mctp-pkt-trailer')}

    <text class="arch-note" x="16" y="120">VDM Header：Fmt=11b、Type=10b + 路由、TC=000b、Length 以 DW 计、Requester / Target ID、Vendor ID=1AB4h、Message Code=7Fh、MCTP VDM Code=0000b。</text>
    <text class="arch-note" x="16" y="138">MCTP Header：Hdr Version、Destination / Source EID、SOM / EOM、Packet Sequence、Msg Tag / TO、IC、Message Type（00h = MCTP Control）。</text>
    <text class="arch-note" x="16" y="156">Payload 跨多个包时由 SOM=1 的首包开始、EOM=1 的末包结束；中间包 EOM=0，包间最多间隔 MT3a（100 ms）。</text>
    <text class="arch-note" x="16" y="174">基线传输单元 64 B，对应 VDM Data 最多 16 DW；实现可以支持更大的 DWORD 对齐传输单元。</text>
    <text class="arch-note" x="16" y="192">Trailer 可选：ECRC 4 B，或 IDE MAC 12 B / MAC + PCRC 16 B；MCTP over IDE 时由 OHC-C 指示。</text>
    <text class="arch-note" x="16" y="210">Pad 用于把 VDM Data 补齐到 DWORD；只有 EOM=1 的末包允许不足传输单元，因此通常只有末包需要 Pad。</text>
  </svg>`;
}

/** Figure 1 / 2 / 3 的布局缩略图（用于点击弹窗）。 */
function mctpLayoutFigure(kind) {
  const layouts = {
    nfm: [['VDM Header', '16 B', 110, '#38bdf8'], ['MCTP Hdr', '5 B', 60, '#a78bfa'],
      ['Payload', 'N B', 170, '#fbbf24'], ['Pad', '0–3 B', 52, '#94a3b8'], ['ECRC', '4 B 可选', 70, '#34d399']],
    fm: [['VDM Base', '3–7 DW', 100, '#38bdf8'], ['OHC', '可选', 52, '#22d3ee'], ['MCTP Hdr', '5 B', 62, '#a78bfa'],
      ['Payload', 'N B', 150, '#fbbf24'], ['Pad', '0–3 B', 52, '#94a3b8'], ['Trailer', 'TS 指示', 70, '#34d399']],
    ide: [['VDM Base', '3–7 DW', 96, '#38bdf8'], ['OHC-A4', 'Segment', 62, '#22d3ee'], ['OHC-C', 'IDE', 56, '#22d3ee'],
      ['MCTP Hdr', '5 B', 64, '#a78bfa'], ['Payload', 'N B', 120, '#fbbf24'], ['Trailer', 'MAC/PCRC', 84, '#34d399']],
  }[kind];
  let x = 12;
  const boxes = layouts.map(([title, sub, w, color]) => {
    const out = `<rect x="${x}" y="18" width="${w}" height="40" rx="5" fill="#0c1729" stroke="${color}"/>
      <text class="blk-title" x="${x + w / 2}" y="36" text-anchor="middle">${title}</text>
      <text class="blk-expr" x="${x + w / 2}" y="50" text-anchor="middle" style="fill:${color}">${sub}</text>`;
    x += w + 8;
    return out;
  }).join('');
  const note = kind === 'nfm'
    ? 'NFM：16 B VDM Header + 5 B MCTP Header；无 OHC，可选 ECRC。'
    : kind === 'fm'
      ? 'FM 单段：VDM Header Base + 可选 OHC；Trailer 大小由 TS 指示（无 / ECRC / IDE MAC）。'
      : 'FM 跨段 + IDE：OHC-A4 目的 Segment、OHC-C 源 Segment 与 IDE 参数；Trailer 为 MAC 或 MAC+PCRC。';
  return `<svg viewBox="0 0 560 110" xmlns="http://www.w3.org/2000/svg">
    ${boxes}
    <text class="arch-note" x="12" y="82">${note}</text>
    <text class="arch-note" x="12" y="100">按 Byte 顺序从左到右；Payload 结束后按需补齐 Pad。</text>
  </svg>`;
}

function mctpDiscoverySvg() {
  const A = 170;
  const B = 560;
  const steps = [
    [60, true, '#38bdf8', '① Discovery Notify（Route to RC, Dest=Null）'],
    [94, false, '#34d399', '② Discovery Notify Response（Route by ID）'],
    [128, false, '#38bdf8', '③ Prepare for Endpoint Discovery（Broadcast, Dest=0xFF）'],
    [162, false, '#38bdf8', '④ Endpoint Discovery（Broadcast, Dest=0xFF）'],
    [196, true, '#34d399', '⑤ Endpoint Discovery Response（Route to RC）'],
    [230, false, '#38bdf8', '⑥ Set Endpoint ID（Route by ID, Dest=Null / 旧 EID）'],
    [264, true, '#34d399', '⑦ Set Endpoint ID Response → Discovered=1'],
  ];
  const msg = (y, i, toOwner, color, label) => {
    const t0 = 0.03 + i * 0.11;
    const a = t0.toFixed(3);
    const b = (t0 + 0.012).toFixed(3);
    const c = (t0 + 0.065).toFixed(3);
    const d = (t0 + 0.077).toFixed(3);
    const from = toOwner ? A : B;
    const to = toOwner ? B : A;
    const tip = toOwner ? B : A;
    const dir = toOwner ? 1 : -1;
    return `<line x1="${from}" y1="${y}" x2="${to}" y2="${y}" stroke="${color}" stroke-width="1.3"/>
      <polygon points="${tip},${y} ${tip - 7 * dir},${y - 3.5} ${tip - 7 * dir},${y + 3.5}" fill="${color}"/>
      <text class="arch-label" x="${(A + B) / 2}" y="${y - 7}" text-anchor="middle" style="fill:${color}">${label}</text>
      <g opacity="0">
        <animate attributeName="opacity" values="0;0;1;1;0;0"
          keyTimes="0;${a};${b};${c};${d};1" dur="9s" repeatCount="indefinite"/>
        <circle r="3" fill="${color}"><animateMotion dur="9s" repeatCount="indefinite" calcMode="linear"
          keyTimes="0;${a};${c};1" keyPoints="0;0;1;1" path="M${from},${y} L${to},${y}"/></circle>
      </g>`;
  };
  return `<svg class="model-svg" viewBox="0 0 720 330" xmlns="http://www.w3.org/2000/svg">
    <line x1="${A}" y1="42" x2="${A}" y2="290" stroke="#22314c" stroke-dasharray="4 4"/>
    <line x1="${B}" y1="42" x2="${B}" y2="290" stroke="#22314c" stroke-dasharray="4 4"/>
    <rect x="${A - 44}" y="18" width="88" height="22" rx="6" fill="#0c1729" stroke="#34d399"/>
    <text class="blk-title" x="${A}" y="33" text-anchor="middle">MCTP 端点</text>
    <rect x="${B - 44}" y="18" width="88" height="22" rx="6" fill="#0c1729" stroke="#a78bfa"/>
    <text class="blk-title" x="${B}" y="33" text-anchor="middle">Bus Owner</text>

    ${steps.map(([y, toOwner, color, label], i) => msg(y, i, toOwner, color, label)).join('')}
    <text class="arch-note" x="10" y="312">Partial discovery 跳过 ③，直接由 Discovery Notify / 热插拔触发 ④；重试次数 MN1 = 2（共 3 次）。</text>
  </svg>`;
}

/** MCTP 模型：管理面背景、VDM 封包、发现与枚举。 */
export function mctpModel(ctx = {}) {
  const link = ctx.link || {};
  const gen = link.gen ?? 4;
  const width = link.width ?? 8;
  const flit = !!link.flitMode;
  const vdm = 16;
  const mhdr = 5;
  const overhead = (payload) => {
    const raw = vdm + mhdr + payload;
    const aligned = Math.ceil(raw / 4) * 4;
    return { raw, aligned, pct: ((aligned - payload) / payload * 100).toFixed(1) };
  };
  const o64 = overhead(64);
  const o128 = overhead(128);
  return `<div class="model-head">
      <span class="model-badge">MCTP · 管理组件传输</span>
      Gen${gen} ×${width} · ${flit ? 'FM：OHC-A4 / OHC-C' : 'NFM：VDM 头'} · PCIe VDM / SMBus
    </div>

    ${sect('参考架构', 'BMC 中的 Bus Owner 管理整条 MCTP 总线；Host 用 Bus Owner Proxy 转发；端点通过 PCIe VDM 或 SMBus 接入 · 点击方块查看细节')}
    ${mctpArch()}

    ${sect('技术背景', 'MCTP 是平台管理的轻量消息传输，不依赖操作系统，也不等同于 PCIe 路由')}
    ${stateTable(['主题', '说明'], MCTP_BACKGROUND)}
    <p class="hint">MCTP 只定义消息、端点与路由；PCIe 总线枚举、TLP 路由仍由 PCIe 负责。MCTP over PCIe VDM 用 Type 1 VDM 承载，
      与 DOE（配置空间邮箱）是两条不同的带内管理通路。</p>

    ${sect('封装机制', 'PCIe VDM Header + MCTP Header + Payload + Pad + 可选 Trailer')}
    ${demo(mctpPacketSvg(), 'MCTP 消息被整体放进 PCIe Type 1 VDM 的 Data 区；VDM 头负责 PCIe 路由，MCTP 头负责端点寻址与分包。', [
    '<i class="sw blue"></i>VDM Header：Fmt/Type/TC/Length/Requester/Target/Vendor ID，决定 TLP 怎么走。',
    '<i class="sw amber"></i>MCTP Header：EID、SOM/EOM、Seq、Tag、Message Type，决定消息交给哪个端点。',
    '<i class="sw green"></i>Payload：可跨多个包；末包用 Pad 补齐到 DWORD。',
    '可选 Trailer：ECRC 或 IDE MAC / PCRC；与 IDE 模型共用同一条保护链路。',
  ])}
    ${stateTable(['VDM 字段', '取值 / 格式', '说明'], MCTP_VDM_FIELDS)}
    ${stateTable(['MCTP 头字段', '宽度', '含义'], MCTP_HDR_FIELDS)}
    <div class="head-actions" style="margin-top:8px">
      <button class="target-chip" type="button" data-arch="mctp-fig1">Figure 1 · NFM</button>
      <button class="target-chip" type="button" data-arch="mctp-fig2">Figure 2 · FM 单段</button>
      <button class="target-chip" type="button" data-arch="mctp-fig3">Figure 3 · FM 跨段 / IDE</button>
    </div>
    <p class="hint">弹窗对应 DSP0238 Figure 1（Non-Flit）、Figure 2（Flit Mode within a segment）、Figure 3（Flit Mode across segments and/or with IDE）。</p>
    ${formula([
    '总长度 = VDM Header 16 B + MCTP Header 5 B + Payload + Pad（+ 可选 Trailer）',
    `64 B 消息：${o64.raw} B → 对齐 ${o64.aligned} B，开销 ${o64.pct}%`,
    `128 B 消息：${o128.raw} B → 对齐 ${o128.aligned} B，开销 ${o128.pct}%`,
    '发现轮数 ≈ ⌈端点数 / Bus Owner 缓冲⌉；每轮等待 MT2（≈126 ms）',
  ], `当前链路 Gen${gen} ×${width}：MCTP 消息通常只有几十到几百字节，16 B VDM 头 + 5 B MCTP 头的固定开销占比明显；
     这也是 MCTP 适合管理面、不适合大数据搬运的原因。`)}

    ${sect('路由与物理地址', 'MCTP 的 EID 是逻辑地址；PCIe 的 BDF / ARI 是物理地址，两者由 Bus Owner 建立映射')}
    ${stateTable(['PCIe 路由', '使用场景', '约束'], MCTP_ROUTING)}
    <p class="hint">Non-Flit Mode 的物理地址是 2 B BDF 或 2 B ARI；Flit Mode 增加 Segment，变成 3 B。端点收到 Set Endpoint ID 时
      必须记录 Requester ID 与源 EID，之后才能正确回包。跨 PCIe 与 SMBus 的消息必须经 Bus Owner 的桥 / 路由表转发。</p>

    ${sect('发现（Discovery）', '端点用 Discovery Notify 宣告「我需要 EID」；Bus Owner 用 Discovered 标志筛选未分配端点')}
    ${stateTable(['消息', '路由', '目的 EID', '作用'], MCTP_DISCOVERY)}
    <p class="hint">端点在 PCIe 总线号 / 段号变化后、首次出现、丢失 EID、或超过 TRECLAIM（5 s）无法响应控制请求时，
      会把 Discovered 置为 0。只有 Discovered=0 的端点才响应 Endpoint Discovery；Set Endpoint ID 后置 1。</p>

    ${sect('枚举（Enumeration）', '完整枚举会先广播 Prepare，再反复广播 Endpoint Discovery 直到没有新响应')}
    ${demo(mctpDiscoverySvg(), '完整枚举：Prepare 清标志 → Endpoint Discovery 收集响应 → 逐个 Set Endpoint ID；partial 枚举跳过 Prepare。', [
    '<i class="sw blue"></i>① / ②：端点上报物理地址变化，Bus Owner 回应。',
    '<i class="sw amber"></i>③：Broadcast 清掉所有端点的 Discovered 标志（建议重试 MN1 次）。',
    '<i class="sw green"></i>④ / ⑤：只有未发现端点响应，Bus Owner 收集物理地址。',
    '⑥ / ⑦：按物理地址逐个分配 EID；端点记录 RID 与源 EID，之后可 Route by ID 通信。',
  ])}
    ${stateTable(['步骤', '动作'], [
    ['1', '广播 Prepare for Endpoint Discovery，建议重试 2 次；不要求收齐响应'],
    ['2', '等待 MT2（≈126 ms），让所有端点处理完 Prepare'],
    ['3', '广播 Endpoint Discovery；只有 Discovered=0 的端点响应'],
    ['4', '对每个响应发送 Set Endpoint ID（Route by ID），端点置 Discovered=1'],
    ['5', '若第 3 步收到响应，重复 3–4；MT2 内无响应则枚举结束'],
  ])}
    <p class="hint">Partial 枚举用于热插拔或物理地址变化：跳过 Prepare，直接 Endpoint Discovery，避免清掉已发现端点的标志。
      Bus Owner 应保存 EID 与唯一标识的映射，地址变化时尽量分配回原 EID；新总线还需先通过 Allocate Endpoint IDs 取得 EID 池。</p>

    ${sect('时序与重试', 'MCTP 控制消息的公共时限')}
    ${stateTable(['参数', '取值', '含义'], MCTP_TIMING)}

    ${sect('与场景的对应')}
    <p class="model-assume">本模拟器没有实现 MCTP 协议栈、VDM 收发或 EID 分配，也不重放发现 / 枚举事件；模型只解释协议与流程。
      MCTP 可以承载 SPDM / IDE_KM（与 DOE 并列），也是 BMC 带外管理（PLDM / NC-SI）的基础；
      设备侧的 MCTP 实现通常与 PCIe 功能、SMBus 从机以及管理固件一起设计，这部分属于实现细节，不在本模型展开。</p>`;
}

/* ---------- CXS over CXL：芯片间一致性互连 ---------- */

const CXS_BG = [
  ['CXS 定位', 'AMBA CXS：带信用、非阻塞的点对点流式接口，在片上互连与 PCIe / CXL 控制器之间搬运 CCIX / CXL 包'],
  ['CXS 特点', '宽接口，可把多个包合并到一次传输；Issue B 支持多条协议流（multi-stream）'],
  ['CXL 分层', 'CXL.io（PCIe 事务）+ CXL.cache（设备缓存主机内存）+ CXL.mem（访问对端内存）'],
  ['芯片间', '两个 SoC 各带 CMN 一致性网格；一侧作 CXL Host，另一侧作 Type 2 设备 / 对等 SoC'],
  ['一致性', 'HN-F 是 Home Node，持有 Snoop Filter；CXL.cache 由 DCOH 代理设备侧一致性'],
  ['CXL 3.x', '支持 Fabric / PBR 交换与多级拓扑；直连芯片间链路不需要交换机'],
];

const CXS_MAP = [
  ['REQ', 'CXS Request 流', 'CXL.cache Req / CXL.mem MemReq', '读、写、MakeUnique 等请求'],
  ['SNP', 'CXS Snoop 流', 'CXL.cache Snp*', 'Home Node 向设备侧发起 snoop'],
  ['RSP', 'CXS Response 流', 'CXL.cache Rsp / CXL.mem Cpl', '完成、转发、重试等响应'],
  ['DAT', 'CXS Data 流', 'CXL.cache Data / CXL.mem Data', '数据与字节使能'],
  ['CXL.io', '独立 PCIe 事务', '配置、枚举、DVSEC', '由控制器处理，不参与 CHI 一致性'],
];

const CXS_STATES = [
  ['L0 / PCIe', 'LTSSM 建链完成（Detect → L0），CXL.io 可访问', 'LTSSM 失败 → 重新训练'],
  ['CXL.io 枚举', '读 DVSEC 与 CXL Link Capabilities，分配 BAR', '枚举失败 → 仅 PCIe 功能'],
  ['CXL 使能', '写 CXL Link Control，启用 cache / mem，协商 Flit 模式', '任一侧不支持 → 退回 PCIe'],
  ['CXS 信用', '初始化 CXS credits、协议流与最大包长', '信用不足 → 停流等待'],
  ['RUN', 'CHI 事务经 CXS ↔ CXL.cache / mem 传输', '协议错误 → Recovery'],
];

const CXS_CAPS = [
  ['CXL Link Capabilities', 'Cache / Mem / 68 B Flit / PBR / Multi-Header 支持'],
  ['CXL Link Control', 'Cache Enable、Mem Enable、Flit 模式选择'],
  ['CXS 配置', '流数、最大包长、信用、协议 ID（CCIX / CXL）'],
  ['HDM Decoder', '把对端内存映射进本地地址空间，支持 interleave'],
  ['DCOH / Snoop Filter', '设备侧一致性代理与目录；决定 snoop 命中路径'],
];

function cxsBox(x, y, w, h, title, sub, color, key) {
  const attrs = key
    ? ` class="arch-link" data-arch="${key}" role="button" tabindex="0" aria-label="${title}"`
    : '';
  return `<g${attrs}>
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="7" fill="#0c1729" stroke="${color}"/>
    <text class="blk-title" x="${x + w / 2}" y="${y + Math.round(h * 0.4)}" text-anchor="middle">${title}</text>
    <text class="blk-expr" x="${x + w / 2}" y="${y + Math.round(h * 0.64)}" text-anchor="middle" style="fill:${color}">${sub}</text>
  </g>`;
}

/** PHY 的 lane 按 4 lane 一组绑定到 x4 PMA macro：x16 = 4 个、x8 = 2 个、x4 = 1 个。 */
function pmaMacroCount(width) {
  return Math.max(1, Math.ceil(width / 4));
}

function cxsArch(width = 16) {
  const phySub = `x${width} · ${pmaMacroCount(width)} × x4 PMA`;
  return `<svg class="model-svg" viewBox="0 0 720 452" xmlns="http://www.w3.org/2000/svg">
    <rect x="8" y="30" width="292" height="320" rx="14" fill="rgba(56,189,248,0.05)" stroke="#2b4162" stroke-dasharray="7 5"/>
    <text class="arch-note" x="18" y="46">SoC A · CXL Host</text>
    <rect x="420" y="30" width="292" height="320" rx="14" fill="rgba(167,139,250,0.05)" stroke="#2b4162" stroke-dasharray="7 5"/>
    <text class="arch-note" x="430" y="46">SoC B · CXL Type 2 / 对等 SoC</text>

    ${cxsBox(20, 58, 120, 42, 'CPU / RN-F', 'CHI 请求节点', '#38bdf8', 'cxs-rnf')}
    ${cxsBox(20, 114, 120, 42, 'CMN Mesh', 'CHI 一致性网格', '#38bdf8', 'cxs-mesh')}
    ${cxsBox(20, 170, 58, 42, 'HN-F', 'Home Node', '#34d399', 'cxs-hnf')}
    ${cxsBox(84, 170, 58, 42, 'SN-F', '内存节点', '#34d399', 'cxs-snf')}
    ${cxsBox(20, 232, 110, 44, 'CXS', '信用 / 多流', '#fbbf24', 'cxs-cxs')}
    ${cxsBox(142, 232, 146, 44, 'CXL Controller', 'cache / mem / io', '#a78bfa', 'cxs-ctrl')}
    ${cxsBox(142, 292, 146, 36, 'PCIe / CXL PHY', phySub, '#22d3ee', 'cxs-phy')}
    ${cxsBox(20, 292, 100, 36, 'DDR', '本地内存', '#94a3b8', 'cxs-ddr')}

    ${cxsBox(578, 58, 120, 42, 'CPU / RN-F', 'CHI 请求节点', '#a78bfa', 'cxs-rnf')}
    ${cxsBox(578, 114, 120, 42, 'CMN Mesh', 'CHI 一致性网格', '#a78bfa', 'cxs-mesh')}
    ${cxsBox(578, 170, 58, 42, 'HN-F', 'Home Node', '#34d399', 'cxs-hnf')}
    ${cxsBox(642, 170, 58, 42, 'SN-F', '内存节点', '#34d399', 'cxs-snf')}
    ${cxsBox(432, 232, 146, 44, 'CXL Controller', 'cache / mem / io', '#a78bfa', 'cxs-ctrl')}
    ${cxsBox(432, 292, 146, 36, 'PCIe / CXL PHY', phySub, '#22d3ee', 'cxs-phy')}
    ${cxsBox(600, 292, 100, 36, 'DDR', '本地内存', '#94a3b8', 'cxs-ddr')}
    ${cxsBox(588, 232, 110, 44, 'CXS', '信用 / 多流', '#fbbf24', 'cxs-cxs')}

    <line x1="80" y1="100" x2="80" y2="110" stroke="#38bdf8" stroke-width="1.2"/>
    <line x1="80" y1="156" x2="80" y2="166" stroke="#38bdf8" stroke-width="1.2"/>
    <line x1="54" y1="212" x2="54" y2="228" stroke="#34d399" stroke-width="1.2"/>
    <line x1="102" y1="212" x2="102" y2="228" stroke="#34d399" stroke-width="1.2"/>
    <line x1="130" y1="254" x2="138" y2="254" stroke="#fbbf24" stroke-width="1.3"/>
    <line x1="640" y1="100" x2="640" y2="110" stroke="#a78bfa" stroke-width="1.2"/>
    <line x1="640" y1="156" x2="640" y2="166" stroke="#a78bfa" stroke-width="1.2"/>
    <line x1="614" y1="212" x2="614" y2="228" stroke="#34d399" stroke-width="1.2"/>
    <line x1="662" y1="212" x2="662" y2="228" stroke="#34d399" stroke-width="1.2"/>
    <line x1="584" y1="254" x2="592" y2="254" stroke="#fbbf24" stroke-width="1.3"/>

    <line x1="200" y1="276" x2="200" y2="292" stroke="#22d3ee" stroke-width="1.2"/>
    <line x1="240" y1="276" x2="240" y2="292" stroke="#94a3b8" stroke-width="1.2" stroke-dasharray="4 3"/>
    <line x1="470" y1="276" x2="470" y2="292" stroke="#22d3ee" stroke-width="1.2"/>
    <line x1="510" y1="276" x2="510" y2="292" stroke="#94a3b8" stroke-width="1.2" stroke-dasharray="4 3"/>

    <g class="arch-link" data-arch="cxs-link" role="button" tabindex="0" aria-label="芯片间 PHY 链路">
      <rect x="288" y="292" width="144" height="40" fill="transparent"/>
      <line x1="288" y1="302" x2="432" y2="302" stroke="#22d3ee" stroke-width="1.4"/>
      <polygon points="292,302 300,298 300,306" fill="#22d3ee"/>
      <polygon points="428,302 420,298 420,306" fill="#22d3ee"/>
      <line x1="288" y1="322" x2="432" y2="322" stroke="#94a3b8" stroke-width="1.2" stroke-dasharray="5 4"/>
      <polygon points="292,322 300,318 300,326" fill="#94a3b8"/>
      <polygon points="428,322 420,318 420,326" fill="#94a3b8"/>
    </g>
    <text class="arch-label" x="360" y="294" text-anchor="middle" style="fill:#22d3ee">CXL.cache / mem</text>
    <text class="arch-label" x="360" y="340" text-anchor="middle" style="fill:#94a3b8">CXL.io（配置）</text>

    <text class="arch-note" x="10" y="376">建链顺序：REF CLK 与 PLL 锁定 → LTSSM Detect / Polling / Configuration 协商宽度与速率 → L0，之后才做 CXL.io 枚举与 CXL 使能。</text>
    <text class="arch-note" x="10" y="394">物理层是 x${width} 差分对（每 lane TX / RX 各一对，共 ${width * 2} 对），TX 侧串 AC 耦合电容隔直；长走线或跨板时可插 Retimer 重建信号，代价是多一跳延迟。</text>
    <text class="arch-note" x="10" y="412">CHI 请求在 SoC 内由 HN-F 统一排序；CXS 只负责把 CXL 包可靠地送进控制器，不改变 CHI 的一致性语义。</text>
    <text class="arch-note" x="10" y="430">CXL.io 只用于枚举与配置；数据面走 CXL.cache（设备缓存主机内存）与 CXL.mem（访问对端内存）；直连拓扑不需要 CXL Switch。</text>
  </svg>`;
}

function cxsFlowSvg() {
  const lanes = [90, 260, 460, 630];
  const labels = ['SoC A · RN-F', 'SoC A · CXL', 'SoC B · CXL', 'SoC B · SN-F / DDR'];
  const steps = [
    [58, 0, 1, '#38bdf8', '① CHI REQ（ReadShared / ReadMem）'],
    [92, 1, 2, '#22d3ee', '② CXL.mem MemRd（或 CXL.cache Req）'],
    [126, 2, 3, '#34d399', '③ CXS REQ → SN-F'],
    [160, 3, 2, '#34d399', '④ DAT（读数据）'],
    [194, 2, 1, '#22d3ee', '⑤ CXL Completion Data'],
    [228, 1, 0, '#38bdf8', '⑥ CHI DAT + RSP 返回 RN-F'],
  ];
  const mk = ([y, from, to, color, label], i) => {
    const dir = to > from ? 1 : -1;
    const x1 = lanes[from];
    const x2 = lanes[to];
    return `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${color}" stroke-width="1.3"/>
      <polygon points="${x2},${y} ${x2 - 7 * dir},${y - 3.5} ${x2 - 7 * dir},${y + 3.5}" fill="${color}"/>
      <text class="arch-label" x="${(x1 + x2) / 2}" y="${y - 7}" text-anchor="middle" style="fill:${color}">${label}</text>`;
  };
  return `<svg class="model-svg" viewBox="0 0 720 280" xmlns="http://www.w3.org/2000/svg">
    ${lanes.map((x, i) => `<line x1="${x}" y1="34" x2="${x}" y2="248" stroke="#22314c" stroke-dasharray="4 4"/>
      <rect x="${x - 52}" y="14" width="104" height="20" rx="6" fill="#0c1729" stroke="#2b4162"/>
      <text class="blk-title" x="${x}" y="28" text-anchor="middle" style="font-size:10px">${labels[i]}</text>`).join('')}
    ${steps.map(mk).join('')}
    <text class="arch-note" x="10" y="270">CXL.cache 场景会额外出现 SNP（HN-F → 设备）与 RSP；数据仍走 DAT 通道。</text>
  </svg>`;
}

/** PHY 侧建链六步：上电 → 参考时钟 / PLL → Detect → Polling → Configuration → L0。 */
const CXS_PHY_STAGES = [
  ['上电复位', 'PERST# 释放', '#38bdf8', ''],
  ['REF CLK / PLL', '100 MHz · 锁定', '#38bdf8', 'cxs-phy'],
  ['Detect', 'RX 检测终端', '#38bdf8', 'cxs-ltssm'],
  ['Polling', 'TS1 / TS2', '#fbbf24', 'cxs-ltssm'],
  ['Configuration', '宽度 / 速率 / EQ', '#fbbf24', 'cxs-ltssm'],
  ['L0', '链路可用', '#34d399', 'cxs-ltssm'],
];

function cxsPhyLinkSvg() {
  const w = 108;
  const gap = 10;
  const y = 44;
  const h = 54;
  let x = 10;
  const boxes = CXS_PHY_STAGES.map(([t, d, c, key], i) => {
    let out = cxsBox(x, y, w, h, t, d, c, key);
    if (i < CXS_PHY_STAGES.length - 1) {
      out += `<line x1="${x + w}" y1="${y + h / 2}" x2="${x + w + gap - 6}" y2="${y + h / 2}" stroke="#22d3ee" stroke-width="1.3"/>
        <polygon points="${x + w + gap},${y + h / 2} ${x + w + gap - 8},${y + h / 2 - 4} ${x + w + gap - 8},${y + h / 2 + 4}" fill="#22d3ee"/>`;
    }
    x += w + gap;
    return out;
  }).join('');
  return `<svg class="model-svg" viewBox="0 0 720 172" xmlns="http://www.w3.org/2000/svg">
    ${boxes}
    <text class="arch-note" x="10" y="122">Detect：接收端检测到对端终端；Polling：交换 TS1 / TS2，完成 bit lock、symbol lock 与 lane 极性纠正。</text>
    <text class="arch-note" x="10" y="140">Configuration：协商 link number、lane 数与速率并训练 EQ；部分 lane 失败则降宽（×16 → ×8 / ×4）后重训。</text>
    <text class="arch-note" x="10" y="158">L0 只代表 PHY 链路可用；CXL 还要 CXL.io 枚举 → 写 CXL Link Control → CXS 信用 → RUN（见下方启动状态机）。</text>
  </svg>`;
}

const CXS_LINK_STEPS = [
  ['1', '释放 PERST#，PHY 退出复位', '参考时钟与电源必须先稳定'],
  ['2', 'REF CLK 稳定，PLL 锁定', 'PLL 未锁 → 不进入 Detect'],
  ['3', 'Detect：RX 检测对端终端（电气空闲退出）', '对端未上电 / 未就绪则停在 Detect'],
  ['4', 'Polling：交换 TS1 / TS2，完成 bit / symbol lock 与 lane 极性纠正', '速率过高 → 降低速率重试'],
  ['5', 'Configuration：协商 link number、lane 数、速率，训练 TX / RX EQ', '部分 lane 失败 → 降宽 ×16 → ×8 / ×4'],
  ['6', 'L0：PCIe 链路可收发 TLP', '进入 CXL 层协商，不再停留在 PCIe 功能'],
  ['7', 'CXL.io 枚举 → 写 CXL Link Control → CXS 信用 → RUN', '任一侧不支持 → 退回 PCIe 功能'],
];

const CXS_PHY_ROLES = [
  ['PCS', '编码 / 解码（128b/130b 或 Flit 的 FEC / CRC）、加扰、通道对齐', '把 CXS 送来的包变成 lane 上的符号与 Flit'],
  ['PMA', 'lane 按 4 lane 一组绑定：x16 = 4 个、x8 = 2 个、x4 = 1 个 x4 macro；每 lane SerDes、CDR、TX FFE / RX CTLE + DFE', '决定可用的 lane 数与单 lane 速率'],
  ['PLL / REF CLK', '共享 100 MHz（CC）或独立源（SRS）；per-lane RPLL', '参考时钟不稳 → PLL 不锁 → LTSSM 停在上电态'],
  ['AC 耦合', 'TX 侧串接电容隔直，两侧共模与供电域独立', '芯片间电压域不同也能互连'],
  ['Retimer', '可选，重建信号但不终止 LTSSM', '长走线 / 跨板时使用，多一跳延迟'],
  ['LTSSM', 'Detect → Polling → Configuration → L0 → Recovery', '宽度、速率、EQ 协商与错误恢复'],
  ['弹性缓冲', 'SKP 有序集插入 / 删除，吸收跨时钟域漂移', 'CC / SRS 的 ppm 差异在此被吸收'],
];

function cxsStatesSvg() {
  const boxes = [
    ['L0 / PCIe', '#38bdf8'],
    ['CXL.io 枚举', '#38bdf8'],
    ['CXL 使能', '#a78bfa'],
    ['CXS 信用', '#fbbf24'],
    ['RUN', '#34d399'],
  ];
  const w = 118;
  const gap = 18;
  let x = 22;
  const parts = boxes.map(([t, c], i) => {
    let out = `<rect x="${x}" y="38" width="${w}" height="46" rx="8" fill="#0c1729" stroke="${c}"/>
      <text class="blk-title" x="${x + w / 2}" y="65" text-anchor="middle" style="font-size:10px">${t}</text>`;
    if (i < boxes.length - 1) {
      out += `<line x1="${x + w}" y1="61" x2="${x + w + gap - 4}" y2="61" stroke="${c}" stroke-width="1.3"/>
        <polygon points="${x + w + gap},61 ${x + w + gap - 8},57 ${x + w + gap - 8},65" fill="${c}"/>`;
    }
    x += w + gap;
    return out;
  }).join('');
  return `<svg class="model-svg" viewBox="0 0 700 150" xmlns="http://www.w3.org/2000/svg">
    ${parts}
    <path d="M470,84 L470,112 L80,112 L80,90" fill="none" stroke="#f87171" stroke-width="1.2" stroke-dasharray="5 4"/>
    <polygon points="80,86 76,94 84,94" fill="#f87171"/>
    <text class="arch-label" x="275" y="126" text-anchor="middle" style="fill:#f87171">协议错误 / 链路降级 → Recovery，重新枚举或退回 PCIe</text>
    <text class="arch-note" x="10" y="26">CXL 链路启动顺序：PCIe LTSSM → CXL.io → cache/mem → CXS 信用 → 一致性运行</text>
  </svg>`;
}

/** CXS over CXL 模型：芯片间一致性、协议映射与启动状态机。 */
export function cxsModel(ctx = {}) {
  const link = ctx.link || {};
  const gen = link.gen ?? 5;
  const width = link.width ?? 16;
  return `<div class="model-head">
      <span class="model-badge">CXS over CXL · 芯片间一致性</span>
      Gen${gen} ×${width} · CHI → CXS → CXL.cache / mem · 点方块查看细节
    </div>

    ${sect('参考架构', '两个 SoC 各带 CMN 网格与 HN-F / SN-F；CXS 把 CHI 侧请求送进 CXL 控制器，控制器再经 x16 SerDes PHY 跨芯片传输')}
    ${cxsArch(width)}

    ${sect('技术背景', 'CXS 是 AMBA 的流式接口，不定义一致性；一致性仍由 CHI 与 HN-F 决定')}
    ${stateTable(['主题', '说明'], CXS_BG)}
    <p class="hint">CXS 的职责是「把 CXL 包高效、可靠地搬进搬出控制器」：它提供信用流控、多协议流与宽接口包合并，
      不理解 cache 行状态，也不产生 snoop。真正的一致性由 CMN 的 HN-F / Snoop Filter 与 CXL.cache 的 DCOH 共同完成。</p>

    ${sect('协议映射', 'CHI 的 REQ / SNP / RSP / DAT 四类通道经 CXS 映射到 CXL.cache / CXL.mem')}
    ${stateTable(['CHI 通道', 'CXS 流', 'CXL 子协议', '作用'], CXS_MAP)}

    ${sect('一次远程读', 'RN-F 发起读，经 HN-F 与 CXS 进入 CXL.mem，对端 SN-F 访问 DDR 后原路返回')}
    ${demo(cxsFlowSvg(), '跨芯片读的六步：CHI 请求 → CXL.mem 请求 → 对端 CXS → SN-F → 数据返回。CXL.cache 场景还会插入 SNP。', [
    '<i class="sw blue"></i>① CHI REQ：RN-F 向 HN-F 发起 ReadShared / ReadMem。',
    '<i class="sw amber"></i>② CXL 包：HN-F 生成 CXL.mem 请求，经 CXS 交给控制器。',
    '<i class="sw green"></i>③–④ 对端：CXS 解包，SN-F 访问 DDR，DAT 原路返回。',
    '⑤–⑥ 完成：CXL 完成包回到 HN-F，再以 CHI DAT + RSP 交付 RN-F。',
  ])}
    <p class="hint">远程缓存场景使用 CXL.cache：设备侧 RN-F 的请求由 DCOH 代理，HN-F 通过 SNP 通道 snoop 本地 cache；
      命中时由 cache 直接提供数据，未命中才访问 DDR。写回与失效使用 MakeUnique / WriteBack。</p>

    ${sect('链路构建（PHY / LTSSM）', `控制器之下是 x${width} SerDes PHY（${pmaMacroCount(width)} 个 x4 PMA macro）：REF CLK 与 PLL 锁定后，LTSSM 经 Detect / Polling / Configuration 建链到 L0`)}
    ${demo(cxsPhyLinkSvg(), '物理层建链六步：上电 → 参考时钟 / PLL → Detect → Polling → Configuration → L0，之后才轮到 CXL.io 枚举与 CXL 使能。', [
    '<i class="sw blue"></i>上电与时钟：PERST# 释放后 PHY 退出复位，REF CLK 稳定且 PLL 锁定才会进入 Detect。',
    '<i class="sw amber"></i>训练：Polling 交换 TS1 / TS2 完成 bit / symbol lock 与极性纠正；Configuration 协商 link number、lane 数、速率并训练 EQ。',
    '<i class="sw green"></i>L0：链路可以传 TLP，但对 CXL 而言只是「PCIe 链路已就绪」，cache / mem 还没开。',
    '降级：宽度或速率协商失败时 LTSSM 会降宽 / 降速重训；仍失败则停在 Detect，软件侧表现为链路不上。',
  ])}
    ${stateTable(['阶段', '动作', '失败 / 降级'], CXS_LINK_STEPS)}
    <p class="hint">链路能否起来取决于电气前提：参考时钟必须存在且稳定（CC / SRS 都可，但要两侧一致）、AC 耦合电容与端接正确、
      均衡能覆盖通道损耗。芯片间长走线加 Retimer 可以让 LTSSM 透明地拿到可用信号，但会多一跳延迟，且 Retimer 本身不参与 CXL 层协商。</p>

    ${sect('PHY 子模块', '建链过程由 PCS / PMA / PLL / LTSSM 分工完成，任何一环异常都表现为「链路不上」')}
    ${stateTable(['子模块', '职责', '对 CXS / CXL 的影响'], CXS_PHY_ROLES)}

    ${sect('启动状态机', 'PCIe 链路先起来，CXL.io 完成枚举，再启用 cache / mem，最后初始化 CXS 信用')}
    ${cxsStatesSvg()}
    ${stateTable(['状态', '动作', '失败处理'], CXS_STATES)}

    ${sect('能力与配置', '枚举阶段读取 CXL DVSEC；CXS 侧配置流数与信用')}
    ${stateTable(['能力 / 寄存器', '关键内容'], CXS_CAPS)}

    ${sect('延迟与带宽', '芯片间一致性链路的延迟由 CHI、CXS、PHY 串行化与链路传输共同组成')}
    ${formula([
    'T_total = T_CHI + T_CXS + T_PHY_tx + T_link + T_PHY_rx + T_CXS + T_mem',
    'T_PHY_tx + T_PHY_rx = 串行化 + CDR 相位 + 弹性缓冲 +（可选 Retimer 一跳）',
    '有效带宽 = 原始带宽 × Flit 效率 ×（1 − 协议与信用开销）',
    `当前链路 Gen${gen} ×${width}：Gen5 ×16 原始约 64 GB/s 单向；扣除 Flit / 协议开销后通常约 55–60 GB/s`,
    'CXL.io 只在枚举 / 配置时使用；数据面走 cache / mem，不能把 CXL.io 带宽当数据带宽',
  ], 'CXS 的宽接口与包合并能减少小包传输次数；但跨芯片一致性仍受 HN-F 排队、snoop 命中率与远端 DDR 延迟支配。PHY 侧每跳串行化 / 反串行化与弹性缓冲是固定的链路开销，Retimer 会再叠加一跳。')}

    ${sect('与场景的对应')}
    <p class="model-assume">本模拟器没有实现 CXS、CXL.cache / mem 或 CMN 一致性协议，也不重放芯片间事务，也不模拟 PHY 的 LTSSM 建链；模型只解释架构、建链顺序与流程。
      CXS 是 AMBA 规范，CXL 侧参考 CXL 3.2 的 CXL.io / cache / mem 分层；具体 SoC 的 HN-F 数量、Snoop Filter 容量、
      HDM Decoder 与 interleave 方式、PHY 的 lane 映射与 Retimer 数量属于实现细节，不在本模型展开。</p>`;
}

/* ---------- Neoverse N2 多芯片：CML 跨片一致性 ---------- */

const N2MC_BG = [
  ['方案定位', 'Neoverse N2 经 CMN-700 的 multi-chip 模式，把两颗 die 的 mesh 连成一个逻辑 mesh，对外呈现单一 SMP 域'],
  ['互连', 'CML（Coherent Mesh Link）：die-to-die 双向链路，承载 CHI 的 REQ / SNP / RSP / DAT 四类通道'],
  ['地址空间', '统一物理地址 + 统一节点编号；chip ID 编码在 NodeID 里，mesh 按 NodeID 跨片路由'],
  ['Home', '地址交织后每个地址只归属一个 HN-F（SLC 也可充当 Home）；排序与 snoop 都由该 Home 负责'],
  ['Snoop', 'Snoop Filter 随 Home 存放；远端副本记为 remote，snoop 经 CML 送到对端 mesh'],
  ['DVM', 'TLB / ASID 的维护操作跨片广播，保证两颗 chip 看到同一份页表'],
  ['分区模式', '不启用 multi-chip 时两颗 chip 只能做非一致分区，一致性靠软件消息传递与显式 flush'],
];

const N2MC_COH = [
  ['单一 Home', '地址交织后每一行只属于一个 HN-F，可能在另一颗 chip 上', '同一地址的读、写、snoop、写回都被同一个 Home 串行化，不存在双 Home 分裂'],
  ['目录 / Snoop Filter', '记录该行是否被缓存、副本在哪个 NodeID（含远端 chip）', 'snoop 可以定向发送而不是广播，跨片流量与延迟可控'],
  ['跨片 snoop', 'Snp 经 CML 到对端 mesh，由对端 RN-F 回 SnpResp；命中时 DCT 直接回数据', 'cache 行状态迁移与本地 SMP 完全一致'],
  ['CHI 排序规则', 'REQ / SNP / RSP / DAT 通道与 PoC / PoS 语义不因跨片改变', '两颗 chip 共用同一套协议规则，不需要额外的软件屏障'],
  ['写回与失效', 'WriteBack / MakeUnique 同样跨片走该地址的 Home', '任何时候最多只有一份 Modified 副本'],
  ['DVM', 'TLB 失效、ASID 变更等维护操作跨片广播并等待响应', '页表与地址空间视图在两颗 chip 上一致'],
  ['原子操作', 'far atomic 在 Home 侧执行', '跨片原子仍是单点串行化，不是近似实现'],
];

const N2MC_CMP = [
  ['CMN-700 multi-chip（CML）', 'mesh / die-to-die', '共享统一 Home 表与 Snoop Filter，跨片 snoop 是常规硬件路径', '多 die 组成一颗大 SoC，单一 SMP'],
  ['CXL.cache（CCG）', 'IO / 设备侧', 'Home 在主机侧，设备侧由 DCOH 代理一致性，snoop 走 CXL.cache', 'CPU + 加速器 / 松耦合 CPU'],
  ['CXL.mem', 'IO / 内存扩展', '只访问主机内存，设备侧不做 cache 一致性', '内存扩展 / 池化'],
  ['非一致分区', '软件', '无硬件一致性，靠消息传递与显式 flush', '成本敏感、无 SMP 需求'],
];

const N2MC_LIMITS = [
  ['配置一致', '两侧必须同一 multi-chip 配置：地址映射、NodeID 规则、CHI 版本一致', '不一致会出现路由错误或 snoop 无法回送'],
  ['链路训练', 'CML 上电顺序与训练由 CMN 配置完成，失败则只能分区运行', '链路不通就等于没有跨片 snoop'],
  ['延迟', '跨片访问比本地多一跳 CML 与对端 mesh，通常 2–3 倍本地延迟', '远端命中仍比访问 DDR 快，但要计入一致性延迟'],
  ['带宽', '跨片流量受 CML 带宽限制，交织比例决定跨片请求占比', '交织越细带宽越均衡，跨片比例也越高'],
  ['故障域', 'CML 断链后 SMP 无法维持，只能回退分区', '需要固件决策与上层迁移，不能热插拔维持 SMP'],
  ['时钟 / 功耗', '两颗 chip 可各自 DVFS，跨片请求要跨时钟域', '异步桥与弹性缓冲增加延迟'],
];

/** CML 物理链路的构成：协议层 / 链路层 / D2D PHY / 封装 / 时钟 / 复位。 */
const N2MC_LINK_LAYERS = [
  ['CML 协议层（CMN-700 内）', 'CHI 事务打包、credit 流控、重传与顺序保证', '决定跨片 snoop 与响应不丢、不乱序'],
  ['链路层', 'flit 封装、CRC 校验、重传缓冲', '误码可恢复，但重传会拉长延迟'],
  ['Die-to-Die PHY', '并行或 SerDes、CDR、lane de-skew、TX / RX 均衡', '决定单链路速率、可达距离与误码率'],
  ['封装与走线', '2.5D 中介层 / 有机基板 / 线缆', '距离越长损耗越大，可能需要 Retimer'],
  ['参考时钟', '共源或两侧独立；弹性缓冲吸收 ppm 差', '时钟不一致会让弹性缓冲溢出、丢 flit'],
  ['复位与电源', '两侧上电与复位释放顺序', '时序不对会导致训练反复失败'],
];

const N2MC_LINK_STEPS = [
  ['1', '两侧上电、按平台时序释放复位', '电源 / 复位不齐 → 训练反复失败'],
  ['2', '参考时钟稳定，D2D PLL 锁定', 'PLL 未锁 → PHY 训练不启动'],
  ['3', 'PHY 训练：lane 对齐 / de-skew、bit lock、均衡收敛', '眼图不达标 → 降速或减少 lane'],
  ['4', '链路层握手：flit 大小、CRC、重传缓冲初始化', '参数不匹配 → 链路保持 down'],
  ['5', 'CML 握手：协议版本、通道数、credit、NodeID 表', 'credit 不足 → 跨片流量被反压'],
  ['6', '一致性域合并：启用地址映射与远端 Home 描述', '未合并 → 对端地址不可见（等同分区）'],
  ['7', '跨片 snoop 与数据通路可用，SMP 生效', '任一步失败 → 固件决定是否回退分区'],
];

const N2MC_LINK_TIPS = [
  ['为什么 CML 在训练完成前必须 down', '跨片 snoop 一旦发出而链路尚未就绪，snoop 会超时，Home 侧的行会长时间处于过渡态，表现为「偶发挂死」而不是明确报错。'],
  ['封装决定 PHY 形态', '2.5D 中介层走线短、可用并行接口且延迟低；有机基板 / 线缆距离长，通常用 SerDes 并可能需要 Retimer。'],
  ['时钟与延迟确定性', '两颗 chip 可各自 DVFS，但跨片 snoop 的延迟必须可控；弹性缓冲与异步桥吸收了 ppm 差，也带来了额外延迟。'],
  ['链路带宽与交织的关系', '地址交织比例越高，跨片请求占比越高；CML 带宽不足时会先反压 Home，再反压到 RN-F。'],
];

function n2mcLinkSvg() {
  const stages = [
    ['上电 / 复位', '两侧时序对齐', '#38bdf8', ''],
    ['参考时钟 / PLL', 'D2D PLL 锁定', '#38bdf8', 'n2mc-d2d'],
    ['PHY 训练', 'lane 对齐 · 均衡', '#38bdf8', 'n2mc-d2d'],
    ['CML 握手', '版本 / credit', '#fbbf24', 'n2mc-cml'],
    ['一致性域合并', '地址映射启用', '#fbbf24', 'n2mc-mesh'],
    ['跨片 snoop', 'SMP 可用', '#34d399', 'n2mc-hnf'],
  ];
  const w = 108;
  const gap = 10;
  const y = 48;
  const h = 56;
  let x = 10;
  const boxes = stages.map(([t, d, c, key], i) => {
    let out = modelBox(x, y, w, h, t, d, c, key);
    if (i < stages.length - 1) {
      out += `<line x1="${x + w}" y1="${y + h / 2}" x2="${x + w + gap - 6}" y2="${y + h / 2}" stroke="#22d3ee" stroke-width="1.3"/>
        <polygon points="${x + w + gap},${y + h / 2} ${x + w + gap - 8},${y + h / 2 - 4} ${x + w + gap - 8},${y + h / 2 + 4}" fill="#22d3ee"/>`;
    }
    x += w + gap;
    return out;
  }).join('');
  return `<svg class="model-svg" viewBox="0 0 720 176" xmlns="http://www.w3.org/2000/svg">
    ${boxes}
    <text class="arch-note" x="10" y="126">物理层由 Die-to-Die PHY 提供：封装内 2.5D 中介层走线短、可用并行接口；有机基板或线缆距离长，通常用 SerDes 并可选 Retimer。</text>
    <text class="arch-note" x="10" y="144">顺序不能反：PLL 未锁 → PHY 训练不启动；PHY 未对齐 → CML 握手无意义；握手未完 → 一致性域不能合并，此时只能本地访问。</text>
    <text class="arch-note" x="10" y="162">CML 握手交换通道数、credit 与 NodeID 表；任一项不匹配，跨片 snoop 会路由到错误 chip 或直接超时。</text>
  </svg>`;
}

function modelBox(x, y, w, h, title, sub, color, key) {
  const attrs = key
    ? ` class="arch-link" data-arch="${key}" role="button" tabindex="0" aria-label="${title}"`
    : '';
  return `<g${attrs}>
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="7" fill="#0c1729" stroke="${color}"/>
    <text class="blk-title" x="${x + w / 2}" y="${y + Math.round(h * 0.4)}" text-anchor="middle">${title}</text>
    <text class="blk-expr" x="${x + w / 2}" y="${y + Math.round(h * 0.64)}" text-anchor="middle" style="fill:${color}">${sub}</text>
  </g>`;
}

/** 单颗 chip 的内部结构；dir=1 表示 chip A（CML 在右侧），dir=-1 表示 chip B（CML 在左侧）。 */
function n2mcChip(dir, label, tone) {
  const left = dir === 1 ? 8 : 408;
  const mirror = dir === -1;
  const x0 = mirror ? 420 : 20;
  const x1 = mirror ? 565 : 165;
  const hnX = mirror ? 620 : 20;
  const snX = mirror ? 532 : 108;
  const cmlX = mirror ? 420 : 196;
  const cmlW = 104;
  return `
    <rect x="${left}" y="30" width="304" height="180" rx="12" fill="${tone}" stroke="#2b4162" stroke-dasharray="7 5"/>
    <text class="arch-note" x="${left + 10}" y="46">${label}</text>
    ${modelBox(x0, 54, 135, 40, 'N2 Cluster 0', 'RN-F · SVE2', '#38bdf8', 'n2mc-rnf')}
    ${modelBox(x1, 54, 135, 40, 'N2 Cluster 1', 'RN-F', '#38bdf8', 'n2mc-rnf')}
    ${modelBox(mirror ? 420 : 20, 108, 280, 42, 'CMN-700 Mesh', 'CHI · DVM · 路由', '#22d3ee', 'n2mc-mesh')}
    ${modelBox(hnX, 164, 80, 38, 'HN-F + SLC', 'Home · Snoop', '#34d399', 'n2mc-hnf')}
    ${modelBox(snX, 164, 80, 38, 'SN-F / DDR', '本地内存', '#94a3b8', 'n2mc-snf')}
    ${modelBox(cmlX, 164, cmlW, 38, 'CML Port', 'die-to-die', '#fbbf24', 'n2mc-cml')}
    <line x1="${x0 + 67}" y1="94" x2="${x0 + 67}" y2="108" stroke="#38bdf8" stroke-width="1.2"/>
    <line x1="${x1 + 67}" y1="94" x2="${x1 + 67}" y2="108" stroke="#38bdf8" stroke-width="1.2"/>
    <line x1="${hnX + 40}" y1="150" x2="${hnX + 40}" y2="164" stroke="#34d399" stroke-width="1.2"/>
    <line x1="${snX + 40}" y1="150" x2="${snX + 40}" y2="164" stroke="#94a3b8" stroke-width="1.2"/>
    <line x1="${cmlX + cmlW / 2}" y1="150" x2="${cmlX + cmlW / 2}" y2="164" stroke="#fbbf24" stroke-width="1.2"/>`;
}

function n2mcArch() {
  const linkY = 178;
  return `<svg class="model-svg" viewBox="0 0 720 336" xmlns="http://www.w3.org/2000/svg">
    <rect x="8" y="6" width="704" height="18" rx="6" fill="rgba(56,189,248,0.06)" stroke="#2b4162" stroke-dasharray="4 4"/>
    <text class="arch-label" x="360" y="19" text-anchor="middle">统一物理地址空间 · 统一 NodeID（chip ID 参与路由）· 两个 mesh 组成一个逻辑 mesh</text>

    ${n2mcChip(1, 'Chip A · N2（node 0）', 'rgba(56,189,248,0.05)')}
    ${n2mcChip(-1, 'Chip B · N2（node 1）', 'rgba(167,139,250,0.05)')}

    <g class="arch-link" data-arch="n2mc-cml" role="button" tabindex="0" aria-label="CML 跨片链路">
      <rect x="300" y="164" width="120" height="38" fill="transparent"/>
      <line x1="300" y1="${linkY - 5}" x2="420" y2="${linkY - 5}" stroke="#fbbf24" stroke-width="1.4"/>
      <polygon points="416,${linkY - 5} 408,${linkY - 9} 408,${linkY - 1}" fill="#fbbf24"/>
      <line x1="300" y1="${linkY + 7}" x2="420" y2="${linkY + 7}" stroke="#fbbf24" stroke-width="1.2" stroke-dasharray="5 4"/>
      <polygon points="304,${linkY + 7} 312,${linkY + 3} 312,${linkY + 11}" fill="#fbbf24"/>
    </g>
    <text class="arch-label" x="360" y="160" text-anchor="middle" style="fill:#fbbf24">REQ / RSP</text>
    <text class="arch-label" x="360" y="216" text-anchor="middle" style="fill:#fbbf24">SNP / DAT</text>

    <text class="arch-note" x="10" y="236">一致性由「地址 → Home」决定：请求先到该地址的 HN-F，由它查 Snoop Filter 并决定是否跨片 snoop，再回数据给请求方。</text>
    <text class="arch-note" x="10" y="254">跨片 snoop 与数据回送都走 CML；因此 CML 不只是数据传输通道，也是 cache 行状态迁移的一部分。</text>
    <text class="arch-note" x="10" y="272">两颗 chip 各可独立 DVFS，但必须共享同一物理地址映射与 NodeID 规则，否则 Home 会算错归属。</text>
    <text class="arch-note" x="10" y="290">不启用 multi-chip 时只能做非一致分区：两颗 chip 各自一套地址空间，靠消息传递与显式 flush 同步。</text>
  </svg>`;
}

function n2mcFlowSvg() {
  const lanes = [86, 250, 420, 620];
  const labels = ['Chip A · RN-F', 'Chip A · HN-F', 'CML 链路', 'Chip B · RN-F'];
  const steps = [
    [58, 0, 1, '#38bdf8', '① ReadShared（该行在 B 侧有副本）'],
    [96, 1, 2, '#fbbf24', '② Snp 经 CML 送往对端 mesh'],
    [134, 2, 3, '#fbbf24', '③ 对端 RN-F 收到 snoop'],
    [172, 3, 2, '#34d399', '④ SnpResp + 数据（DCT，命中直接回）'],
    [210, 2, 1, '#34d399', '⑤ 数据回 Home，更新 Snoop Filter'],
    [248, 1, 0, '#38bdf8', '⑥ 数据交给请求方（双方均为 Shared）'],
  ];
  const mk = ([y, from, to, color, label]) => {
    const dir = to > from ? 1 : -1;
    const x1 = lanes[from];
    const x2 = lanes[to];
    return `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${color}" stroke-width="1.3"/>
      <polygon points="${x2},${y} ${x2 - 7 * dir},${y - 3.5} ${x2 - 7 * dir},${y + 3.5}" fill="${color}"/>
      <text class="arch-label" x="${(x1 + x2) / 2}" y="${y - 7}" text-anchor="middle" style="fill:${color}">${label}</text>`;
  };
  return `<svg class="model-svg" viewBox="0 0 720 290" xmlns="http://www.w3.org/2000/svg">
    ${lanes.map((x, i) => `<line x1="${x}" y1="36" x2="${x}" y2="272" stroke="#22314c" stroke-dasharray="4 4"/>
      <rect x="${x - 62}" y="16" width="124" height="20" rx="6" fill="#0c1729" stroke="#2b4162"/>
      <text class="blk-title" x="${x}" y="30" text-anchor="middle" style="font-size:10px">${labels[i]}</text>`).join('')}
    ${steps.map(mk).join('')}
    <text class="arch-note" x="10" y="284">未命中时 Home 直接让本地 SN-F 访问 DDR，不产生跨片 snoop；跨片只在「对端有副本」时发生。</text>
  </svg>`;
}

/** Neoverse N2 多芯片模型：两颗 CPU chip 经 CML 组成单一一致性域。 */
export function n2mcModel(ctx = {}) {
  return `<div class="model-head">
      <span class="model-badge">Neoverse N2 · 多芯片一致性（CML）</span>
      2 × chiplet · CMN-700 mesh 经 CML 组成单一 SMP 域 · 点方块查看一致性细节
    </div>

    ${sect('参考架构', '两颗 N2 chip 各带 CMN-700 mesh、HN-F + SLC 与本地 DDR；CML 把两个 mesh 连成一个逻辑 mesh')}
    ${n2mcArch()}

    ${sect('物理链路构建', 'CML 之上是链路层的 flit / credit，之下是 Die-to-Die PHY；两者都训练完成后，一致性域才能真正合并')}
    ${demo(n2mcLinkSvg(), 'CML 建链六步：上电复位 → 参考时钟 / D2D PLL → PHY 训练 → CML 握手 → 一致性域合并 → 跨片 snoop 可用。', [
    '<i class="sw blue"></i>①–③ 电气就绪：两侧复位释放、参考时钟稳定、D2D PLL 锁定后才能开始 lane 对齐与均衡训练。',
    '<i class="sw amber"></i>④–⑤ 协议就绪：链路层协商 flit / CRC / 重传缓冲，CML 协商版本、通道数、credit 与 NodeID 表。',
    '<i class="sw green"></i>⑥ 一致性就绪：启用地址映射与远端 Home 描述后，跨片 snoop 才合法，SMP 此时才成立。',
    '训练未完成时 CML 端口必须保持 down：提前发 snoop 会超时，Home 侧行卡在过渡态，表现为偶发挂死。',
  ])}
    ${stateTable(['链路层次', '内容', '对跨片一致性的影响'], N2MC_LINK_LAYERS)}
    ${stateTable(['步骤', '动作', '失败 / 降级'], N2MC_LINK_STEPS)}
    <p class="hint">CML 的物理层不是 CMN-700 的一部分：CMN-700 提供 CML 端口与协议，实际 PHY 由封装形态决定（并行 D2D 或 SerDes）。
      因此同一个 N2 多芯片设计，换成不同封装与 PHY，跨片延迟与可达带宽都会变化，而一致性语义不变。</p>

    ${sect('建链要点', '四个容易踩坑的地方：链路提前 up、封装形态、时钟域、带宽与交织的匹配')}
    ${stateTable(['要点', '说明'], N2MC_LINK_TIPS)}

    ${sect('技术背景', 'multi-chip 不是把两台机器用网线连起来，而是把两颗 die 的 mesh 扩展成一个一致性域')}
    ${stateTable(['主题', '说明'], N2MC_BG)}
    <p class="hint">关键点：一致性并不依赖额外的一致性协议，而是把同一套 CHI 规则扩展过 CML。只要「每个地址只有一个 Home」成立，
      跨片 snoop 就与本地 snoop 等价；这也解释了为什么两颗 chip 必须共享同一套地址映射与 NodeID 规则。</p>

    ${sect('一致性如何保证', '七个机制叠在一起：单一 Home、目录式 Snoop Filter、跨片 snoop、CHI 排序、写回唯一性、DVM 与原子')}
    ${stateTable(['机制', '做法', '保证点'], N2MC_COH)}

    ${sect('一次跨片读', '读命中远端 cache：数据由对端 RN-F 经 CML 直接返回，不访问 DDR')}
    ${demo(n2mcFlowSvg(), '跨片读的六步：请求先到 Home，Home 查目录后定向 snoop 对端，数据经 CML 回送并更新目录。', [
    '<i class="sw blue"></i>①–② 请求进 Home：Chip A 的 RN-F 发 ReadShared，A 的 HN-F 是这行地址的 Home，查出副本在 Chip B。',
    '<i class="sw amber"></i>③–④ 定向 snoop：Snp 经 CML 送到 Chip B，B 的 RN-F 回 SnpResp 并带数据（DCT），不需要读 DDR。',
    '<i class="sw green"></i>⑤–⑥ 回数据：Home 更新 Snoop Filter（B 仍为 Shared），把数据交给请求方。',
    '写回路径同理：MakeUnique 与 WriteBack 都先到 Home，保证任何时刻最多一份 Modified。',
  ])}
    <p class="hint">如果该行没有被任何 cache 持有，Home 直接让本地 SN-F 读 DDR，整条路径不跨片。跨片 snoop 只发生在「对端有副本」的情况，
      这也是目录式 Snoop Filter 相对广播式 snoop 的价值：把跨片流量压到必要的那部分。</p>

    ${sect('与其他跨片方案的区别', 'CML 是 mesh 级一致性；CXL 是 IO 级一致性，两者的 Home 位置与 snoop 路径不同')}
    ${stateTable(['方案', '耦合层级', '一致性机制', '典型场景'], N2MC_CMP)}

    ${sect('约束与代价', '多芯片 SMP 的收益是核数与容量，代价是跨片延迟、CML 带宽与故障域')}
    ${stateTable(['约束', '内容', '后果'], N2MC_LIMITS)}

    ${sect('延迟与带宽', '本地访问与跨片访问的差别集中在一跳 CML 与对端 mesh；CML 本身又由串行化 / 飞行时间 / 反串行化组成')}
    ${formula([
    'T_local = T_RN + T_mesh + T_HN + T_SN + T_DDR',
    "T_remote = T_RN + T_mesh + T_HN + T_CML + T_mesh' + T_snp + T_CML + T_resp",
    'T_CML = 串行化 + 飞行时间 / 走线 + 反串行化（+ Retimer 一跳）',
    '跨片占比 = 交织比例（双 chip 默认各 1/2 地址区间）',
    '有效带宽 = min(mesh_A, CML, mesh_B)',
  ], '远端命中省掉了 DDR 访问，但仍有两跳 CML：多芯片方案的收益来自核数与容量，而不是把远端内存当本地内存用。交织粒度越细，带宽越均衡，跨片请求占比也越高；CML 带宽不足时先反压 Home，再反压到 RN-F。')}

    ${sect('与场景的对应')}
    <p class="model-assume">本模拟器没有实现 CMN-700、CML 或 CHI，也不重放跨片事务，也不模拟 D2D PHY 的训练过程；模型只解释 multi-chip 的一致性机制、建链顺序与代价。
      Neoverse N2 的 mesh 规模（每颗最多 128 核）、SLC 容量、CML 通道数、D2D PHY 形态（并行 / SerDes / Retimer）与交织粒度属于具体实现；
      此处以「两颗 N2 chip」为例，与 PCIe 侧的 CXL / CXS 模型对照着看更容易区分 mesh 级一致性与 IO 级一致性。</p>`;
}

/* ---------- TPH：TLP 处理提示 ---------- */

const TPH_MODES = [
  ['ST 模式', '在 Memory Request 头部预留字段里携带 8 bit Steering Tag（ST[7:0]）', '不加前缀、兼容性好；但只适用于 Memory Request'],
  ['Extended TPH（TPH Prefix）', '用 TPH TLP Prefix 携带 ST，可用于更多 TLP 类型，不依赖头部空闲字段', '需要接收方识别该前缀；不识别时按普通 TLP 处理'],
];

const TPH_REG = [
  ['TPH Requester Capability（0017h）', '声明支持的 TPH 模式、ST 表项数（0 / 16 / 256）与 ST 表位置'],
  ['TPH Requester Control', 'TPH Requester Enable：00 关闭、01 ST 模式、10 Extended 模式；切换前必须先关闭'],
  ['ST 表', '每项 16 bit，低 8 bit 是 ST；位置可在 Capability 结构内或 MSI-X Table 区域'],
  ['ST 与策略的映射', '由平台软件约定：缓存到 LLC、定向到某个 cache slice、直接到内存等；硬件只按表执行'],
  ['兼容规则', '接收方必须能处理带 TPH 前缀的 TLP；不实现 TPH 时按普通 TLP 处理，不报错'],
];

const TPH_STEPS = [
  ['1', '读 TPH Requester Capability，确认模式与 ST 表大小', '不支持 → 不使用 TPH'],
  ['2', '按平台策略写 ST 表（或使用硬件默认表）', '表项未初始化 → ST 无效，按默认路径处理'],
  ['3', '写 Control 使能 ST / Extended 模式', '模式与对端不匹配 → hint 被忽略'],
  ['4', 'DMA 请求携带 ST（头部字段或 TPH 前缀）', 'ST 越界 → 接收方按自身策略忽略提示'],
  ['5', '接收方按 ST 决定放置位置并完成写', '忽略 hint → 功能正常，只是没有收益'],
];

function tphFlowSvg() {
  const boxes = [
    ['EP · DMA 引擎', '带 ST 发请求', '#38bdf8', 'tph-ep'],
    ['TPH Requester', 'ST 表 + Enable', '#38bdf8', 'tph-req'],
    ['TLP（ST / Prefix）', '提示随包走', '#22d3ee', 'tph-tlp'],
    ['RC / Home', '按 ST 选落点', '#a78bfa', 'tph-rc'],
    ['LLC slice / DRAM', '命中或直达内存', '#34d399', 'tph-target'],
  ];
  const w = 130;
  const gap = 12;
  const y = 44;
  const h = 54;
  let x = 10;
  const parts = boxes.map(([t, d, c, key], i) => {
    let out = modelBox(x, y, w, h, t, d, c, key);
    if (i < boxes.length - 1) {
      out += `<line x1="${x + w}" y1="${y + h / 2}" x2="${x + w + gap - 6}" y2="${y + h / 2}" stroke="#22d3ee" stroke-width="1.3"/>
        <polygon points="${x + w + gap},${y + h / 2} ${x + w + gap - 8},${y + h / 2 - 4} ${x + w + gap - 8},${y + h / 2 + 4}" fill="#22d3ee"/>`;
    }
    x += w + gap;
    return out;
  }).join('');
  return `<svg class="model-svg" viewBox="0 0 720 176" xmlns="http://www.w3.org/2000/svg">
    ${parts}
    <text class="arch-note" x="10" y="128">ST 只是提示：接收方可以忽略，忽略时行为等同普通 TLP，功能正确性不变，也不改变排序与 completion。</text>
    <text class="arch-note" x="10" y="146">收益来自「数据放到 CPU 会读的 cache slice」：减少 snoop 与一次内存往返；hint 不准只是没收益，不会出错。</text>
    <text class="arch-note" x="10" y="164">ST 模式与 Extended 模式不能混用：双方按 Capability / Control 协商，切换前先把 TPH Requester Enable 关掉。</text>
  </svg>`;
}

/** TPH 处理提示模型：用 Steering Tag 把数据指向合适的 cache slice。 */
export function tphModel() {
  return `<div class="model-head">
      <span class="model-badge">TPH · TLP 处理提示</span>
      Steering Tag 随 TLP 携带 · 接收方按提示放置数据 · 提示可被忽略
    </div>

    ${sect('参考架构', '请求方按 ST 表给 TLP 打提示；RC / Home 按 ST 决定落点，命中时数据直接进目标 cache slice')}
    ${demo(tphFlowSvg(), '一条带 TPH 的 DMA 写：DMA 引擎查 ST 表 → TLP 携带 ST / Prefix → RC 按 ST 选落点 → 数据进 LLC slice 或直达内存。', [
    '<i class="sw blue"></i>①–② 请求方：DMA 引擎按用途选 ST，TPH Requester 负责 ST 表与模式使能。',
    '<i class="sw amber"></i>③ 提示随包：ST 在头部字段（ST 模式）或 TPH Prefix（Extended 模式）中，不改变 TLP 语义。',
    '<i class="sw green"></i>④–⑤ 接收方：RC / Home 按 ST 选择 cache slice；落点命中时省掉一次内存往返与 snoop。',
    '边界：ST 越界、对端未使能或不支持时，提示被忽略，TLP 仍按普通写处理。',
  ])}

    ${sect('两种携带方式', 'ST 模式用头部字段，Extended 模式用 TPH TLP Prefix')}
    ${stateTable(['模式', '做法', '限制'], TPH_MODES)}

    ${sect('寄存器与使能', 'TPH Requester 扩展能力（0017h）负责声明模式与 ST 表')}
    ${stateTable(['寄存器 / 结构', '内容'], TPH_REG)}
    ${stateTable(['步骤', '动作', '失败 / 忽略'], TPH_STEPS)}

    ${sect('收益与边界', 'TPH 只优化数据放置，不改变功能语义')}
    ${formula([
    '有 TPH：写直达目标 LLC slice → 消费者命中 LLC，省一次内存往返与 snoop',
    '无 TPH：写先落内存，消费者读时再从内存取回',
    '收益 ≈ 一次 DRAM 往返 + snoop 开销（与命中率相关，不是固定值）',
    'hint 不准确 → 数据放到别处，功能正确但没有收益',
  ], '因此 TPH 的效果完全取决于平台软件对 ST 编码的约定与消费者的访问模式；它不会让一条写变快，只会让「后续读」更容易命中。')}

    ${sect('与场景的对应')}
    <p class="model-assume">本模拟器没有实现 TPH Requester、ST 表或 DMA 引擎，也不重放带 TPH 的 TLP；模型只解释提示机制、寄存器与收益边界。
      实际 ST 编码由平台软件与缓存策略约定，具体取值不在规范中固定；不同实现的 ST 表大小（0 / 16 / 256 项）与位置也不同。</p>`;
}

/* ---------- PTM：精确时间测量 ---------- */

const PTM_COMPONENTS = [
  ['PTM Time Source', '通常位于 RC 或上游，提供 PTM 时基', '缺失则整条层级没有统一时间基准'],
  ['PTM Responder', '收 PTM Request 打 t2、回 PTM Response 打 t3', 'RC 与每个 Switch 都可承担'],
  ['PTM Requester', '发 PTM Request 记录 t1，收 Response 记录 t4', '通常在 EP；一个层级可有多个'],
  ['PTM Extended Capability（001Fh）', 'Capability / Control / Status：声明角色、使能与状态', 'Requester 与 Responder 各自实现'],
  ['PTM Request / Response TLP', '专用 TLP，携带时间戳', '受 L0 与流控约束，不能走低功耗态'],
];

const PTM_STEPS = [
  ['1', '确认路径上所有组件支持 PTM 且已使能', '任一跳缺失 → 无法建立 PTM'],
  ['2', 'Requester 周期发 PTM Request，记录 t1', '链路不在 L0 → 本次测量失败'],
  ['3', 'Responder 收到时打 t2，回 Response 时打 t3', 'Responder 未使能 → 不响应'],
  ['4', 'Requester 收到 Response，记录 t4', '丢包 / 重传 → 样本作废'],
  ['5', '算 offset 与单向延迟；多次采样估计漂移', '延迟不对称 → 系统误差'],
  ['6', '按 offset 修正本地时间戳供应用使用', 'offset 跳变 → 限幅或重新收敛'],
];

const PTM_ERRORS = [
  ['延迟不对称', '上下行路径不同（不同跳数 / 不同 lane）造成固定偏差', '误差 = |delay_up − delay_down| / 2'],
  ['时钟漂移', '两侧晶振 ppm 不同，offset 随时间线性变化', '漂移率 ≈ Δoffset / 采样间隔'],
  ['低功耗', '链路进 L1 / L2 或重训期间无法测量', '回 L0 后重新收敛'],
  ['排队抖动', 'Request / Response 在 Switch 中被反压或排队', '多次采样取最小延迟或中值'],
  ['时间源切换', 'RC 侧时基切换造成阶跃', '需要状态位并让上层重新同步'],
];

function ptmArchSvg() {
  return `<svg class="model-svg" viewBox="0 0 720 210" xmlns="http://www.w3.org/2000/svg">
    ${modelBox(20, 44, 180, 56, 'PTM Time Source', 'RC / 上游时基', '#38bdf8', 'ptm-source')}
    ${modelBox(270, 44, 180, 56, 'Switch · 中继', '逐跳测量', '#22d3ee', 'ptm-relay')}
    ${modelBox(520, 44, 180, 56, 'EP · Requester', 't1 / t4', '#a78bfa', 'ptm-requester')}

    <line x1="200" y1="66" x2="268" y2="66" stroke="#22d3ee" stroke-width="1.3"/>
    <polygon points="264,66 256,62 256,70" fill="#22d3ee"/>
    <line x1="450" y1="66" x2="518" y2="66" stroke="#22d3ee" stroke-width="1.3"/>
    <polygon points="514,66 506,62 506,70" fill="#22d3ee"/>
    <line x1="200" y1="82" x2="268" y2="82" stroke="#a78bfa" stroke-width="1.2" stroke-dasharray="5 4"/>
    <polygon points="204,82 212,78 212,86" fill="#a78bfa"/>
    <line x1="450" y1="82" x2="518" y2="82" stroke="#a78bfa" stroke-width="1.2" stroke-dasharray="5 4"/>
    <polygon points="454,82 462,78 462,86" fill="#a78bfa"/>

    ${modelBox(20, 122, 680, 44, '任一跳不支持 PTM', '该 EP 就无法建立 PTM：时间分发不会跨过缺失环节', '#f87171', 'ptm-gap')}

    <text class="arch-note" x="10" y="186">PTM 逐跳测量：每段链路各自算传播延迟，端到端误差是所有跳误差之和。</text>
    <text class="arch-note" x="10" y="204">测量要求链路处于 L0；L1 / 低功耗或重训期间没有可用的时间戳。</text>
  </svg>`;
}

function ptmSeqSvg() {
  const xr = 130;
  const xs = 560;
  const ty = 84;
  const ry = 150;
  return `<svg class="model-svg" viewBox="0 0 720 216" xmlns="http://www.w3.org/2000/svg">
    <rect x="${xr - 70}" y="18" width="140" height="22" rx="6" fill="#0c1729" stroke="#2b4162"/>
    <text class="blk-title" x="${xr}" y="33" text-anchor="middle" style="font-size:10px">EP · Requester</text>
    <rect x="${xs - 70}" y="18" width="140" height="22" rx="6" fill="#0c1729" stroke="#2b4162"/>
    <text class="blk-title" x="${xs}" y="33" text-anchor="middle" style="font-size:10px">RC / Switch · Responder</text>
    <line x1="${xr}" y1="40" x2="${xr}" y2="196" stroke="#22314c" stroke-dasharray="4 4"/>
    <line x1="${xs}" y1="40" x2="${xs}" y2="196" stroke="#22314c" stroke-dasharray="4 4"/>

    <line x1="${xr}" y1="${ty}" x2="${xs}" y2="${ty}" stroke="#22d3ee" stroke-width="1.4"/>
    <polygon points="${xs},${ty} ${xs - 8},${ty - 4} ${xs - 8},${ty + 4}" fill="#22d3ee"/>
    <text class="arch-label" x="${(xr + xs) / 2}" y="${ty - 8}" text-anchor="middle" style="fill:#22d3ee">PTM Request</text>
    <text class="arch-label" x="${xr + 6}" y="${ty + 14}" style="fill:#38bdf8">t1</text>
    <text class="arch-label" x="${xs - 20}" y="${ty + 14}" style="fill:#38bdf8">t2</text>

    <line x1="${xs}" y1="${ry}" x2="${xr}" y2="${ry}" stroke="#a78bfa" stroke-width="1.4"/>
    <polygon points="${xr},${ry} ${xr + 8},${ry - 4} ${xr + 8},${ry + 4}" fill="#a78bfa"/>
    <text class="arch-label" x="${(xr + xs) / 2}" y="${ry - 8}" text-anchor="middle" style="fill:#a78bfa">PTM Response</text>
    <text class="arch-label" x="${xs - 20}" y="${ry + 14}" style="fill:#c4b5fd">t3</text>
    <text class="arch-label" x="${xr + 6}" y="${ry + 14}" style="fill:#c4b5fd">t4</text>

    <text class="arch-note" x="10" y="208">t1 / t4 用请求方时钟，t2 / t3 用响应方（PTM）时钟；上下行对称假设下可解出 offset 与单向延迟。</text>
  </svg>`;
}

/** PTM 精确时间测量模型：用四次时间戳交换对齐两侧时钟。 */
export function ptmModel() {
  return `<div class="model-head">
      <span class="model-badge">PTM · 精确时间测量</span>
      PTM Request / Response 四次时间戳 · 逐跳测量 · 亚微秒级同步
    </div>

    ${sect('参考架构', 'RC 提供 PTM 时基，Switch 逐跳中继，EP 作为 Requester 测出与本地上游时钟的偏差')}
    ${ptmArchSvg()}

    ${sect('四次时间戳', '一次 Request / Response 交换给出四个时间戳，解出 offset 与单向延迟')}
    ${demo(ptmSeqSvg(), 't1 发出请求、t2 对端收到、t3 对端回复、t4 本地收到；上下行对称时可直接解出 offset 与传播延迟。', [
    '<i class="sw blue"></i>t1 / t4 在 Requester 本地时钟上打点；t2 / t3 在 Responder 的 PTM 时钟上打点。',
    '<i class="sw amber"></i>往返总时间 (t4 − t1) 减去对端处理时间 (t3 − t2)，剩下的就是两段链路延迟之和。',
    '<i class="sw green"></i>offset 用两次采样估计漂移：漂移率 ≈ Δoffset / Δt，采样间隔越大越准。',
    '不对称的延迟不会被这套方法消除，只会变成固定偏差：这是 PTM 精度的主要系统误差来源。',
  ])}

    ${formula([
    'offset = ((t2 − t1) + (t3 − t4)) / 2',
    'delay  = ((t4 − t1) − (t3 − t2)) / 2',
    '不对称误差 = |delay_up − delay_down| / 2',
    '漂移率 ≈ Δoffset / Δt',
  ], '四个时间戳都要求链路处于 L0 且没有重传；一旦发生排队或重试，该次样本应当丢弃，否则会把抖动当成 offset 跳变。')}

    ${sect('组件与寄存器', 'PTM 由 Time Source / Responder / Requester 三种角色组成，能力由 001Fh 扩展能力声明')}
    ${stateTable(['组件 / 结构', '职责', '约束'], PTM_COMPONENTS)}

    ${sect('使能流程', '先确认整条路径支持，再周期性测量并修正本地时间戳')}
    ${stateTable(['步骤', '动作', '失败处理'], PTM_STEPS)}

    ${sect('误差来源', 'PTM 的精度不取决于链路速率，而取决于延迟对称性与采样质量')}
    ${stateTable(['来源', '成因', '量化方式'], PTM_ERRORS)}

    ${sect('与场景的对应')}
    <p class="model-assume">本模拟器没有实现 PTM Request / Response、PTM 时基或时间戳修正，也不重放时间同步过程；模型只解释四次时间戳与误差来源。
      PTM 的典型精度是亚微秒级（实现好时可到数十 ns），与链路宽度 / 速率无直接关系；是否需要 PTM 取决于应用对跨设备时间戳一致性的要求。</p>`;
}

/* ---------- ACE-Lite inbound：一致性信号 ---------- */

const ACEL_CH = [
  ['AR', 'ARADDR / ARLEN / ARSIZE / ARCACHE / ARDOMAIN / ARSNOOP / ARBAR / ARUSER', 1, '#38bdf8', 'acel-ar'],
  ['R', 'RDATA / RRESP / RLAST', -1, '#38bdf8', 'acel-ar'],
  ['AW / W', 'AWADDR / AWLEN / AWSIZE / AWCACHE / AWDOMAIN / AWSNOOP / AWATOP', 1, '#a78bfa', 'acel-aw'],
  ['B', 'BRESP', -1, '#a78bfa', 'acel-aw'],
  ['AC', 'ACADDR / ACSNOOP / ACPROT', 1, '#fbbf24', 'acel-ac'],
  ['CR', 'CRRESP[4:0]', -1, '#34d399', 'acel-cr'],
  ['CD', 'CDDATA / CDLAST', -1, '#34d399', 'acel-cd'],
];

/** inbound 方向逐条信号的位宽与物理含义（ACE-Lite 侧字段）。 */
const ACEL_SIGNALS = [
  ['ARDOMAIN / AWDOMAIN', '2 bit · 主→从', '共享域：00 非共享、01 Inner Shareable、10 Outer Shareable、11 System。决定这次访问参与哪一级一致性域，DMA 写通常给 Outer 或 System'],
  ['ARSNOOP', '4 bit · 主→从', '读事务的一致性类型：0000 ReadNoSnoop（非一致读）、0001 ReadOnce（一致性读、不要求独占）；其余编码属于完整 ACE'],
  ['AWSNOOP', '3 bit · 主→从', '写事务的一致性类型：000 WriteNoSnoop、001 WriteUnique、010 WriteLineUnique（整行独占）。写方向没有 AC 通道参与'],
  ['ARBAR / AWBAR', '2 bit · 主→从', '0b00 普通访问、0b01 Barrier。Barrier 只约束跨通道顺序，不携带数据'],
  ['ARCACHE / AWCACHE', '4 bit · 主→从', 'bit0 Bufferable、bit1 Modifiable（可缓存）、bit2 Read-allocate、bit3 Write-allocate。一致性访问必须 Modifiable=1；NoSnoop 访问通常置 0，避免设备侧留下副本'],
  ['AWATOP', '6 bit · 主→从', '写原子操作编码（add / swap 等）。inbound 的原子 TLP 会带该字段，设备侧据此执行原子并回完成'],
  ['ARLEN / AWLEN', '8 bit · 主→从', 'burst 长度 = beat 数 − 1。一个 TLP 可能被拆成多个 burst（跨 4 KB 边界或 outstanding 受限时）'],
  ['ARSIZE / AWSIZE', '3 bit · 主→从', '每 beat 字节数 = 2^size，由 TLP 的 Length 与首地址对齐推导'],
  ['ARLOCK / AWLOCK', '1 bit · 主→从', 'AXI 互斥锁语义；PCIe 没有对应语义，通常恒为 0（不使用）'],
  ['ARQOS / AWQOS', '4 bit · 主→从', 'QoS 提示；多数实现恒 0，不参与 PCIe 的 TC / VC 映射'],
  ['ARUSER / AWUSER', 'N bit · 主→从', '旁路信息，常用来携带地址与控制字段的奇偶校验位，供互连检测单粒子翻转'],
  ['AxMISC · TPH', '11 bit · 主→从', 'TLP 处理提示随事务送到设备侧：TH = 提示存在、PH = 提示类型、ST = Steering Tag，与 TPH 模型的字段一致'],
  ['R / B MISC · CPL_STAT', '3 bit · 从→主', '完成状态回映射：000 SC、001 UR、010 RRS、100 CA；决定 PCIe 侧回哪种 Completion'],
  ['CSYSREQ / CSYSACK / CACTIVE', '1 bit · 双向', 'AXI 低功耗握手；桥接实现通常不支持 AXI 低功耗态，CACTIVE 恒高、AXI 时钟常开'],
  ['ACLK / ARESETn', '1 bit · 输入', 'AXI 时钟与复位。inbound 事务全部同步于 AXI 时钟域，跨到 PCIe 时钟域需要异步桥'],
];

const ACEL_CTRL = [
  ['共享域与 Cache 属性的来源', 'AxDOMAIN / AxCACHE 可由一致性控制寄存器配置，也可由控制器按 TLP 的 NoSnoop 位与地址属性自动推导；两种方式互斥'],
  ['错误映射', 'AXI 侧 SLVERR / DECERR → PCIe 侧 CA（Completer Abort）；成功完成时用 CPL_STAT 选择 SC / UR / RRS / CA'],
  ['拆分与边界', '一个 TLP 跨越 4 KB 边界时要拆成多个 burst；同时受 tag 与缓冲的 outstanding 限制'],
  ['低功耗', 'AXI 的 CACTIVE / CSYSREQ 在本类桥接里通常不使用，时钟常开；省电交给 PCIe 侧的 L1 / L2'],
  ['一致性前提', 'NoSnoop 事务不触发 snoop；设备若有缓存，软件必须在前后做 flush / invalidate，否则会读到旧数据'],
];

const ACEL_FIELDS = [
  // 共享域：直接决定这次访问参与哪一级一致性
  ['AxDOMAIN[1:0]', '00 非共享（Non-shareable）', '不参与任何一致性域：其他 master 的 snoop 不会到达本设备，只适合设备私有数据；延迟最低，但与其他 master 共享的数据不能用它'],
  ['AxDOMAIN[1:0]', '01 Inner Shareable', '同一 inner 域内一致，通常是一个 cluster 或一级 cache 层级；域外的 snoop 不会进入'],
  ['AxDOMAIN[1:0]', '10 Outer Shareable', '跨 cluster / 跨 die 一致；多核 SoC 的 IO 一致性访问通常用这一级'],
  ['AxDOMAIN[1:0]', '11 System', '全系统可见，覆盖所有 outer 域；用于必须被全部 cache 观察到的访问'],
  // 读一致性类型
  ['ARSNOOP[3:0]', '0000 ReadNoSnoop', '非一致读：不查目录、不发 snoop，可能读到别的 cache 里的旧数据；延迟最低，正确性由软件维护'],
  ['ARSNOOP[3:0]', '0001 ReadOnce', '一致性读：查目录并 snoop 持有者，但读后本端不保留副本；ACE-Lite 的读一致性只到这一级'],
  // 写一致性类型
  ['AWSNOOP[2:0]', '000 WriteNoSnoop', '非一致写：不触发 snoop；设备若缓存该行，软件必须在其前后 flush / invalidate'],
  ['AWSNOOP[2:0]', '001 WriteUnique', '一致性写：写前确保其他副本失效，写完本端为唯一副本'],
  ['AWSNOOP[2:0]', '010 WriteLineUnique', '一致性整行独占写：适合整行覆盖，避免逐字节维护部分行状态'],
  // 屏障
  ['AxBAR[1:0]', '00 普通访问', '普通读写，不附带跨通道顺序约束；绝大多数事务都是这个值'],
  ['AxBAR[1:0]', '01 Barrier', '屏障事务：约束同一 master 的读写通道顺序，不携带数据，完成即表示屏障之前的访问已可见'],
  // 缓存属性
  ['AxCACHE[3:0]', 'bit1 Modifiable = 1', '允许缓存该行；一致性访问（ReadOnce / WriteUnique）必须置 1，否则互连可能拒绝或降级'],
  ['AxCACHE[3:0]', 'bit1 Modifiable = 0', '不缓存、直通内存；NoSnoop 访问通常这样配，避免设备侧留下须被 snoop 的副本'],
  ['AxCACHE[3:0]', 'bit0 Bufferable = 1', '允许写缓冲：写完成可以提前返回，降低写延迟，但要保证后续读不会绕过缓冲'],
  ['AxCACHE[3:0]', 'bit3:2 Read / Write-allocate', '分配提示：读 / 写未命中时是否分配 cache 行；仅影响性能，不改变一致性语义'],
  // snoop 类型（inbound 的 AC 通道）
  ['ACSNOOP[3:0]', 'SnpOnce', '读一次数据并返回，不要求持有者改变状态；适合只读共享，代价最小'],
  ['ACSNOOP[3:0]', 'SnpShared', '要求持有者降为 Shared，可带回数据；用于请求方只想共享读'],
  ['ACSNOOP[3:0]', 'SnpClean', '要求把脏数据写回并保留行（Clean）；后续仍可被其他 master 使用'],
  ['ACSNOOP[3:0]', 'SnpUnique', '要求其他副本全部失效，使请求方拿到独占；写之前常用'],
  ['ACSNOOP[3:0]', 'SnpCleanInvalid', '脏数据先写回再失效；被 snoop 的行之后不可再用'],
  ['ACSNOOP[3:0]', 'SnpMakeInvalid', '直接失效，不要求数据；最短的一条 snoop，用于确定不再需要该行的场景'],
  // snoop 响应
  ['CRRESP[4:0]', 'Data = 1', '本次 snoop 带数据：数据走 CD 通道返回，且 CD 必须先于 CR 完成'],
  ['CRRESP[4:0]', 'PassDirty = 1', '交出的数据是脏的：互连负责把它写回内存，设备侧不再保留修改'],
  ['CRRESP[4:0]', 'Shared = 1', 'snoop 后该行仍被多个 cache 共享，未被失效'],
  ['CRRESP[4:0]', 'WasUnique = 1', 'snoop 前该行是独占状态；互连据此更新目录，避免重复 snoop'],
];

/** 把同一字段的多行编码合并成一行：编码取值与含义都按行对齐，字段只出现一次。 */
function groupCodes(rows) {
  const out = [];
  for (const [field, code, mean] of rows) {
    const last = out[out.length - 1];
    if (last && last[0] === field) {
      last[1] += `\n${code}`;
      last[2] += `\n${mean}`;
    } else {
      out.push([field, code, mean]);
    }
  }
  return out;
}

const ACEL_MAP = [
  ['非一致 DMA 读（NoSnoop=1 的 TLP Read）', 'AR：ReadNoSnoop', 'AxDOMAIN = 非共享，AxCACHE 允许 Modifiable=0'],
  ['一致性读（CXL.cache / 一致性 DMA）', 'AR：ReadOnce', 'AxDOMAIN = Outer / System，AxCACHE 置 Modifiable'],
  ['非一致 DMA 写', 'AW：WriteNoSnoop', '无 AC 参与，一致性由软件 flush 维护'],
  ['一致性写（独占）', 'AW：WriteUnique', 'AxDOMAIN 共享，写前必须先拿到独占'],
  ['主机对设备 cache 行的失效', 'AC：SnpMakeInvalid / SnpCleanInvalid', '设备回 CR（必要时经 CD 回脏数据）'],
  ['inbound 原子 TLP', 'AW：WriteUnique + AWATOP', '带原子编码，设备侧执行后回 SC / CA'],
  ['设备脏数据被 snoop 取走', 'CD：数据 + CRRESP.PassDirty', '数据先回（CD），响应后回（CR），顺序不能反'],
];

const ACEL_STEPS = [
  ['1', 'AC 通道收到 snoop（ACADDR + ACSNOOP）', 'ACVALID / ACREADY 握手完成即进入设备'],
  ['2', '设备查 tag：命中则按 snoop 类型迁移行状态', '未命中直接回 CR（不带数据）'],
  ['3', '若行是 dirty：先在 CD 通道回数据', 'CD 必须先于 CR 完成'],
  ['4', 'CR 通道回 CRRESP（Data / PassDirty / Shared）', 'PassDirty 置位表示脏数据已交出'],
  ['5', '互连据此更新目录 / 行状态', '超时未回 CR → 互连侧报 snoop 超时'],
];

function acelSignalSvg() {
  const x1 = 150;
  const x2 = 540;
  const y0 = 60;
  const step = 28;
  const rows = ACEL_CH.map(([name, sigs, dir, color, key], i) => {
    const y = y0 + i * step;
    const arrow = dir === 1
      ? `<polygon points="${x2},${y} ${x2 - 8},${y - 4} ${x2 - 8},${y + 4}" fill="${color}"/>`
      : `<polygon points="${x1},${y} ${x1 + 8},${y - 4} ${x1 + 8},${y + 4}" fill="${color}"/>`;
    return `<g class="arch-link" data-arch="${key}" role="button" tabindex="0" aria-label="${name} 通道">
      <rect x="${x1}" y="${y - 10}" width="${x2 - x1}" height="20" fill="transparent"/>
      <line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${color}" stroke-width="1.3" ${dir === -1 ? 'stroke-dasharray="6 4"' : ''}/>
      ${arrow}
    </g>
    <rect x="20" y="${y - 9}" width="46" height="18" rx="4" fill="#0c1729" stroke="${color}"/>
    <text class="arch-label" x="43" y="${y + 4}" text-anchor="middle" style="fill:${color}">${name}</text>
    <text class="arch-label" x="${(x1 + x2) / 2}" y="${y - 5}" text-anchor="middle" style="font-size:8px">${sigs}</text>`;
  }).join('');
  return `<svg class="model-svg" viewBox="0 0 720 300" xmlns="http://www.w3.org/2000/svg">
    <rect x="${x1 - 26}" y="34" width="4" height="${y0 + step * (ACEL_CH.length - 1) - 40}" fill="#22314c"/>
    <text class="arch-note" x="${x1 - 26}" y="28">互连 · ACE-Lite 主端口</text>
    <text class="arch-note" x="${x2 + 8}" y="28">设备 · ACE-Lite 从端口（inbound）</text>
    ${rows}
    <text class="arch-note" x="10" y="270">实线 = inbound（进入设备）；虚线 = 设备回给互连的数据与应答。AC / CR / CD 三个通道只在一致性场景出现。</text>
    <text class="arch-note" x="10" y="288">AxSNOOP / AxDOMAIN / AxCACHE 决定这次访问是否参与一致性；ACSNOOP 决定设备要执行哪种失效或取数动作。</text>
  </svg>`;
}

function acelSeqSvg() {
  const lanes = [110, 330, 580];
  const labels = ['互连（主端口）', '设备 · ACE-Lite 从端口', '设备 cache / DDR'];
  const steps = [
    [62, 0, 1, '#fbbf24', '① AC：SnpUnique / SnpMakeInvalid'],
    [98, 1, 2, '#38bdf8', '② 查 tag，命中则迁移行状态'],
    [136, 2, 1, '#34d399', '③ CD：dirty 时先回数据'],
    [174, 1, 0, '#34d399', '④ CR：CRRESP（Data / PassDirty）'],
  ];
  const mk = ([y, from, to, color, label]) => {
    const dir = to > from ? 1 : -1;
    const a = lanes[from];
    const b = lanes[to];
    return `<line x1="${a}" y1="${y}" x2="${b}" y2="${y}" stroke="${color}" stroke-width="1.3"/>
      <polygon points="${b},${y} ${b - 7 * dir},${y - 3.5} ${b - 7 * dir},${y + 3.5}" fill="${color}"/>
      <text class="arch-label" x="${(a + b) / 2}" y="${y - 7}" text-anchor="middle" style="fill:${color}">${label}</text>`;
  };
  return `<svg class="model-svg" viewBox="0 0 720 220" xmlns="http://www.w3.org/2000/svg">
    ${lanes.map((x, i) => `<line x1="${x}" y1="34" x2="${x}" y2="200" stroke="#22314c" stroke-dasharray="4 4"/>
      <rect x="${x - 66}" y="14" width="132" height="20" rx="6" fill="#0c1729" stroke="#2b4162"/>
      <text class="blk-title" x="${x}" y="28" text-anchor="middle" style="font-size:10px">${labels[i]}</text>`).join('')}
    ${steps.map(mk).join('')}
    <text class="arch-note" x="10" y="214">顺序约束：数据必须先于响应（CD 先于 CR）；一次 snoop 的 CR 超时会让互连侧把该行标为不可用。</text>
  </svg>`;
}

/** ACE-Lite inbound 一致性信号模型：主机 / 互连进入设备的读写与 snoop。 */
export function acelModel(ctx = {}) {
  const link = ctx.link || {};
  const gen = link.gen ?? 5;
  const width = link.width ?? 16;
  return `<div class="model-head">
      <span class="model-badge">ACE-Lite · inbound 一致性信号</span>
      AR / AW / AC 进入设备 · CR / CD 回互连 · Snoop 子集由实现声明
    </div>

    ${sect('方向定义', 'inbound = 从 PCIe / CXL 侧进入设备 SoC 的读、写与 snoop；outbound = 设备主动发起的访问')}
    <p class="hint">在 PCIe / CXL 桥接或一致性 DMA 场景里，设备侧 SoC 通常把 PCIe 控制器挂成 ACE-Lite 的 master：
      主机侧的 TLP 被翻译成 AR / AW 事务进入设备，主机对设备缓存行的失效则翻译成 AC 通道的 snoop。
      本模型只描述 inbound 这一侧；outbound（设备读主机内存）使用同一套通道，方向相反。</p>

    ${sect('通道与信号', '七个通道：AR / R、AW / W、B、AC、CR、CD；inbound 只看 AR、AW、AC 进入，R / B / CR / CD 返回')}
    ${acelSignalSvg()}

    ${sect('关键字段与编码', '字段只出现一次，编码取值与含义逐行对齐：AxDOMAIN / ARSNOOP / AWSNOOP / AxBAR / AxCACHE / ACSNOOP / CRRESP')}
    <div class="table-full">${stateTable(['字段', '编码取值', '含义与作用'], groupCodes(ACEL_FIELDS))}</div>

    ${sect('逐条信号的物理含义', 'inbound 事务在 ACE-Lite 端口上落到这些信号：宽度、方向与它到底约束什么')}
    ${stateTable(['信号', '位宽 / 方向', '物理含义'], ACEL_SIGNALS)}

    ${sect('控制、拆分与错误映射', '同一个 TLP 在 AXI 侧怎么被拆、怎么被拒绝，决定了设备看到的“物理行为”')}
    ${stateTable(['主题', '说明'], ACEL_CTRL)}

    ${sect('PCIe / 主机侧事务到 ACE-Lite 的映射', '一致性访问与 NoSnoop 访问走不同的 AxSNOOP，行为差别很大')}
    ${stateTable(['PCIe / 主机侧事务', 'ACE-Lite 事务', '关键字段'], ACEL_MAP)}

    ${sect('一次 inbound snoop', '互连要失效设备里的一行：AC 进入设备，dirty 时先用 CD 回数据，再用 CR 回响应')}
    ${demo(acelSeqSvg(), 'inbound snoop 四步：AC 送达 snoop → 设备查 tag 并迁移行状态 → dirty 时 CD 回数据 → CR 回 CRRESP。', [
    '<i class="sw amber"></i>① AC 通道：ACADDR 指出行地址，ACSNOOP 说明要做 SnpUnique 还是 SnpMakeInvalid。',
    '<i class="sw blue"></i>② 设备侧：查 tag；命中则按 snoop 类型迁移（Shared → Invalid，Unique → Invalid），未命中直接回 CR。',
    '<i class="sw green"></i>③–④ 回数据与响应：CD 先回脏数据，CR 再回 CRRESP（Data / PassDirty）；顺序不能反。',
    '边界：设备若根本不缓存，就只回 CR（Data=0），这类“纯 IO 设备”的一致性开销最小。',
  ])}
    ${stateTable(['步骤', '动作', '约束 / 超时'], ACEL_STEPS)}

    ${sect('时序与边界', 'ACE-Lite 只提供“可被 snoop / 可发起一致性访问”的能力，不负责完整的 cache 状态机')}
    ${formula([
      'snoop 延迟 = AC 握手 + tag 查询 +（dirty 时 CD 传输）+ CR 响应',
      '未完成 snoop 数 ≤ AC / CR 通道的 outstanding 能力',
      'NoSnoop 事务不产生 AC：一致性由软件 flush / barrier 维护',
      'ACE-Lite 是 ACE 子集：不支持 DVM，也不支持完整的 cache 维护事务',
    ], '因此设备侧要么不缓存（只回 CR，最省），要么自建 tag 与行状态机来响应 snoop；一旦实现缓存却不响应 AC，就会出现“主机改了内存、设备仍用旧数据”的隐蔽错误。')}

    ${sect('与场景的对应')}
    <p class="model-assume">本模拟器没有实现 ACE-Lite 通道或设备侧 cache 状态机，也不重放 inbound 事务；模型只解释信号、编码与 snoop 流程。
      当前链路配置为 Gen${gen} ×${width}，与 ACE-Lite 的字段宽度无关：ACE-Lite 是设备内部互连协议，
      PCIe / CXL 侧的事务需要经过桥接或一致性网关翻译，具体映射由 SoC 设计决定。</p>`;
}

/* ---------- CXS.B：AMBA CXS Issue B 接口 ---------- */

const CXSB_BG = [
  ['定位', 'CXS 是 AMBA 定义的点对点流式接口，把 CHI 的包从 mesh 搬到 IO 控制器（PCIe / CXL / CCIX）'],
  ['四个数据通道', 'REQ / SNP / RSP / DAT，与 CHI 的四类通道一一对应，方向可按集成方式配置'],
  ['流控', 'credit-based：发送前消耗 credit，接收方处理完再归还；credit 用尽即反压'],
  ['多协议流', '同一接口可承载 CXL.io / CXL.cache / CXL.mem（以及 CCIX），用 protocol ID 区分'],
  ['包合并', '多个小包可以合并到一次宽传输里，减少握手次数、提高有效带宽'],
  ['不做事', '不路由、不产生 snoop、不定义 cache 状态；这些仍由 CHI 与 mesh 决定'],
];

const CXSB_CHANNELS = [
  ['REQ', '请求：内存读 / 写、配置、消息', 'valid / ready / data、protocol ID、源 NodeID', 'mesh → 控制器（或按配置反向）'],
  ['SNP', '一致性 snoop', '地址、snoop 类型、目标 NodeID', '控制器 → mesh（设备缓存主机内存时）'],
  ['RSP', '完成与响应', '响应码、状态', '与 REQ 配对返回'],
  ['DAT', '数据与字节使能', 'data、byte enable、last', '读数据 / 写数据，可多 beat'],
  ['CREDIT', '信用归还', '每通道独立计数', '发送方有 credit 才能发包，收到归还后才能继续'],
];

const CXSB_LIMITS = [
  ['只承载包、不做路由', '目标由 CHI 的 NodeID 决定，CXS 只是“管道”；路由与一致性点在 mesh 里'],
  ['credit 是硬约束', 'credit 用尽时该通道停流；是否按流独立划分由配置决定，划分不当会出现流之间互相饿死'],
  ['不替代 PCIe / CXL 链路层', 'PCS / PMA、flit、LTSSM、重传都在控制器与 PHY 侧，CXS 不参与'],
  ['保持 CHI 语义', '排序、PoC / PoS、snoop 语义在 CXS 上不变，只是传输形态从并行 CHI 变成流式包'],
  ['协议 ID 与流配置', '由固件 / 驱动初始化时配置；配错 protocol ID 会让 CXL.io 与 cache / mem 走错通道'],
];

function cxsbArchSvg() {
  const rows = [
    ['REQ', 'valid / ready / data · protocol ID · 源 NodeID', '#38bdf8'],
    ['SNP', '地址 · snoop 类型 · 目标 NodeID', '#fbbf24'],
    ['RSP', '响应码 · 状态', '#a78bfa'],
    ['DAT', 'data · byte enable · last', '#34d399'],
    ['CREDIT', '每通道独立计数，接收方归还', '#94a3b8'],
  ];
  const y0 = 68;
  const step = 38;
  const x1 = 168;
  const x2 = 552;
  const parts = rows.map(([name, desc, color], i) => {
    const y = y0 + i * step;
    const dash = name === 'CREDIT' ? 'stroke-dasharray="6 4"' : '';
    return `<g class="arch-link" data-arch="cxsb-${name.toLowerCase()}" role="button" tabindex="0" aria-label="${name} 通道">
      <rect x="${x1}" y="${y - 12}" width="${x2 - x1}" height="24" fill="transparent"/>
      <line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${color}" stroke-width="1.3" ${dash}/>
      <polygon points="${x2},${y} ${x2 - 8},${y - 4} ${x2 - 8},${y + 4}" fill="${color}"/>
      <polygon points="${x1},${y} ${x1 + 8},${y - 4} ${x1 + 8},${y + 4}" fill="${color}"/>
    </g>
    <text class="arch-label" x="${(x1 + x2) / 2}" y="${y - 7}" text-anchor="middle" style="fill:${color}">${name} · ${desc}</text>`;
  }).join('');
  return `<svg class="model-svg" viewBox="0 0 720 330" xmlns="http://www.w3.org/2000/svg">
    ${modelBox(20, 54, 128, 192, 'CMN / CHI Mesh', 'RN-F · HN-F · SN-F', '#38bdf8', 'cxsb-mesh')}
    ${modelBox(572, 54, 128, 192, 'CXL / CCIX 控制器', 'io / cache / mem', '#a78bfa', 'cxsb-ctrl')}
    ${parts}
    <text class="arch-note" x="10" y="280">CXS.B 是点对点流式接口：每条通道都是 valid / ready 握手 + 数据，credit 控制发送节奏，协议 ID 区分 CXL.io / cache / mem。</text>
    <text class="arch-note" x="10" y="298">四个数据通道与 CHI 的四类通道一一对应；CXS 只改变传输形态，不改变 CHI 的排序与一致性语义。</text>
    <text class="arch-note" x="10" y="316">真实信号命名与数据宽度随集成形态配置；图中给出的是通道与字段的作用模型。</text>
  </svg>`;
}

function cxsbFlowSvg() {
  const lanes = [96, 264, 436, 620];
  const labels = ['CHI Mesh', 'CXS.B 端口', 'CXL 控制器', 'CXL 设备 / 链路'];
  const steps = [
    [60, 0, 1, '#38bdf8', '① REQ 包（protocol ID = CXL.mem）'],
    [100, 1, 2, '#38bdf8', '② 合并 / 排队后交给控制器'],
    [140, 2, 3, '#22d3ee', '③ 翻译成 CXL.mem 包经链路发出'],
    [180, 3, 2, '#34d399', '④ 完成数据返回控制器'],
    [220, 2, 1, '#34d399', '⑤ 数据沿 DAT 通道回 CXS'],
    [260, 1, 0, '#34d399', '⑥ 回给 mesh，归还 credit'],
  ];
  const mk = ([y, from, to, color, label]) => {
    const dir = to > from ? 1 : -1;
    const a = lanes[from];
    const b = lanes[to];
    return `<line x1="${a}" y1="${y}" x2="${b}" y2="${y}" stroke="${color}" stroke-width="1.3"/>
      <polygon points="${b},${y} ${b - 7 * dir},${y - 3.5} ${b - 7 * dir},${y + 3.5}" fill="${color}"/>
      <text class="arch-label" x="${(a + b) / 2}" y="${y - 7}" text-anchor="middle" style="fill:${color}">${label}</text>`;
  };
  return `<svg class="model-svg" viewBox="0 0 720 300" xmlns="http://www.w3.org/2000/svg">
    ${lanes.map((x, i) => `<line x1="${x}" y1="34" x2="${x}" y2="282" stroke="#22314c" stroke-dasharray="4 4"/>
      <rect x="${x - 62}" y="14" width="124" height="20" rx="6" fill="#0c1729" stroke="#2b4162"/>
      <text class="blk-title" x="${x}" y="28" text-anchor="middle" style="font-size:10px">${labels[i]}</text>`).join('')}
    ${steps.map(mk).join('')}
    <text class="arch-note" x="10" y="296">每一步发送都要先有 credit；返回数据到达后 credit 才归还，因此 credit 决定了能同时在途多少事务。</text>
  </svg>`;
}

/** CXS.B 接口模型：CHI mesh 到 CXL / CCIX 控制器的流式接口。 */
export function cxsbModel() {
  return `<div class="model-head">
      <span class="model-badge">CXS.B · AMBA CXS Issue B 接口</span>
      REQ / SNP / RSP / DAT 四通道 + credit · 多协议流 · 点对点流式接口
    </div>

    ${sect('通道与信号', '五个通道：REQ / SNP / RSP / DAT 承载 CHI 包，CREDIT 通道归还信用；每条通道都是 valid / ready 握手')}
    ${cxsbArchSvg()}

    ${sect('技术背景', 'CXS 是 CHI 到 IO 控制器的“换算器 + 管道”：把并行 CHI 变成可配置宽度的流式包')}
    ${stateTable(['主题', '说明'], CXSB_BG)}
    <p class="hint">与直接用并行 CHI 相比，CXS 的价值在于：引脚数可控（可配数据宽度）、多个包合并到一次传输、
      以及用 protocol ID 在同一接口上复用 CXL.io / cache / mem 三种流；代价是多一层包格式与 credit 流控。</p>

    ${sect('通道承载与字段', '每个通道承载哪类包、关键字段是什么、方向如何')}
    ${stateTable(['通道', '承载内容', '关键字段', '方向'], CXSB_CHANNELS)}

    ${sect('一次 CXL.mem 读经过 CXS.B', 'mesh 侧请求 → REQ 通道 → 控制器 → 链路；数据沿 DAT 通道回来并归还 credit')}
    ${demo(cxsbFlowSvg(), '六步：REQ 包带 protocol ID 进 CXS.B → 合并 / 排队 → 控制器翻译成 CXL.mem 包 → 数据返回 → DAT 通道回 mesh → 归还 credit。', [
    '<i class="sw blue"></i>①–② 发送端：先确认 REQ 通道有 credit，再发带 protocol ID 的包；多个小包可合并到一次传输。',
    '<i class="sw amber"></i>③ 控制器：把 CXS 包翻译成 CXL.mem 包，经链路层与 PHY 发出，这一步与 CXS 无关。',
    '<i class="sw green"></i>④–⑥ 接收端：数据沿 DAT 通道回 mesh，接收方归还 credit，发送方才恢复发送。',
    '反压：credit 用尽时该通道停流，不会丢包；其它通道是否继续走取决于 credit 与缓冲是否按流划分。',
  ])}

    ${sect('边界与约束', 'CXS 只负责搬包与流控，不参与路由、一致性决策与链路训练')}
    ${stateTable(['约束', '说明'], CXSB_LIMITS)}

    ${sect('与场景的对应')}
    <p class="model-assume">本模拟器没有实现 CXS 通道、credit 流控或包合并，也不重放 CXS 事务；模型只解释通道、字段与流控的作用。
      CXS 的具体数据宽度、包合并规则、协议 ID 编码与 credit 划分属于 SoC 集成配置，不同 issue / 实现存在差异；
      与 CXS over CXL、CCG 网关两个模型对照看，可以分清“接口”（CXS.B）、“协议映射”（CXS over CXL）与“网关内部实现”（CCG）。</p>`;
}

/* ---------- CCG：CXL / CCIX 网关 ---------- */

const CCG_LAYERS = [
  ['CHI Protocol Bridge', 'CCG 顶层', '在 CHI REQ / SNP / RSP / DAT 与事务层之间做解码 / 编码，把 CHI 包映射为 CXL / CCIX 事务', '多协议流的 protocol ID 在这里对齐'],
  ['Transaction Layer', 'CCG 中层', '地址翻译、HDM 窗口判定、DCOH 一致性代理、CXL.io / cache / mem 分类与排序', 'CXL.cache / mem 的“翻译与代理”都发生在这一层'],
  ['Upper Data Link Layer（ULL）', 'CCG 底层', 'Flit 封装 / 解封装、CRC、重传缓冲、credit 管理（CCG 一侧）', '与控制器侧的 LLL 对接，中间就是 CXS.B'],
  ['AMBA CXS.B Interface', 'CCG ↔ CXL Controller', 'REQ / SNP / RSP / DAT 通道 + credit 的点对点流式传输', '接口本身不做路由，也不改变一致性语义'],
  ['Lower Data Link Layer（LLL）', 'CXL Controller 顶层', '链路 flit 的校验、重传、信用与 PHY 握手', '分工：ULL 面向 CCG 事务，LLL 面向物理链路'],
  ['ARB / MUX', 'CXL Controller 中层', '多协议复用与仲裁：CXL.io / cache / mem（或 CCIX）共享同一个 PHY', '不同协议共享带宽，需要仲裁策略避免互相饿死'],
  ['Logical PHY', 'CXL Controller 底层', 'LTSSM、PIPE 接口、均衡控制、低功耗状态切换', '把链路状态翻译成 PIPE 信号驱动 SerDes'],
  ['SerDes', '模拟前端', '串行化 / 解串、CDR、PLL、均衡执行', 'Gen5 32 GT/s、Gen6 64 GT/s（PAM4），宽度可配（x16 等）'],
];

const CCG_FUNCS = [
  ['DCOH', '设备一致性代理：记录设备缓存了哪些主机行；设备 Req → CHI 请求，主机 snoop → CXL snoop', '挂在 Transaction Layer，CXL.cache 场景的核心'],
  ['HDM Decoder', '把设备内存按窗口映射进主机物理地址空间，支持 interleave', '挂在 Transaction Layer，CXL.mem 场景的地址边界'],
  ['信用 / 缓冲', '按协议流独立的 credit、缓冲与反压', '某条流拥塞不会阻塞其它流（隔离队头阻塞）'],
  ['Sideband / DVSEC', 'CXL Link Cap / Control、AER / DPC、管理', '枚举与使能 CXL.cache / mem 的入口'],
];

const CCG_PATHS = [
  ['CXL.io', 'PCIe TLP：配置、MMIO、DMA', '经 ULL / LLL 以 flit 承载，协议层按 PCIe TLP 规则处理（枚举 DVSEC、分配 BAR、转发）', '主机与设备的发现、配置、寄存器访问'],
  ['CXL.cache', '设备侧 Req / 主机侧 snoop', 'Transaction Layer 的 DCOH 代理一致性，向 HN-F 取数 / 发 snoop', '设备缓存主机内存（加速器直取）'],
  ['CXL.mem', '主机访问设备内存', 'Transaction Layer 的 HDM Decoder 判定窗口，转成设备侧读写', '主机把设备内存当本地 NUMA 节点'],
  ['CCIX', '与 CXL.cache / mem 同类的事务', 'CHI Protocol Bridge 按 CCIX 编码翻译，ARB / MUX 里与 CXL 流复用', '早期加速器 / 芯片到芯片方案'],
];

const CCG_TOPOS = [
  ['Host RC + CCG ↔ 端点', '直连一颗 CXL 设备（Type 1 / 2 / 3）', '无 Switch，延迟最低；两侧都要支持 CXL'],
  ['Host RC + CCG ↔ Switch ↔ 多设备', 'CXL 2.0 Switch 扇出，支持多设备与池化', 'Switch 不终结一致性：snoop 仍由 Home 决定'],
  ['Type 2 设备侧 CCG', '设备把 CXL.cache 请求接到本地 mesh', '与 N2 multi-chip 的 CML 不同：这里是 IO 级一致性'],
  ['一颗 CCG 同时服务 cache 与 mem', '同一网关处理两个方向的一致性', '两个方向最终都经过 Home（HN-F）'],
];

const CCG_LIMITS = [
  ['分层边界', 'CCG 到 ULL 为止，CXS.B 在 CCG 与 CXL Controller 之间，控制器再从 LLL 到 SerDes', '把 CXS.B 当成 CCG 内部接口或放到 mesh 侧都会看错边界'],
  ['一致性点不变', 'CCG 只把 IO 级一致性问题翻译成 CHI；Home 仍是 HN-F，CCG 不新增一致性点'],
  ['排序规则', 'CXL.io 与 cache / mem 的排序按 CXL 规则，与纯 PCIe 的 ordering 并不完全相同'],
  ['DCOH 状态', '设备缓存行的跟踪在 Transaction Layer 的 DCOH；设备 FLR / 掉线时要清空，否则会残留脏副本'],
  ['HDM 窗口', 'HDM Decoder 窗口在枚举阶段配置；改窗口要先停 cache / mem，再重新映射'],
  ['链路前提', 'CXL 模式建立在 LTSSM 进入 L0 之上；训练失败只能退回 PCIe 功能'],
  ['性能', '跨 CXL 的一致性延迟 = CXS.B + CCG 三层 + 控制器三层 + SerDes + 设备 mesh，比本地 DDR 高一个量级'],
];

function ccgDualArrow(y1, y2, x = 190) {
  return `<line x1="${x}" y1="${y1}" x2="${x}" y2="${y2}" stroke="#7dd3fc" stroke-width="1.3"/>
    <polygon points="${x},${y1} ${x - 3.5},${y1 + 5} ${x + 3.5},${y1 + 5}" fill="#7dd3fc"/>
    <polygon points="${x},${y2} ${x - 3.5},${y2 - 5} ${x + 3.5},${y2 - 5}" fill="#7dd3fc"/>`;
}

function ccgArchSvg() {
  const bx = 34;
  const bw = 312;
  return `<svg class="model-svg" viewBox="0 0 720 614" xmlns="http://www.w3.org/2000/svg">
    <rect x="20" y="8" width="340" height="70" rx="10" fill="rgba(56,189,248,0.04)" stroke="#2b4162" stroke-dasharray="7 5"/>
    <text class="arch-note" x="30" y="22">Arm CMN</text>
    ${modelBox(bx, 26, bw, 40, 'CHI Mesh', 'RN-F · HN-F · SN-F · SLC', '#38bdf8', 'ccg-mesh')}
    ${ccgDualArrow(78, 94)}

    <rect x="20" y="94" width="340" height="160" rx="10" fill="rgba(167,139,250,0.05)" stroke="#2b4162" stroke-dasharray="7 5"/>
    <text class="arch-note" x="30" y="108">CCG · Coherent Gateway</text>
    ${modelBox(bx, 118, bw, 40, 'CHI Protocol Bridge', 'CHI 四通道 ↔ 事务', '#a78bfa', 'ccg-chi')}
    ${modelBox(bx, 162, bw, 40, 'Transaction Layer', '地址 / DCOH / HDM / 排序', '#a78bfa', 'ccg-tl')}
    ${modelBox(bx, 206, bw, 40, 'Upper Data Link Layer（ULL）', 'Flit · CRC · 重传 · credit', '#a78bfa', 'ccg-ull')}
    ${ccgDualArrow(254, 270)}

    ${modelBox(24, 270, 332, 40, 'AMBA CXS.B Interface', 'REQ / SNP / RSP / DAT + credit', '#fbbf24', 'ccg-cxsb')}
    ${ccgDualArrow(310, 326)}

    <rect x="20" y="326" width="340" height="160" rx="10" fill="rgba(56,189,248,0.04)" stroke="#2b4162" stroke-dasharray="7 5"/>
    <text class="arch-note" x="30" y="340">CXL Controller</text>
    ${modelBox(bx, 350, bw, 40, 'Lower Data Link Layer（LLL）', '链路 flit · CRC · 重传', '#22d3ee', 'ccg-lll')}
    ${modelBox(bx, 394, bw, 40, 'ARB / MUX', 'io / cache / mem 复用与仲裁', '#22d3ee', 'ccg-arb')}
    ${modelBox(bx, 438, bw, 40, 'Logical PHY', 'LTSSM · PIPE · 均衡控制', '#22d3ee', 'ccg-lphy')}
    ${ccgDualArrow(486, 502)}

    ${modelBox(104, 502, 180, 40, 'SerDes', '串行化 · CDR · PLL', '#34d399', 'ccg-serdes')}

    <text class="arch-label" x="390" y="42" style="fill:#a78bfa">① CCG · Coherent Gateway</text>
    <text class="arch-note" x="390" y="62">CHI Protocol Bridge：CHI 四通道 ↔ 事务</text>
    <text class="arch-note" x="390" y="80">Transaction Layer：地址翻译 / DCOH / HDM / 协议分类</text>
    <text class="arch-note" x="390" y="98">ULL：Flit 封装、CRC、重传、credit（CCG 侧）</text>

    <text class="arch-label" x="390" y="142" style="fill:#fbbf24">② CXS.B Interface（CCG ↔ CXL Controller）</text>
    <text class="arch-note" x="390" y="162">REQ / SNP / RSP / DAT + credit，protocol ID 区分流</text>
    <text class="arch-note" x="390" y="180">只搬包，不做路由、不改变一致性语义</text>

    <text class="arch-label" x="390" y="224" style="fill:#22d3ee">③ CXL Controller 与 SerDes</text>
    <text class="arch-note" x="390" y="244">LLL：链路 flit 校验、重传、PHY 握手</text>
    <text class="arch-note" x="390" y="262">ARB / MUX：CXL.io / cache / mem 共享同一 PHY</text>
    <text class="arch-note" x="390" y="280">Logical PHY：LTSSM、PIPE、均衡控制</text>
    <text class="arch-note" x="390" y="298">SerDes：串行化 / CDR / PLL（Gen5 32 / Gen6 64 GT/s）</text>

    <text class="arch-note" x="10" y="566">分层顺序：CHI Mesh → CCG（Bridge → Transaction → ULL）→ CXS.B → CXL Controller（LLL → ARB/MUX → Logical PHY）→ SerDes。</text>
    <text class="arch-note" x="10" y="584">CCG 负责“事务层”的事情（翻译、DCOH、HDM、排序）；链路层以下的 flit 校验、复用与 PHY 由右侧控制器负责。</text>
    <text class="arch-note" x="10" y="602">CXS.B 是 CCG 与 CXL Controller 之间的接口，不是 CCG 内部模块：改控制器或改 PHY 都不影响 CCG 的一致性逻辑。</text>
  </svg>`;
}

/** CCG 网关模型：CXL / CCIX Coherent Gateway 的分层架构与一致性分工。 */
export function ccgModel(ctx = {}) {
  const link = ctx.link || {};
  const gen = link.gen ?? 5;
  const width = link.width ?? 16;
  return `<div class="model-head">
      <span class="model-badge">CCG · CXL / CCIX Coherent Gateway</span>
      CMN → CCG（Bridge / Transaction / ULL）→ CXS.B → CXL Controller（LLL / ARB-MUX / Logical PHY）→ SerDes
    </div>

    ${sect('参考架构', 'CCG 是 Arm CMN 内部的 Coherent Gateway：自下而上为 ULL、Transaction Layer、CHI Protocol Bridge；再经 AMBA CXS.B 接 CXL Controller 的 LLL、ARB / MUX、Logical PHY 与 SerDes')}
    ${ccgArchSvg()}

    ${sect('分层职责', '从 CHI Mesh 到 SerDes 共八层，每层只做一件事；ULL 与 LLL 以 CXS.B 为界')}
    ${stateTable(['层', '位置', '职责', '关键点'], CCG_LAYERS)}

    ${sect('CCG 内部功能模块', 'DCOH、HDM Decoder、信用缓冲与 DVSEC 挂在 Transaction Layer 附近，决定 CXL.cache / mem 的行为')}
    ${stateTable(['模块', '职责', '关键点'], CCG_FUNCS)}

    ${sect('三条协议路径', 'CXL.io / CXL.cache / CXL.mem 走同一个 CCG，但翻译层与一致性分工完全不同')}
    ${stateTable(['协议', '入口事务', 'CCG 做什么', '典型用途'], CCG_PATHS)}

    ${sect('常见拓扑', 'CCG 可以在主机侧，也可以在设备侧；拓扑决定一致性路径的长度')}
    ${stateTable(['拓扑', '形态', '要点'], CCG_TOPOS)}

    ${sect('约束与性能', 'CCG 不改变一致性点，但分层边界、DCOH 状态与链路前提都会影响可配置范围')}
    ${stateTable(['约束', '说明'], CCG_LIMITS)}
    ${formula([
      'T_CXL = T_CXS + T_CCG + T_link + T_dev_mesh',
      'T_CCG = CHI Protocol Bridge + Transaction Layer + ULL',
      'T_link = CXS.B + LLL + ARB / MUX + Logical PHY + SerDes',
      'CXL.cache 收益 = 设备命中主机内存时省掉一次主机侧内存访问',
      'CXL.mem 收益 = 主机获得额外内存容量与带宽，代价是跨链路延迟',
    ], '当前链路配置 Gen' + gen + ' ×' + width + '：SerDes 速率、flit 模式与 ARB / MUX 复用决定 T_link；DCOH / HDM 命中率与 Transaction Layer 的处理决定 T_CCG。两者叠加才是应用看到的跨 CXL 延迟。')}

    ${sect('与场景的对应')}
    <p class="model-assume">本模拟器没有实现 CCG 各层、DCOH、HDM Decoder 或 CXL.cache / mem 通道，也不重放 CXL 事务；模型只解释分层结构、协议分工与约束。
      各层缓冲深度、Flit 尺寸选择、DCOH 目录容量、HDM 窗口粒度与 Switch 支持程度都属于具体实现；拿它和 CXS.B 接口、CXS over CXL 模型一起看，
      可以分清接口（怎么搬包）、协议映射（包怎么翻译）与网关实现（谁来代理一致性）。</p>`;
}

/* ---------- 4 KB 边界约束（4K Boundary） ---------- */

const K4K_WHY = [
  ['规则本身', '单个 Memory Request TLP 的起始地址与最后一个字节必须落在同一个 4 KB 对齐区间内，PCIe 称为 4 KB Boundary 规则'],
  ['本质', '不是「长度 ≤ 4 KB」，而是「起始地址[11:0] + 长度 ≤ 4096」；起点落在页内偏移后，剩余可用长度被压缩'],
  ['为什么是 4 KB', '4 KB 是多数架构的最小页；TLP 不跨页 → 一个 TLP 只对应一个翻译结果，不会出现一页有效、一页无效'],
  ['谁负责拆', '请求方（驱动 / DMA 引擎 / RC）负责拆分；Switch、桥、Completer 不拆 TLP，也不修正'],
  ['第二重上限', '单 TLP 长度还受 Max_Payload_Size（128 B–4 KB）限制，4 KB 边界与 MPS 两个上限同时生效'],
];

const K4K_RULES = [
  ['PCIe TLP', 'Memory Read / Write、AtomicOp 均不得跨 4 KB；跨界即 Malformed TLP', 'Completer 可回 CA / UR；数据错乱或请求失败'],
  ['PCIe MPS', 'Length 同时受 MPS 限制（128 B–4 KB）', 'MPS = 4 KB 时仍要求起始 4 KB 对齐'],
  ['AXI4 / ACE-Lite', 'AXI 规定 burst 不得跨 4 KB', 'inbound 桥遇到跨界请求只能拆多个 burst；ARLEN / AWLEN 在边界处截断'],
  ['IOMMU / ATS', '翻译粒度是页（最小 4 KB）', '跨界 TLP 需要两个翻译条目：一页无效时整笔请求失败，而不是部分成功'],
  ['CXL.io', '沿用 PCIe TLP 规则（同为 TLP 语义）', '跨界同样非法；枚举与配置阶段的寄存器访问常按 4 B / 8 B，不受影响'],
  ['CXL.mem', '无 TLP 长度字段，按 64 B 块访问，但设备内存仍按 4 KB 页组织', 'HDM 窗口边界按页对齐；跨页的访问由对端按页分别处理'],
  ['NVMe PRP', 'PRP 项按 4 KB 页组织：PRP1 / PRP2 / PRP List', '缓冲区跨页时驱动提前拆 PRP 链，与 4 KB 边界天然配合'],
  ['驱动 / DMA', '缓冲按 4 KB 对齐可减少拆分个数', '未对齐时一次大传输被切碎，TLP 数与完成开销都增加'],
];

const K4K_EXAMPLES = [
  ['0x1F80, 256 B', '0x1F80 + 0x100 = 0x2080 > 0x2000', '拆 2 个：0x1F80 / 128 B + 0x2000 / 128 B'],
  ['0x0FFC, 8 B', '0x0FFC + 0x8 = 0x1004 > 0x1000', '拆 2 个：0x0FFC / 4 B + 0x1000 / 4 B'],
  ['0x1000, 4096 B', '0x1000 + 0x1000 = 0x2000，恰好到边界', '合法：1 个 TLP（且 MPS ≥ 4 KB）'],
  ['0x0F00, 4096 B', '长度合法但起点未对齐，结束落到下一页', '非法：拆 2 个 → 0x0F00 / 256 B + 0x1000 / 3840 B'],
  ['0x1000, 8192 B', '超过单 TLP 最大长度（1024 DW = 4 KB）', '拆 2 个满页 TLP（各 1024 DW）'],
];

const K4K_PITFALLS = [
  ['「4 KB 边界」≠「长度不能超过 4 KB」', '长度可以等于 4 KB，但必须 4 KB 对齐；长度 4 KB 而起点 0x0F00 依然非法'],
  ['不是 PCIe 独有', 'AXI / ACE-Lite 的 burst 同样不得跨 4 KB；CXL.io 继承 PCIe 规则；NVMe PRP 也按 4 KB 页组织'],
  ['桥不会帮你拆', 'PCIe 桥按地址转发、不拆 TLP；请求方拆错就是 Malformed TLP，不能指望中间设备兜底'],
  ['ATS 放大后果', '跨界 TLP 需要两次地址翻译，一页无效时整笔请求失败，重传也无法绕过'],
  ['原子操作也要守', 'AtomicOp 虽然长度小，但与普通读写遵循同一条 4 KB 规则，地址还需按操作数对齐'],
  ['对齐收益可量化', '缓冲 4 KB 对齐后，拆分次数从 ceil((offset + len) / 4K) 降为 ceil(len / 4K)'],
];

function k4kAxisSvg() {
  const bx = 360;
  return `<svg class="model-svg" viewBox="0 0 720 366" xmlns="http://www.w3.org/2000/svg">
    <text class="arch-label" x="210" y="28" text-anchor="middle" style="fill:#94a3b8">Page 1 · 0x1000–0x1FFF</text>
    <text class="arch-label" x="510" y="28" text-anchor="middle" style="fill:#94a3b8">Page 2 · 0x2000–0x2FFF</text>

    <g class="arch-link" data-arch="k4k-iommu" role="button" tabindex="0" aria-label="4 KB 页与翻译粒度">
      <rect x="60" y="44" width="300" height="250" rx="10" fill="rgba(56,189,248,0.05)" stroke="#2b4162" stroke-dasharray="7 5"/>
      <rect x="360" y="44" width="300" height="250" rx="10" fill="rgba(56,189,248,0.05)" stroke="#2b4162" stroke-dasharray="7 5"/>
    </g>
    <line x1="${bx}" y1="38" x2="${bx}" y2="302" stroke="#fbbf24" stroke-width="1.6" stroke-dasharray="6 4"/>
    <text class="arch-label" x="${bx}" y="322" text-anchor="middle" style="fill:#fbbf24">4 KB 边界 · 0x2000</text>

    <text class="arch-note" x="60" y="88">① 原始请求：起始 0x1F80、长度 256 B —— 跨过 0x2000，非法</text>
    <g class="arch-link" data-arch="k4k-req" role="button" tabindex="0" aria-label="请求方拆分">
      <rect x="250" y="98" width="220" height="34" rx="8" fill="rgba(248,113,113,0.16)" stroke="#f87171" stroke-width="1.4"/>
    </g>
    <text class="blk-title" x="360" y="119" text-anchor="middle" style="fill:#fecaca">原始请求 256 B</text>
    <text class="arch-label" x="372" y="146" style="fill:#f87171">✗ 跨界</text>

    <text class="arch-note" x="60" y="186">② 拆分后：两个 TLP 的起止都在同一页内（各 128 B）</text>
    <g class="arch-link" data-arch="k4k-tlp" role="button" tabindex="0" aria-label="拆分为两个 TLP">
      <rect x="250" y="196" width="110" height="34" rx="8" fill="rgba(52,211,153,0.16)" stroke="#34d399" stroke-width="1.4"/>
      <rect x="360" y="196" width="110" height="34" rx="8" fill="rgba(52,211,153,0.16)" stroke="#34d399" stroke-width="1.4"/>
    </g>
    <text class="blk-title" x="305" y="217" text-anchor="middle" style="fill:#bbf7d0">TLP1 · 128 B</text>
    <text class="blk-title" x="415" y="217" text-anchor="middle" style="fill:#bbf7d0">TLP2 · 128 B</text>
    <text class="arch-label" x="305" y="250" text-anchor="middle" style="fill:#94a3b8">0x1F80</text>
    <text class="arch-label" x="415" y="250" text-anchor="middle" style="fill:#94a3b8">0x2000</text>

    <text class="arch-note" x="10" y="340">规则：起始地址[11:0] + 长度 ≤ 4096；拆分数 = ceil((起始地址 mod 4096 + 长度) / 4096)。</text>
    <text class="arch-note" x="10" y="358">合法上界：0x1000 起、4096 B 的单个 TLP 正好用满一页（仍需 MPS ≥ 4 KB）；起点不对齐则剩余可用长度被压缩。</text>
  </svg>`;
}

/** 4 KB 边界约束模型：协议规则、跨环节应用与拆分算法。 */
export function k4kModel(ctx = {}) {
  const link = ctx.link || {};
  const gen = link.gen ?? 5;
  const width = link.width ?? 16;
  return `<div class="model-head">
      <span class="model-badge">4 KB 边界约束 · 4K Boundary</span>
      单 TLP 不得跨 4 KB · 起始[11:0] + 长度 ≤ 4096 · 拆分数与跨协议对照
    </div>

    ${sect('规则与本质', '一个 Memory Request TLP 的起止必须落在同一 4 KB 页内；它约束的是「偏移 + 长度」，不是单纯的长度上限')}
    ${k4kAxisSvg()}
    ${stateTable(['维度', '说明'], K4K_WHY)}

    ${sect('拆分算法与算例', '每个 TLP 取 min(剩余长度, 4096 − 当前地址 mod 4096, MPS)，然后继续下一段')}
    ${formula([
      'max_len = 4096 − (start_addr mod 4096)',
      'TLP 数 = ceil((start_addr mod 4096 + len) / 4096)',
      '每个 TLP 长度 = min(剩余长度, 4096 − 当前地址 mod 4096, MPS)',
      '跨界请求 = Malformed TLP → Completer 可回 CA / UR',
    ], '拆分有两个上限同时生效：4 KB 边界（地址窗口）与 MPS（单包最大载荷）；实际发送还受 Max_Read_Request_Size 限制。')}
    ${stateTable(['起始地址, 长度', '边界判断', '结果'], K4K_EXAMPLES)}

    ${sect('跨协议与环节汇总', '同一条 4 KB 规则在 PCIe、AXI / ACE-Lite、IOMMU / ATS、CXL 与上层协议里的不同表现')}
    ${stateTable(['协议 / 环节', '约束', '后果 / 处理'], K4K_RULES)}

    ${sect('常见误区', '六条最容易踩错的地方')}
    ${stateTable(['误区', '说明'], K4K_PITFALLS)}

    ${sect('与场景的对应')}
    <p class="model-assume">本模拟器没有实现 TLP 拆分或 4 KB 边界检查，也不重放跨页请求；模型只解释规则、拆分算法与跨协议约束。
      当前链路配置为 Gen${gen} ×${width}，与该规则无关：4 KB 边界是地址层面的约束，与速率、宽度、Flit 模式无关；
      它在 ACE-Lite inbound 模型中对应「ARLEN / AWLEN 跨 4 KB 拆多个 burst」，可对照查看。</p>`;
}

/* ---------- Scale-Up / Scale-Out / Scale-In 系统模型 ---------- */

const SCALE_CMP = [
  ['扩展方向', '纵向：同一一致性域里加算力 / 内存', '横向：加独立节点', '向内：把资源收进池子再切分'],
  ['节点构成', 'SoC：CPU + DDR + PCIe IO + CXL IO，同域再加 SoC / 加 DDR', '节点：CPU + DDR（私有）+ PCIe IO → NIC', '主机：CPU + DDR + CXL IO；池：DDR 池 + GPU 池 + CXL Switch'],
  ['互连介质', 'CMN mesh / NVLink / NVSwitch / CXL / CML', 'RoCE / InfiniBand（NIC 挂在 PCIe 上）', 'CXL Switch / 可组合背板 / 虚拟化'],
  ['一致性域', '一个域，硬件 snoop', '每节点一个域，跨节点不保证', '内存池本身不一致；计算池仍按一致性域划分'],
  ['内存视图', '共享内存（NUMA、CXL.mem 扩展）', '私有内存 + 消息传递', '池化内存按切片分配（独占或共享）'],
  ['时延量级', '百纳秒级（片内 / 封装内链路）', '微秒级（网络栈 + 传输）', '纳秒到微秒（取决于池化路径与虚拟化层）'],
  ['扩展上限', '受域大小、lane 数与地址空间限制', '近似无上限，受网络规模与成本约束', '受池总容量与切分粒度限制'],
  ['软件模型', '多线程共享内存 / GPU P2P / 单进程多卡', 'MPI / 集合通信 / RDMA', '编排器按需分配、租户隔离'],
  ['主要瓶颈', '互连带宽、snoop 与广播开销', '尾部延迟、拥塞、东西向流量', '池化延迟、碎片、隔离与安全'],
];

const SCALE_ROLES = [
  ['节点内 Scale-Up', 'PCIe P2P（加速器直连）、CXL.mem 扩展内存、CXL.cache 保持缓存一致', '需要一致的地址与 IOMMU 配置；P2P 受 ACS 策略影响'],
  ['节点内 Scale-In', 'CXL Switch + 内存池（多主机共享内存池）、SR-IOV / MR-IOV 切分设备', '池化资源要解决租户隔离与 QoS'],
  ['Scale-Out', 'PCIe 上挂 NIC（RoCE / InfiniBand），PCIe 带宽要 ≥ 网络带宽', 'x16 Gen4 / Gen5 才喂得饱 400G，否则 NIC 饿死'],
  ['跨节点 / 跨域', 'CXL 3.x Fabric / PBR 或 CML（多 chip，见 Neoverse N2 模型）', '仍属于「扩大一致性域」的延伸'],
];

const SCALE_CHOOSE = [
  ['单卡 / 单节点放不下', '优先 Scale-Up：NVLink / CXL.mem 扩展，减少跨网络通信', '受域大小与互连带宽限制'],
  ['模型必须跨节点', 'Scale-Out：RDMA 网络 + 集合通信', '看通信 / 计算比，通信占比高时收益差'],
  ['资源闲置、利用率低', 'Scale-In 池化：内存 / 加速器按需分配', '要接受池化延迟与隔离成本'],
  ['实时推理、小模型', '节点内 Scale-Up + 池化切分（多租户）', '重点在隔离与尾延迟'],
  ['成本敏感的训练集群', 'Scale-Up 域内尽量大 + Scale-Out 做梯度同步', '在域大小与网络成本之间取平衡'],
];

const SCALE_NOTE = [
  ['三者不是互斥', '一个 AI 集群 = Scale-Up 域（8 / 16 卡）+ Scale-Out 网络（多节点）+ 节点内 Scale-In 池化（内存 / 存储）'],
  ['Scale-In 的两种语境', '架构语境：资源收拢成池再切分（池化、多租户）；运维语境：缩容（减少实例数）；读文档时要看上下文'],
  ['一致性 ≠ 扩展性', 'Scale-Up 用硬件一致性换编程简单；Scale-Out 放弃跨节点一致性换规模；Scale-In 在利用率与隔离之间取舍'],
];

function scaleArchSvg() {
  const panel = (x, color, key, title, sub, inner) => `<g class="arch-link" data-arch="${key}" role="button" tabindex="0" aria-label="${title}">
    <rect x="${x}" y="34" width="224" height="310" rx="12" fill="rgba(56,189,248,0.04)" stroke="${color}" stroke-dasharray="7 5"/>
    <text class="arch-label" x="${x + 12}" y="56" style="fill:${color}">${title}</text>
    <text class="arch-note" x="${x + 12}" y="74" style="font-size:9px">${sub}</text>
    ${inner}
  </g>`;
  /** 芯片 / 器件方块：标签统一用 blk-title，保证暗底可读。 */
  const chip = (x, y, w, h, label, color, fs = 8.5) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="5" fill="#0c1729" stroke="${color}" stroke-opacity="0.7"/>
    <text class="blk-title" x="${x + w / 2}" y="${y + h / 2 + 3}" text-anchor="middle" style="font-size:${fs}px">${label}</text>`;
  const wire = (x1, y1, x2, y2, color) => `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${color}" stroke-width="1.1" stroke-opacity="0.85"/>`;

  // Scale-Up：一颗 SoC = CPU + DDR + PCIe IO + CXL IO，两颗 SoC 经一致性互连组成一个域
  const soc = (y, idx) => `
      <rect x="22" y="${y}" width="200" height="80" rx="8" fill="rgba(12,23,41,0.6)" stroke="#38bdf8" stroke-opacity="0.45"/>
      <text class="blk-title" x="30" y="${y + 15}" style="font-size:8.5px;fill:#38bdf8">SoC ${idx}</text>
      ${chip(28, y + 20, 90, 22, 'CPU（多核）', '#38bdf8')}
      ${chip(126, y + 20, 90, 22, 'DDR（本地内存）', '#38bdf8')}
      ${chip(28, y + 48, 90, 22, 'PCIe IO', '#38bdf8')}
      ${chip(126, y + 48, 90, 22, 'CXL IO', '#38bdf8')}
      ${wire(118, y + 31, 126, y + 31, '#38bdf8')}
      ${wire(118, y + 59, 126, y + 59, '#38bdf8')}
      ${wire(73, y + 42, 73, y + 48, '#38bdf8')}
      ${wire(171, y + 42, 171, y + 48, '#38bdf8')}`;

  // Scale-Out：一个节点 = CPU + DDR（私有）+ PCIe → NIC，NIC 挂 PCIe 出网络
  const node = (y, idx) => `
      <rect x="258" y="${y}" width="200" height="68" rx="8" fill="rgba(251,191,36,0.04)" stroke="#fbbf24" stroke-opacity="0.5"/>
      <text class="blk-title" x="266" y="${y + 13}" style="font-size:8.5px;fill:#fbbf24">Node ${idx} · 独立一致性域</text>
      ${chip(264, y + 18, 42, 22, 'CPU', '#fbbf24', 8)}
      ${chip(312, y + 18, 42, 22, 'DDR', '#fbbf24', 8)}
      ${chip(360, y + 18, 38, 22, 'PCIe', '#fbbf24', 8)}
      ${chip(404, y + 18, 46, 22, 'NIC', '#fbbf24', 8)}
      ${wire(398, y + 29, 404, y + 29, '#fbbf24')}
      ${wire(285, y + 40, 285, y + 45, '#fbbf24')}
      ${wire(333, y + 40, 333, y + 45, '#fbbf24')}
      ${wire(379, y + 40, 379, y + 45, '#fbbf24')}
      ${wire(285, y + 45, 379, y + 45, '#fbbf24')}
      <text class="arch-note" x="340" y="${y + 58}" text-anchor="middle" style="font-size:8px">DDR 私有 · 无跨节点 snoop</text>`;

  // Scale-In：主机 = CPU + DDR + CXL IO，经 CXL Switch 共享 DDR / GPU 池
  const pool = (x, title, sub) => `
      <rect x="${x}" y="84" width="96" height="42" rx="7" fill="#0c1729" stroke="#a78bfa"/>
      <text class="blk-title" x="${x + 48}" y="102" text-anchor="middle" style="font-size:8.5px">${title}</text>
      <text class="arch-note" x="${x + 48}" y="118" text-anchor="middle" style="font-size:7.5px">${sub}</text>`;
  const tenant = (x, idx) => `
      <rect x="${x}" y="216" width="62" height="94" rx="7" fill="rgba(167,139,250,0.05)" stroke="#a78bfa" stroke-opacity="0.55"/>
      <text class="blk-title" x="${x + 31}" y="231" text-anchor="middle" style="font-size:8.5px;fill:#c4b5fd">租户 ${'ABC'[idx]}</text>
      ${chip(x + 4, 238, 54, 18, 'CPU', '#a78bfa', 7.5)}
      ${chip(x + 4, 262, 54, 18, 'DDR', '#a78bfa', 7.5)}
      ${chip(x + 4, 286, 54, 18, 'CXL IO', '#a78bfa', 7.5)}
      ${wire(x + 31, 256, x + 31, 262, '#a78bfa')}
      ${wire(x + 31, 280, x + 31, 286, '#a78bfa')}`;

  return `<svg class="model-svg" viewBox="0 0 720 352" xmlns="http://www.w3.org/2000/svg">
    ${panel(10, '#38bdf8', 'scale-up', '① Scale-Up · 纵向', '一致性域内加 CPU / DDR / IO', `
      ${soc(84, 0)}
      <text class="arch-label" x="24" y="186">CXL / CCIX / CMN 一致性互连</text>
      <text class="arch-label" x="24" y="200">snoop · 同一 DDR 地址空间</text>
      <line x1="178" y1="172" x2="178" y2="206" stroke="#38bdf8" stroke-width="1.2"/>
      <polygon points="178,164 174,172 182,172" fill="#38bdf8"/>
      <polygon points="178,214 174,206 182,206" fill="#38bdf8"/>
      ${soc(214, 1)}
      <text class="arch-note" x="122" y="316" text-anchor="middle">共享内存 · 单系统映像（NUMA）</text>
      <text class="arch-note" x="122" y="332" text-anchor="middle">NVLink / CMN mesh / CXL 扩展 DDR</text>`)}

    ${panel(246, '#fbbf24', 'scale-out', '② Scale-Out · 横向', '多节点 + 网络（NIC 挂 PCIe）', `
      ${node(84, 0)}
      <line x1="427" y1="124" x2="427" y2="186" stroke="#fbbf24" stroke-width="1.1"/>
      <rect x="280" y="186" width="156" height="28" rx="7" fill="#0c1729" stroke="#fbbf24"/>
      <text class="blk-title" x="358" y="204" text-anchor="middle" style="font-size:8.5px">RoCE / InfiniBand Switch</text>
      <line x1="427" y1="214" x2="427" y2="256" stroke="#fbbf24" stroke-width="1.1"/>
      ${node(238, 1)}
      <text class="arch-note" x="358" y="324" text-anchor="middle">每节点独立域 · 无硬件一致性</text>
      <text class="arch-note" x="358" y="338" text-anchor="middle">→ 消息传递 / 集合通信（MPI / RDMA）</text>`)}

    ${panel(482, '#a78bfa', 'scale-in', '③ Scale-In · 池化', '资源池化 + 按需切分（CXL Switch）', `
      ${pool(494, 'Memory Pool', 'DDR 池 / CXL.mem')}
      ${pool(598, 'Accel Pool', 'GPU / 加速器池')}
      <line x1="542" y1="126" x2="542" y2="154" stroke="#a78bfa" stroke-width="1.1"/>
      <line x1="646" y1="126" x2="646" y2="154" stroke="#a78bfa" stroke-width="1.1"/>
      <rect x="506" y="154" width="176" height="30" rx="7" fill="#0c1729" stroke="#a78bfa"/>
      <text class="blk-title" x="594" y="173" text-anchor="middle" style="font-size:8.5px">CXL Switch / PCIe Switch</text>
      <line x1="525" y1="184" x2="525" y2="216" stroke="#a78bfa" stroke-width="1.1"/>
      <line x1="594" y1="184" x2="594" y2="216" stroke="#a78bfa" stroke-width="1.1"/>
      <line x1="663" y1="184" x2="663" y2="216" stroke="#a78bfa" stroke-width="1.1"/>
      ${tenant(494, 0)}
      ${tenant(563, 1)}
      ${tenant(632, 2)}
      <text class="arch-note" x="594" y="326" text-anchor="middle">按需切分 / 回收 → 租户隔离 · 高利用率</text>
      <text class="arch-note" x="594" y="340" text-anchor="middle">池内 DDR / GPU 按租期切给租户</text>`)}
  </svg>`;
}

/** Scale-Up / Scale-Out / Scale-In 系统扩展模型。 */
export function scaleModel(ctx = {}) {
  const link = ctx.link || {};
  const gen = link.gen ?? 5;
  const width = link.width ?? 16;
  return `<div class="model-head">
      <span class="model-badge">Scale-Up / Scale-Out / Scale-In · 系统扩展</span>
      纵向一致性域 · 横向网络集群 · 向内资源池化 · 点三块面板查看细节
    </div>

    ${sect('三种扩展方向', 'Scale-Up 在一致性域内加资源，Scale-Out 横向加节点，Scale-In 把资源收进池子按需切分')}
    ${scaleArchSvg()}

    ${sect('逐项对比', '从节点构成、互连介质、一致性域、内存视图、时延、扩展上限、软件模型与瓶颈八个维度对照')}
    ${stateTable(['维度', 'Scale-Up', 'Scale-Out', 'Scale-In'], SCALE_CMP)}

    ${sect('PCIe / CXL 在三种扩展里的角色', '节点内扩展与池化靠 PCIe / CXL，节点间扩展靠挂在 PCIe 上的 NIC')}
    ${stateTable(['场景', 'PCIe / CXL 的用法', '约束'], SCALE_ROLES)}

    ${sect('怎么选', '按模型大小、通信模式、利用率与成本做取舍')}
    ${stateTable(['情况', '建议', '代价 / 前提'], SCALE_CHOOSE)}

    ${sect('容易混淆的点', '三者常同时存在于一个集群；Scale-In 有架构与运维两种语境')}
    ${stateTable(['要点', '说明'], SCALE_NOTE)}

    ${sect('量化关系', '三种扩展各有自己的瓶颈项，不能只看算力峰值')}
    ${formula([
      'Scale-Up 加速比 S = 1 / (s + (1 − s) / N + T_comm / T_work)',
      'Scale-Out 延迟 T = T_node + T_nic + T_fabric + T_node_peer',
      'Scale-Out 有效带宽 = min(NIC 带宽, 网络带宽, PCIe 带宽)',
      'Scale-In 利用率 = 已分配容量 / 池总容量',
    ], '当前链路配置 Gen' + gen + ' ×' + width + '：PCIe 侧带宽直接限制 Scale-Out 的 NIC 供给与 Scale-In 的池化访问带宽；Scale-Up 域内的瓶颈则在一致性互连与 snoop 开销上。')}

    ${sect('与场景的对应')}
    <p class="model-assume">本模拟器没有实现集群、资源池或 RDMA 网络，也不重放跨节点事务；模型只解释三种扩展方向的结构、对比与取舍。
      具体域大小、池化切分粒度、NIC 速率与网络拓扑都属于方案选型；与 CXS over CXL、CXS.B、CCG、Neoverse N2 模型对照看，
      可以分清「一致性域怎么扩」（Scale-Up）、「节点怎么扩」（Scale-Out）与「资源怎么池化」（Scale-In）。</p>`;
}

/* ---------- 架构方块说明：点击方块弹出公式与物理含义 ---------- */

const ARCH_INFO = {
  eq: {
    ffe: {
      title: 'TX FFE · 3 抽头前馈均衡',
      formula: [
        'y[n] = c₋₁·x[n+1] + c₀·x[n] + c₁·x[n−1]',
        'c₋₁ + c₀ + c₁ = 1',
      ],
      meaning: '发送端按相邻符号加权叠加，对信号做预失真（预加重 / 去加重），提前补偿信道高频衰减，使到达接收端的脉冲更接近理想。',
      value: (s) => `当前 ${s.eq.name}：pre ${n2(s.eq.pre)} / cursor ${n2(s.eq.cursor)} / post ${n2(s.eq.post)}`,
    },
    channel: {
      title: '信道 · PCB / 线缆',
      formula: ['r[n] = α₋₁·x[n+1] + x[n] + α₁·x[n−1]'],
      meaning: '信道呈低通特性，脉冲能量泄漏到相邻 UI，形成 pre-cursor / post-cursor ISI；损耗随代际升高而加剧。',
      value: (s) => `损耗 ${s.channel.lossDb} dB · α₋₁ = ${n2(s.channel.preIsi)} / α₁ = ${n2(s.channel.postIsi)}`,
    },
    ctle: {
      title: 'RX CTLE · 连续时间线性均衡',
      formula: ['H_CTLE(s) = G / (1 + s/ω_p)', 'η_CTLE = G / 20'],
      meaning: '抬升高频、压低低频，补偿信道低通；线性放大在改善 ISI 的同时也会放大噪声与串扰。',
      value: (s) => `${s.rxEq.ctleDb} dB · η_CTLE = ${n2(s.rxEq.ctleDb / 20)}`,
    },
    dfe: {
      title: 'RX DFE · 判决反馈均衡',
      formula: ['z[n] = r[n] − Σₖ dₖ·ŝ[n−k]', 'η_DFE = 0.05 · N_DFE'],
      meaning: '用已经判决的符号估计并减掉 post-cursor ISI，不放大噪声；但无法消除 pre-cursor ISI。',
      value: (s) => `${s.rxEq.dfeTaps} tap · η_DFE = ${n2(s.rxEq.dfeTaps * 0.05)}`,
    },
    sampler: {
      title: '采样判决与眼图',
      formula: [
        'E = 1 − (preISI·(1−c₋₁/0.35) + postISI·(1−c₁/0.45))·(1−η) − 0.3(1−c₀)',
        'COM = 20·lg(E) + 10 + G_FEC − P_CDR',
      ],
      meaning: '在眼心对均衡后的信号采样并判决为 0/1；眼开度与 COM 决定误码率，COM < 3 dB 时链路视为不可用。',
      value: (s) => `眼开度 ${pct(s.metrics.eyeOpening)} · COM ${n1(s.metrics.comDb)} dB · BER ${s.metrics.ber.toExponential(1)}`,
    },
    in: {
      title: '输入符号 x[n]',
      kind: '信号',
      io: '串行数据 → x[n]',
      formula: ['x[n] ∈ {+1, −1}（NRZ）', 'Gen6：PAM4 4 电平 {−3, −1, +1, +3}'],
      meaning: '发送端待发送的符号序列，每个符号占 1 UI；FFE、信道与各级均衡都以它为基准。',
      value: (s) => `UI ${n1(s.metrics.uiPs)} ps · ${s.metrics.pam4 ? 'PAM4 4 电平' : 'NRZ 2 电平'}`,
    },
    'sig-y': {
      title: 'y[n] · FFE 输出',
      kind: '信号',
      io: 'x[n] → y[n]',
      formula: ['y[n] = c₋₁x[n+1] + c₀x[n] + c₁x[n−1]'],
      meaning: '预失真后的发送波形：相邻符号被加重 / 去加重，高频分量提前抬升，用以抵消信道低通。',
      value: (s) => `预设 ${s.eq.name}：pre ${n2(s.eq.pre)} / cursor ${n2(s.eq.cursor)} / post ${n2(s.eq.post)}`,
    },
    'sig-r': {
      title: 'r[n] · 信道输出',
      kind: '信号',
      io: 'y[n] → r[n]',
      formula: ['r[n] = α₋₁x[n+1] + x[n] + α₁x[n−1]'],
      meaning: '经 PCB / 线缆低通后的接收波形；能量泄漏到相邻 UI，形成 pre-cursor 与 post-cursor ISI。',
      value: (s) => `损耗 ${s.channel.lossDb} dB · α₋₁ ${n2(s.channel.preIsi)} / α₁ ${n2(s.channel.postIsi)}`,
    },
    'sig-z1': {
      title: 'z₁[n] · CTLE 输出',
      kind: '信号',
      io: 'r[n] → z₁[n]',
      formula: ['z₁[n] = (1 + η_CTLE)·r[n]'],
      meaning: 'CTLE 抬升高频后的波形：ISI 被部分压平，但噪声与串扰同步放大。',
      value: (s) => `CTLE ${s.rxEq.ctleDb} dB · η_CTLE ${n2(s.rxEq.ctleDb / 20)}`,
    },
    'sig-z': {
      title: 'z[n] · DFE 输出',
      kind: '信号',
      io: 'z₁[n] → z[n]',
      formula: ['z[n] = z₁[n] − Σₖ dₖ·ŝ[n−k]'],
      meaning: '用已判决符号减掉 post-cursor ISI 后的波形，送入采样器时眼开度最大。',
      value: (s) => `${s.rxEq.dfeTaps} tap · η_DFE ${n2(s.rxEq.dfeTaps * 0.05)}`,
    },
    out: {
      title: '判决输出 · bits',
      kind: '信号',
      io: 'z[n] → 数字比特流',
      formula: ['NRZ：ŝ[n] = sign(z[n])', 'PAM4：3 个比较器 → 2 bit'],
      meaning: '采样器把均衡后的模拟波形判决为数字符号，输出给链路层；判决错误即误码。',
      value: (s) => `BER ${s.metrics.ber.toExponential(1)} · COM ${n1(s.metrics.comDb)} dB`,
    },
  },
  cdr: {
    pd: {
      title: '相位检测器 PD',
      formula: ['φ_e = K_d·(φ_in − φ_out)'],
      meaning: '比较数据边沿与恢复时钟的相位差，输出相位误差 φ_e；φ_e → 0 表示采样点落在眼心。',
      value: (s) => `φ_e = ${s.cdr.phaseErrorDeg}°`,
    },
    lf: {
      title: '环路滤波 · 比例 + 积分',
      formula: ['φ_c = K_p·φ_e + K_i·∫φ_e dt'],
      meaning: '比例项决定瞬时响应，积分项消除稳态相差；带宽越大锁定越快，但对 jitter 的抑制越弱。',
      value: (s) => `频偏 ${s.cdr.freqErrorPpm} ppm（牵引范围 ±300 ppm）`,
    },
    vco: {
      title: 'VCO / 采样时钟',
      formula: ['f = f₀ + K_v·φ_c', 't_s = (φ_e / 360°)·UI'],
      meaning: '压控振荡器按控制相位微调频率，产生采样时钟；锁定后采样点对准眼心，未锁定时眼图闭合。',
      value: (s) => `${cdrText(s.cdr.state)} · ${s.rateGts} GT/s`,
    },
    in: {
      title: 'r(t) · 数据边沿',
      kind: '信号',
      io: '接收数据 → PD',
      formula: ['r(t) 的过零点携带相位信息'],
      meaning: '数据跳变沿作为相位参考；连续相同比特时没有边沿，靠环路惯性维持相位。',
      value: (s) => `UI ${n1(s.metrics.uiPs)} ps · ${cdrText(s.cdr.state)}`,
    },
    'sig-pe': {
      title: 'φ_e · 相位误差',
      kind: '信号',
      io: 'PD → 环路滤波',
      formula: ['φ_e = K_d·(φ_in − φ_out)'],
      meaning: '采样点偏离眼心的相位量；φ_e → 0 表示采样点对准眼心。',
      value: (s) => `φ_e = ${s.cdr.phaseErrorDeg}°（当前仿真）`,
    },
    'sig-pc': {
      title: 'φ_c · 控制量',
      kind: '信号',
      io: '环路滤波 → VCO',
      formula: ['φ_c = K_p·φ_e + K_i·∫φ_e dt'],
      meaning: '包含瞬时修正与累积修正，驱动 VCO 调整频率 / 相位。',
      value: (s) => `频偏 ${s.cdr.freqErrorPpm} ppm`,
    },
    out: {
      title: 'f_clk · 恢复采样时钟',
      kind: '信号',
      io: 'VCO → 采样 / 判决',
      formula: ['f_clk = f₀ + K_v·φ_c'],
      meaning: '恢复出的采样时钟，相位锁定在数据眼心，用于逐比特判决。',
      value: (s) => `${cdrText(s.cdr.state)} · ${s.rateGts} GT/s`,
    },
    fb: {
      title: 'φ_out · 反馈相位',
      kind: '信号',
      io: 'VCO → PD',
      formula: ['φ_out 直接反馈到 PD 的 φ_in 端'],
      meaning: 'CDR 无分频，VCO 相位直接回送 PD 形成闭环；反馈延迟与环路带宽决定 jitter 跟踪能力。',
      value: (s) => `当前 ${cdrText(s.cdr.state)}`,
    },
  },
  pll: {
    pd: {
      title: '鉴相器 PD',
      formula: ['φ_e = φ_ref − φ_fb'],
      meaning: '比较参考时钟与反馈时钟的相位，误差经环路滤波后控制 VCO；φ_e → 0 即锁定。',
      value: (s) => `${s.pll.locked ? '已锁定' : '未锁定'} · REF ${s.refClk.freqMHz} MHz`,
    },
    lf: {
      title: '环路滤波',
      formula: ['φ_c = K_p·φ_e + K_i·∫φ_e dt'],
      meaning: '决定环路带宽、锁定时间与稳定性：带宽大锁定快但抖动抑制差，带宽小则相反。',
      value: () => 'K_p / K_i 决定环路带宽与阻尼',
    },
    vco: {
      title: 'VCO · 压控振荡器',
      formula: ['f_vco = f₀ + K_v·φ_c'],
      meaning: '把控制电压转换为频率偏移，输出高速比特时钟；jitter 直接叠加在输出边沿上。',
      value: (s) => `${n1(s.pll.freqGHz)} GHz · jitter ${s.pll.jitterPs} ps`,
    },
    div: {
      title: '分频器 ÷N',
      formula: ['f_fb = f_vco / N', 'N = f_rate / f_REF'],
      meaning: '把 VCO 输出降频后反馈到鉴相器，使输出频率为参考的 N 倍；N 决定目标速率。',
      value: (s) => `N = ${Math.round(s.rateGts / (s.refClk.freqMHz / 1000))}`,
    },
    in: {
      title: 'REF CLK · 参考时钟',
      kind: '信号',
      io: '板级时钟 → PD',
      formula: ['f_ref = 100 MHz'],
      meaning: '参考时钟的长期精度决定输出频率；其 ppm 偏差与 SSC 会直接传递到 VCO。',
      value: (s) => `100 MHz · ${s.refClk.ppm} ppm${s.refClk.ssc ? ' · SSC' : ''}`,
    },
    'ref-src': {
      title: 'REFCLK 100 MHz 输入',
      kind: '时钟',
      io: 'PHY 引脚 → 片内 ZDB',
      formula: ['100 MHz 差分；CC 共源 / IR 独立源', 'SSC：0 ~ −5000 ppm，30 kHz 三角调制'],
      meaning: '这是进入 x16 SerDes 的参考时钟；它先到片内 repeater，再分给 4 个 x4 macro 的本地 PLL。',
      value: '100 MHz',
    },
    'ref-pd': {
      title: 'ZDB 鉴相器',
      kind: '时钟',
      io: '输入 vs 反馈',
      formula: ['φ_e = φ_in − φ_fb → 0'],
      meaning: '零延迟缓冲把输出反馈回鉴相器，使输出边沿对齐输入；这是与普通 fan-out buffer 的关键区别。',
      value: '输出对齐输入',
    },
    'ref-vco': {
      title: 'ZDB VCO',
      kind: '时钟',
      io: '相位调整 → 扇出',
      formula: ['f_out = f_in = 100 MHz', '只调相位，不改变频率'],
      meaning: 'VCO 在环路内调整相位，使扇出后的时钟与输入同相；SSC 必须被跟踪而不是被滤除。',
      value: '100 MHz',
    },
    'ref-fanout': {
      title: '4 × x4 PMA macro 时钟传递',
      kind: '时钟',
      io: '1 → 4 个 macro',
      formula: ['1 份输入复制到 4 个 x4 macro', '每份驱动 macro 本地 PLL / 时钟树', 'macro 间 skew 计入采样预算'],
      meaning: 'x16 SerDes 内 4 个 macro 各有本地 PLL；repeater 保证它们拿到同相、同 SSC 的 100 MHz 参考。',
      value: '1 → 4 macro',
    },
    'ref-res': {
      title: 'R_EXT · 参考电阻',
      kind: '硬件',
      io: 'REFRES / RCOMP → 偏置',
      formula: ['I_REF = V_BG / R_EXT', '建议 1% 或更好精度'],
      meaning: '外接精密电阻把 bandgap 电压转换成参考电流；它决定 TX 驱动电流与 RX 端接阻抗的绝对精度。',
      value: '1% 精密电阻',
    },
    'ref-cal': {
      title: '校准比较器 / SAR',
      kind: '校准',
      io: 'Replica ↔ 参考',
      formula: ['逐次逼近，直到 replica = I_REF', '码值范围有上下限'],
      meaning: '校准 FSM 在训练前比较 replica 与参考，收敛出驱动 / 端接码值；开路或短路会让码值顶到边界。',
      value: 'SAR 收敛',
    },
    'ref-apply': {
      title: '校准码应用',
      kind: '校准',
      io: '码值 → TX / RX',
      formula: ['Z_term = R_unit · code', '码值写入 lane 寄存器'],
      meaning: '校准码决定实际摆幅与端接；L0 中重校准可能产生毛刺，应只在平台允许的空闲窗口进行。',
      value: 'TX / RX 码值',
    },
    'ref-pad': {
      title: 'ref_pad · 外部参考输入',
      kind: '时钟',
      io: 'PCB / 连接器 → PHY',
      formula: ['100 MHz 差分', 'CC 与 STAR 分配的首选输入'],
      meaning: '来自板级 OSC 或连接器的参考时钟；CC 拓扑下 RP 与 EP 最终都追溯到同一个源。',
      value: '外部 100 MHz',
    },
    'ref-alt1': {
      title: 'ref_alt0 / alt1 · 片内参考',
      kind: '时钟',
      io: '片内其它 PHY → MUX',
      formula: ['用于 STAR on Die 与 Repeat Clock', '未使用时必须接地'],
      meaning: '片内参考让多个 PHY 共用同一时钟而无需额外引脚；Repeat 模式下上一级 ref_repeat 只能接其中一个。',
      value: '片内输入',
    },
    'ref-mux': {
      title: 'refa / refb MUX',
      kind: '时钟',
      io: '三选一 → MPLL',
      formula: ['refa_clk_sel[1:0] / refb_clk_sel[1:0]', 'MPLL A / B 可独立选源'],
      meaning: '两个 MUX 分别服务 MPLL A / B，使双 PLL 可以工作在相同或不同的参考源上。',
      value: '3:1 MUX',
    },
    'ref-mpll': {
      title: 'MPLL A / B',
      kind: '时钟',
      io: '100 MHz → 链路速率',
      formula: ['direct：MPLL 直接供 lane', 'cascaded：再经 RPLL 倍频 / 调相'],
      meaning: 'MPLL 是主倍频器；direct 模式抖动更低，cascaded 模式便于 lane 内独立调相。',
      value: '主 PLL',
    },
    'ref-lanemux': {
      title: 'Per-lane 4:1 MUX',
      kind: '时钟',
      io: 'MPLL A/B → RPLL',
      formula: ['txX_rpll_refsel[1:0]', '选择 MPLL A / B 或旁路'],
      meaning: '每条 lane 可选择自己的参考，便于不同 lane 使用不同 PLL 或进入 bypass。',
      value: 'per-lane 选源',
    },
    'ref-rpll': {
      title: 'RPLL · per-lane PLL',
      kind: '时钟',
      io: 'MPLL → TX 时钟',
      formula: ['cascaded 模式下再倍频 / 调相', 'bypass 时关闭'],
      meaning: 'RPLL 让每条 lane 独立调整相位；级联会附加抖动，需要计入总预算。',
      value: 'cascaded',
    },
    'ref-repeat': {
      title: 'ref_repeat 输出',
      kind: '时钟',
      io: '本 PHY → 下一级 alt0/alt1',
      formula: ['ref_repeat_clk_sel 选择源', '只能接下一级一个 alt 输入'],
      meaning: 'Repeat Clock 拓扑用菊花链省时钟源；每级都会附加 jitter，链路越长预算越紧。',
      value: '菊花链',
    },
    'sig-pe': {
      title: 'φ_e · 相位误差',
      kind: '信号',
      io: 'PD → 环路滤波',
      formula: ['φ_e = φ_ref − φ_fb'],
      meaning: '参考与反馈的相位差；闭环调节使 φ_e → 0，即锁定。',
      value: (s) => (s.pll.locked ? '已锁定（φ_e → 0）' : '未锁定'),
    },
    'sig-pc': {
      title: 'φ_c · 控制电压',
      kind: '信号',
      io: '环路滤波 → VCO',
      formula: ['φ_c = K_p·φ_e + K_i·∫φ_e dt'],
      meaning: '决定 VCO 频率修正量；环路带宽与阻尼由此确定。',
      value: () => 'K_p / K_i 决定带宽与阻尼',
    },
    out: {
      title: 'f_vco · 输出比特时钟',
      kind: '信号',
      io: 'VCO → 时钟树',
      formula: ['f_vco = N·f_REF'],
      meaning: '倍频后的高速时钟，供发送与采样使用；jitter 直接叠加在时钟边沿上。',
      value: (s) => `${n1(s.pll.freqGHz)} GHz · jitter ${s.pll.jitterPs} ps`,
    },
    fb: {
      title: 'f_fb · 分频反馈',
      kind: '信号',
      io: 'VCO → ÷N → PD',
      formula: ['f_fb = f_vco / N', 'N = f_rate / f_REF'],
      meaning: '分频器把 VCO 频率降回参考量级，与 REF 比较形成闭环，实现 N 倍频。',
      value: (s) => `N = ${Math.round(s.rateGts / (s.refClk.freqMHz / 1000))}`,
    },
  },
  refres: {
    'ref-bg': {
      title: 'Bandgap · 基准电压',
      kind: '模拟',
      io: 'V_BG → 电流镜',
      formula: ['V_BG 与温度 / 电源相关性低', 'I_REF = V_BG / R_EXT'],
      meaning: '带隙基准提供绝对电压参考；它本身很准，但驱动电流与端接阻抗会随 PVT 漂移，所以仍需校准。',
      value: 'V_BG',
    },
    'ref-res': {
      title: 'R_EXT · 共享 100 Ω 参考电阻',
      kind: '硬件',
      io: 'REFRES / RCOMP 引脚',
      formula: ['外部 100 Ω · 1%，全 PHY 1 只', '4 个 x4 macro 共用', '开路 / 短路 → 码值顶到边界'],
      meaning: '共享 100 Ω 同时设定参考电流与端接基准；它必须靠近引脚、短线、少过孔，噪声与误差会按比例进入全部 16 条 lane。',
      value: '100 Ω · 共享',
    },
    'ref-cal': {
      title: '校准控制器 · SAR + FSM',
      kind: '数字',
      io: '启动 / 码值分发',
      formula: ['逐 macro 启动校准', '码值总线分发，回读校验', 'done / error 状态'],
      meaning: '控制器负责校准顺序、SAR 逼近与码值分发；所有 macro 完成后才允许使能发送与进入训练。',
      value: 'SAR + FSM',
    },
    'ref-pma0': {
      title: 'x4 PMA Macro',
      kind: '硬件',
      io: '4 TX + 4 RX lane',
      formula: ['共享 1 只 100 Ω，本地 replica', 'coarse 码在 macro 内共用', '4 条 lane 可并行校准'],
      meaning: 'x16 SerDes 由 4 个 x4 macro 组成；每个 macro 的局部 PVT 不同，因此需要独立校准。',
      value: '4 lane / macro',
    },
    'ref-lane': {
      title: 'Lane · 逐 lane 微调',
      kind: '硬件',
      io: 'TX / RX 码值',
      formula: ['fine trim：offset / duty / 1-tap', '粗码共享，细码独立'],
      meaning: '即使同一 macro，4 条 lane 的器件失配也不同；逐 lane 细调用于压低 lane 间差异。',
      value: 'fine trim',
    },
    'ref-replica': {
      title: 'Replica + 比较器',
      kind: '模拟',
      io: '本地码值 → 比较结果',
      formula: ['replica 与真实驱动 / 端接同构', '比较结果 → SAR 调码'],
      meaning: 'replica 复制实际电路，使校准在本地完成；比较器失调与 replica 失配构成校准误差的一部分。',
      value: '本地校准',
    },
  },
  pm: {
    platform: {
      title: '平台 / ACPI · 电源与时钟域',
      kind: '平台',
      io: 'Vcc / Vaux / REF CLK / PERST# → RP',
      formula: [
        'Vcc：主电源，D3cold 时移除',
        'Vaux：辅助电源，L2 / D3cold 保持，供 Beacon / WAKE# 检测',
        'PERST#：电源稳定后释放，触发 Fundamental Reset',
        'REF CLK：100 MHz 差分时钟，L1.1 起可被平台关闭',
      ],
      meaning: '平台掌握电源域与参考时钟。设备能进入多深的低功耗状态、能被哪种信号唤醒，取决于平台是否保留 Vaux、是否支持 Beacon 检测与时钟门控。',
      value: (s, sim) => `${sim.pm.auxPower ? 'Vaux 有' : 'Vaux 无'} · D 状态 ${sim.pm.dstate}`,
    },
    rp: {
      title: 'RP 控制器 · LTSSM 与 Slot Control',
      kind: 'RP',
      io: 'LTSSM / ASPM ↔ 链路；Slot Control ↔ 槽位',
      formula: [
        'LTSSM：L0 → L0s / L0p / L1 / L2 的进入与退出',
        'ASPM：由链路两端自主协商 L0s / L1',
        'Slot Control / Slot Status：热插拔电源、指示灯、DLLSC',
        'DPC / AER：错误隔离与上报（与 PM 独立）',
      ],
      meaning: 'RP 控制器是链路与槽位的控制点：它驱动 LTSSM 完成低功耗握手，也通过 Slot Control 控制槽位电源与热插拔事件。',
      value: (s, sim) => `链路 ${sim.link.ports.RC.state} · SLOT ${sim.hotplug.enabled ? (sim.hotplug.presence === 'present' ? '在位' : '空槽') : '未启用'}`,
    },
    'rp-ctrl': {
      title: 'RP 控制器 ↔ RP PHY · 并行总线',
      kind: '信号',
      io: '控制器 ↔ PHY',
      formula: ['并行数据 + 控制状态', '发送：PCS 编码后送 SerDes', '接收：SerDes 恢复后回送 PCS'],
      meaning: '控制器把要发送的符号交给 PHY 串行化，PHY 把恢复出的符号交回控制器；链路低功耗状态最终通过这条总线体现在 PHY 上。',
      value: (s, sim) => `链路 ${sim.link.ports.RC.state}`,
    },
    rpphy: {
      title: 'RP PHY · 发送 / 接收模拟前端',
      kind: 'PHY',
      io: 'RP 控制器 ↔ 差分对',
      formula: [
        'SerDes：并行 ↔ 串行转换',
        'PLL：REF CLK ×N → 比特时钟',
        'CDR：从数据恢复采样时钟',
        'EIOS / FTS：L0s / L0p 的进入与退出',
      ],
      meaning: 'RP PHY 把并行数据串行化后驱动到通道，并从接收数据恢复时钟；L0s / L0p 的电气空闲和 FTS 恢复都发生在这一层。',
      value: (s, sim) => `${sim.phy.rateGts} GT/s · ${sim.phy.pll.locked ? 'PLL 锁定' : 'PLL 未锁定'}`,
    },
    epphy: {
      title: 'EP PHY · 设备侧发送 / 接收前端',
      kind: 'PHY',
      io: 'EP 控制器 ↔ 差分对',
      formula: [
        '接收：CDR + 均衡恢复数据',
        '发送：把回环 / 响应数据串行化',
        '低功耗：随 L 状态进入电气空闲',
      ],
      meaning: 'EP PHY 与 RP PHY 对称，负责设备侧的串并转换与时钟恢复；唤醒后它需要重新完成 CDR 锁定才能接收 TS1。',
      value: (s, sim) => `${sim.phy.rateGts} GT/s · CDR ${cdrText(sim.phy.cdr.state)}`,
    },
    slot: {
      title: 'Slot / 连接器 · 机械与电气接口',
      kind: '槽位',
      io: 'RP PHY ↔ 金手指 ↔ EP PHY',
      formula: [
        'PRSNT#：插卡在位检测',
        'ATNBTN#：Attention Button',
        'Power Controller：槽位电源开关',
        'PERST# / REF CLK / 边带均经连接器',
      ],
      meaning: '槽位是板级电气与机械的交汇点：数据差分对、电源、参考时钟和边带都经过连接器，热插拔事件也从这里产生。',
      value: (s, sim) => `${sim.hotplug.enabled ? (sim.hotplug.presence === 'present' ? '在位' : '空槽') : '无热插拔'} · 电源 ${sim.hotplug.powerController}`,
    },
    refclk: {
      title: 'REF CLK · 100 MHz 参考时钟到 EP',
      kind: '时钟',
      io: '平台时钟生成器 → 连接器 → PHY REFCLK',
      formula: [
        '平台参考时钟生成器 → REFCLK（100 MHz 差分，SSC 可选）→ PHY PLL',
        'PLL 输出 max_pclk；clk divider / test mux → pclk → pipe_clk（PCLK as PHY Input）',
        'Fixed MAXPCLK：按 pm_div_max_pclk_ratio[5:0] 分频 max_pclk 得到 pclk',
        'Dynamic MAXPCLK：无分频器，pclk 直接由 max_pclk 驱动',
        'Fixed Ratio MAXPCLK：分频比固定为 2',
        'PHY → 控制器：phy_ref_clk_req_n（要参考时钟）、phy_clk_req_n（要 PCLK）',
        '控制器 → PHY：phy_mac_pclkchangeok / mac_phy_pclkchangeack 完成 pclk 变更握手',
        'L1.1 关 REFCLK → PLL 失锁；L1.2 进一步门控 PHY 电源，靠 aux_clk 维持',
      ],
      meaning: 'REFCLK 由平台参考时钟生成器经 CLKREQ# 门控后送入 PHY。PHY 的 PLL 倍频出 max_pclk，再由 clk divider / test mux 分出 pclk 与 pipe_clk 供控制器使用；三种 PCLK 模式决定分频来源。L1.1 关闭 REFCLK 后 PLL 失锁，必须先取回时钟、等 PLL 重新锁定，链路才能进 Recovery。',
      value: (s, sim) => `${sim.phy.refClk.freqMHz} MHz · ${sim.phy.pll.locked ? 'PLL 锁定' : 'PLL 未锁定'}`,
    },
    clkreq: {
      title: 'CLKREQ# · 设备请求参考时钟',
      kind: '边带',
      io: 'EP → 三态缓冲 → 平台时钟生成器',
      formula: [
        '开漏、低有效；R_pu 上拉到 Vaux 3.3V，默认高',
        'EP：device_type strap = 0 → 三态缓冲使能，驱动 CLKREQ# 到平台',
        'RP：device_type strap = 1 → 缓冲关闭，CLKREQ# 只作输入',
        '平台：CLKREQ# = 0 → 打开 REFCLK；全部释放且链路空闲 → 关 REFCLK（L1.1）',
        '控制器 ↔ PHY 回环：local_ref_clk_req_n ↔ phy_ref_clk_req_n',
        'L1 子状态使能（cfg_l1_sub_en）时，EP 在 Recovery 必须拉低 CLKREQ#；L1 之外恒为低',
        'aux_clk_active = 0 → 控制器停在 L1 子状态，保持 phy_pclkreq_n = 0',
        'L2 下无效（无时钟可比）',
      ],
      meaning: 'CLKREQ# 是一条闭环：EP 经三态缓冲拉低 → 平台打开 REFCLK → PLL 锁定 → Recovery。缓冲由 device_type strap 控制，只有 EP 会驱动；线上 R_pu 保证释放时为高。控制器与 PHY 之间还有并行的时钟请求链（local_ref_clk_req_n / phy_ref_clk_req_n），aux_clk_active 则表示 pipe_clk 是否已切到 aux_clk——未切换时控制器不会推进 L1.1 / L1.2。',
      value: (s, sim) => `链路 ${sim.link.ports.RC.state} · REF CLK ${sim.phy.refClk.freqMHz} MHz`,
    },
    clkgate: {
      title: 'CLKREQ# → REF CLK 门控（RP / EP）',
      kind: '门控',
      io: 'CLKREQ#（RP / EP 线与）+ 链路空闲 → REF CLK EN → REFCLK → PHY PLL',
      figure: `<svg viewBox="0 0 620 186" xmlns="http://www.w3.org/2000/svg">
        <rect x="86" y="26" width="320" height="86" rx="8"
          fill="rgba(245,158,11,0.06)" stroke="#f59e0b" stroke-opacity="0.45" stroke-dasharray="5 4"/>
        <text class="arch-note" x="96" y="18" fill="#f59e0b">平台 / Board（参考时钟生成在平台侧）</text>
        <rect x="410" y="26" width="202" height="86" rx="8"
          fill="rgba(56,189,248,0.05)" stroke="#38bdf8" stroke-opacity="0.4" stroke-dasharray="5 4"/>
        <text class="arch-note" x="604" y="18" text-anchor="end" fill="#38bdf8">PHY</text>

        <line x1="88" y1="36" x2="112" y2="36" stroke="#c4b5fd" stroke-width="1.6"/>
        <text class="arch-note" x="116" y="40" fill="#c4b5fd">Vaux 3.3V</text>
        <line x1="100" y1="36" x2="100" y2="42" stroke="#c4b5fd" stroke-width="1.1"/>
        <rect x="96" y="42" width="8" height="10" rx="2" fill="#0d1a2d" stroke="#c4b5fd"/>
        <line x1="100" y1="52" x2="100" y2="76" stroke="#c4b5fd" stroke-width="1.1"/>
        <text class="arch-note" x="116" y="56" fill="#c4b5fd">R_pu 上拉</text>

        <text class="arch-note" x="4" y="68">RP CLKREQ#</text>
        <text class="arch-note" x="4" y="92">EP CLKREQ#</text>
        <line x1="76" y1="64" x2="100" y2="64" stroke="#c4b5fd" stroke-width="1.1"/>
        <line x1="76" y1="88" x2="100" y2="88" stroke="#c4b5fd" stroke-width="1.1"/>
        <line x1="100" y1="64" x2="100" y2="88" stroke="#c4b5fd" stroke-width="1.1"/>
        <circle cx="100" cy="76" r="2.2" fill="#c4b5fd"/>
        <line x1="100" y1="76" x2="132" y2="76" stroke="#c4b5fd" stroke-width="1.1"/>
        <polygon points="136,76 128,72 128,80" fill="#c4b5fd"/>
        <rect x="136" y="60" width="84" height="46" rx="7" fill="#0f1e33" stroke="#fbbf24" stroke-opacity="0.75"/>
        <text class="arch-note" x="178" y="80" text-anchor="middle" fill="#fbbf24">时钟门控</text>
        <text class="arch-note" x="178" y="96" text-anchor="middle" fill="#fbbf24">CLKREQ# ∧ Idle</text>
        <text class="arch-note" x="4" y="132">链路空闲</text>
        <path d="M58,128 H112 V106 H132" fill="none" stroke="#94a3b8" stroke-width="1.1"/>
        <polygon points="136,106 128,102 128,110" fill="#94a3b8"/>

        <line x1="220" y1="83" x2="280" y2="83" stroke="#fbbf24" stroke-width="1.2"/>
        <polygon points="286,83 278,79 278,87" fill="#fbbf24"/>
        <text class="arch-note" x="253" y="97" text-anchor="middle" fill="#fbbf24">REF CLK EN</text>

        <rect x="286" y="60" width="104" height="46" rx="7" fill="#0f1e33" stroke="#fbbf24" stroke-opacity="0.6"/>
        <text class="arch-note" x="338" y="80" text-anchor="middle" fill="#fbbf24">平台时钟生成</text>
        <text class="arch-note" x="338" y="96" text-anchor="middle">REFCLK 100 MHz</text>

        <line x1="390" y1="83" x2="410" y2="83" stroke="#fbbf24" stroke-width="1.2"/>
        <polygon points="416,83 408,79 408,87" fill="#fbbf24"/>
        <rect x="416" y="60" width="68" height="46" rx="7" fill="#0f1e33" stroke="#fbbf24" stroke-opacity="0.6"/>
        <text class="arch-note" x="450" y="80" text-anchor="middle" fill="#fbbf24">PHY PLL</text>
        <text class="arch-note" x="450" y="96" text-anchor="middle">max_pclk</text>

        <line x1="484" y1="83" x2="504" y2="83" stroke="#fbbf24" stroke-width="1.2"/>
        <polygon points="510,83 502,79 502,87" fill="#fbbf24"/>
        <rect x="510" y="60" width="92" height="46" rx="7" fill="#0f1e33" stroke="#fbbf24" stroke-opacity="0.6"/>
        <text class="arch-note" x="556" y="80" text-anchor="middle" fill="#fbbf24">clk divider</text>
        <text class="arch-note" x="556" y="96" text-anchor="middle">pclk · pipe_clk</text>

        <text class="arch-note" x="4" y="152" fill="#7f95b3">链路空闲来自 LTSSM：L0 且无待发 TLP / 无训练</text>
        <text class="arch-note" x="4" y="166" fill="#7f95b3">门控与参考时钟生成在平台侧；REFCLK 送入 PHY 后由 PLL / 分频得到 pclk · pipe_clk</text>
      </svg>`,
      formula: [
        'RP / EP 的 CLKREQ# 为开漏输出，R_pu 上拉到 Vaux 3.3V 并做线与',
        '任一设备拉低 → CLKREQ# = 0 → 请求 REF CLK 保持开启',
        '全部释放 → 被上拉为 1 → 允许平台关闭 REF CLK',
        'REF_CLK_EN = (CLKREQ# = 1) ∧ 链路空闲',
        '链路空闲来自 LTSSM：链路处于 L0 且无待发 TLP / 无进行中的训练',
        'REF CLK EN = 1 → 平台参考时钟生成输出 REFCLK 100 MHz',
        'REFCLK 进 PHY PLL 倍频出 max_pclk，再经 clk divider / test mux 得到 pclk / pipe_clk',
        '门控对象：RP PHY 与“Slot → EP PHY”的 100 MHz REF CLK',
        '位置：线与、R_pu、时钟门控与 REFCLK 生成都在平台侧；PLL / 分频在 PHY 侧',
        'L1.1 / L1.2 关闭 REF CLK；L2 / L3 主电源关闭，时钟已无意义',
      ],
      meaning: '这是“请求—门控”的闭环：上拉电阻保证释放时为高电平（默认允许省电），开漏线与保证任一设备都能把时钟要回来；平台只有在 CLKREQ# 为高且链路空闲时才真正关时钟。“链路空闲”不是 CLKREQ# 自己产生的信号，而是取自 LTSSM 的状态：链路在 L0 且没有待发 TLP、没有进行中的训练。唤醒时 EP 先拉低 CLKREQ#，REF CLK 恢复并等 PLL 锁定后，链路才能进入 Recovery。',
      value: (s, sim) => {
        const locked = sim.phy.pll.locked ? 'PLL 锁定' : 'PLL 未锁定';
        return `链路 ${sim.link.ports.RC.state} · ${locked} · REF CLK ${sim.phy.refClk.freqMHz} MHz`;
      },
    },
    ep: {
      title: 'EP / 设备 · PMCSR 与 D / P 状态',
      kind: 'EP',
      io: 'PMCSR → D 状态；D 状态 → 链路请求',
      formula: [
        'PMCSR.PowerState[1:0]：00=D0，01=D1，10=D2，11=D3hot',
        'PME_En / PME_Status：允许发 PME、记录挂起',
        'No_Soft_Reset：D3hot→D0 是否需要重新初始化',
        'CLKREQ#：设备请求参考时钟的边带输出',
        'D0 工作态（D0uninitialized → D0active）· D1 轻睡眠（可选）· D2 深睡眠（可选）· D3hot 主电源保持 · D3cold 仅 Vaux',
        'P0 / P1 / P2：PIPE PowerDown 编码（00 / 01 / 10），由 PHY 实现，不是软件可见的性能档',
      ],
      meaning: '设备通过 PMCSR 接受软件的 D 状态命令（软件可见、可控制）；P 状态由 PHY 内部按 PIPE 编码实现，软件不直接控制，也不能与 L1 / L2 画等号。',
      value: (s, sim) => `${sim.pm.dstate} · ${P_STATES[sim.pm.pstate].name} · ${sim.pm.powerW.toFixed(1)} W`,
    },
    dstate: {
      title: 'D 状态 · 设备电源状态',
      kind: '状态',
      io: 'PMCSR.PowerState → D0…D3cold',
      formula: [
        'D0：工作态，全功能可用（D0uninitialized → D0active）',
        'D1：轻睡眠（可选实现），保留大部分上下文，仅关部分时钟',
        'D2：深睡眠（可选实现），关闭更多单元、丢失更多上下文',
        'D3hot：主电源保持，配置空间可访问，写 PMCSR 回 D0 且无需复位',
        'D3cold：主电源移除、仅 Vaux，必须 Fundamental Reset 或重新上电',
        '推导：D0 → L0 / L0s / L0p / L1；D1 / D2 → L1；D3hot → L1 / L2/L3 Ready；D3cold → L2 / L3',
      ],
      meaning: 'D 状态是软件视角的设备功耗级别（软件可见）；L 状态由 D 状态与 ASPM 推导，两者不是同一个状态。D3hot ≠ L3：D3hot 时 Vcc 与 LTSSM 仍在，可写 PMCSR 回 D0；L3 时 LTSSM 已断电。',
      value: (s, sim) => `${sim.pm.dstate} · ${sim.pm.powerW.toFixed(1)} W`,
    },
    lstate: {
      title: 'L 状态 · 链路电源状态',
      kind: '状态',
      io: 'D 状态 + ASPM → L0…L3',
      formula: [
        'L0：正常工作态，TLP / DLLP 全速传输，REF CLK 与 PLL 全开',
        'L0s：待机态（仅 Non-Flit），EIOS 进入、FTS 快速退出',
        'L0p：Flit 模式（Gen6），只关空闲 Lane 子集，其余继续传 Flit',
        'L1：低功耗待机，主电源与上下文保持，退出走 Recovery',
        'L1ss（L1.0 / L1.1 / L1.2）：按关闭 REF CLK 与 PLL 的深度分档',
        'L2：睡眠，主电源与时钟关闭、仅 Vaux，退出全量重训练',
        'L3：完全断电，上电 + Fundamental Reset 才能回到 Detect，此时 LTSSM 已断电',
      ],
      meaning: 'L 状态由 D 状态与 ASPM 推导、LTSSM 执行，软件通常不可见；它描述链路能否传数据、时钟与上下文是否保留，决定唤醒路径的长度。',
      value: (s, sim) => sim.link.ports.RC.state,
    },
    wake: {
      title: '唤醒源 · CLKREQ# / Beacon / WAKE# / PME',
      kind: '机制',
      io: 'EP → RP / 平台：边带与消息',
      formula: [
        'CLKREQ#：开漏低有效，L1 要回 REF CLK',
        'Beacon：L2 下 Vaux 供电，差分对低频脉冲串',
        'WAKE#：开漏低有效，直接请求主电源',
        'PM_PME：Message 0x18，只上报原因',
      ],
      meaning: '唤醒源与低功耗深度一一对应：L1 用 CLKREQ#，L2 用 Beacon 或 WAKE#；PM_PME 只有在链路可用后才发得出去。',
      value: (s, sim) => `PME ${sim.pm.pmeEn ? (sim.pm.pmeStatus ? '挂起' : '使能') : '关闭'}`,
    },
    pwr: {
      title: '电源 / 时钟 / 复位通路',
      kind: '信号',
      io: '平台 → RP / EP',
      formula: ['Vcc：主电源 3.3 V / 12 V', 'Vaux：辅助电源，低功耗保持', 'REF CLK：100 MHz 差分', 'PERST#：低有效复位'],
      meaning: '这组通路决定设备能否被唤醒：Vaux 在 L2 / D3cold 下保持，REF CLK 在 L1.1 起可关闭，PERST# 在电源稳定后释放。',
      value: () => 'Vcc / Vaux / REF CLK / PERST#',
    },
    link: {
      title: '链路 · L0 / L1 / L2',
      kind: '信号',
      io: 'RP ↔ EP',
      formula: [
        'L0：正常工作态，TLP / DLLP 全速传输',
        'L0s / L0p：链路空闲时进入，FTS 快速恢复（L0s 仅 Non-Flit、L0p 仅 Flit）',
        'L1 / L1ss：低功耗待机，时钟与 PLL 可按子状态关闭，退出走 Recovery',
        'L2 / L3：主电源与时钟关闭，链路不可用，退出需全量重训练',
      ],
      meaning: '链路状态决定了唤醒后的恢复路径：L1 退出走 Recovery，L2 退出必须从 Detect 重新训练。',
      value: (s, sim) => sim.link.ports.RC.state,
    },
    sideband: {
      title: '边带与消息 · CLKREQ# / Beacon / WAKE# / PM_PME',
      kind: '信号',
      io: 'EP → RP / 平台',
      formula: ['CLKREQ#：请求参考时钟', 'Beacon：L2 唤醒信标', 'WAKE#：请求主电源', 'PM_PME：唤醒原因上报'],
      meaning: '链路停止传输后仍需要一类“带外/带内”的手段把系统叫醒；这组信号就是低功耗与正常工作之间的桥梁。',
      value: (s, sim) => `当前链路 ${sim.link.ports.RC.state}`,
    },
    dmap: {
      title: 'D → L 映射',
      kind: '映射',
      io: 'D 状态 → L 状态（推导）',
      formula: [
        'D0 → L0 / L0s / L0p / L1',
        'D1 / D2 → L1',
        'D3hot → L1 / L2/L3 Ready（≠ L3）',
        'D3cold → L2 / L3（LTSSM 断电）',
      ],
      meaning: '映射只是“软件策略 → 链路硬件状态”的推导关系，不是状态等价：D0 可在 L0 / L0s / L1 / L0p；D3hot 不等于 L3，L3 时 LTSSM 已断电。',
      value: (s, sim) => `${sim.pm.dstate} → ${sim.link.ports.RC.state}`,
    },
    lwake: {
      title: 'L → 唤醒源',
      kind: '映射',
      io: 'L 状态 → 唤醒机制',
      formula: ['L0s → FTS', 'L1.0–L1.2 → CLKREQ#', 'L2 / L3 → Beacon / WAKE#'],
      meaning: '链路越深，唤醒所需的外部配合越多：L0s 只需 FTS，L1 需要时钟恢复，L2 需要平台恢复主电源并重新训练。',
      value: (s, sim) => sim.link.ports.RC.state,
    },
  },
  ras: {
    detect: {
      title: '检测 · PHY / DL / TL',
      kind: '环节',
      io: '线路 / TLP → 错误指示',
      formula: [
        'PHY：编码违例 / Disparity / Lane 失步 → 重训',
        'DL：LCRC + 序列号 → NAK / Replay',
        'TL：ECRC、Poisoned TLP、Completion Timeout → 错误状态位',
      ],
      meaning: '错误在最靠近发生点的层次被发现：能被重传或纠正的留在低层处理，只有无法纠正的才逐层上报，避免把可自愈错误升级成 Fatal。',
      value: (s, sim) => {
        const a = sim.aer.snapshot();
        return `AER 纠正 ${a.correctable} · Non-Fatal ${a.nonfatal} · Fatal ${a.fatal}`;
      },
    },
    severity: {
      title: '分级 · AER Severity',
      kind: '判定',
      io: '错误类型 → Correctable / Non-Fatal / Fatal',
      formula: [
        'Correctable Error Status → ERR_COR',
        'Uncorrectable Error Severity → ERR_NONFATAL / ERR_FATAL',
        'Severity 可由软件按位配置',
      ],
      meaning: '分级决定后续动作：可纠正的错误只计数，Non-Fatal 交给驱动恢复，Fatal 才允许复位链路。同一错误在不同策略下可以被划到不同级别。',
      value: (s, sim) => {
        const a = sim.aer.snapshot();
        if (a.fatal > 0) return '当前出现过 Fatal';
        if (a.nonfatal > 0) return '当前出现过 Non-Fatal';
        return a.correctable > 0 ? '仅 Correctable' : '无错误';
      },
    },
    report: {
      title: '上报 · ERR_* Message / AER 日志',
      kind: '机制',
      io: 'EP / 端口 → RC → 系统',
      formula: [
        'ERR_COR / ERR_NONFATAL / ERR_FATAL Message（带内，路由到 RC）',
        'AER Header Log + Source ID 定位出错 TLP',
        'Root Complex Event Collector 汇总',
        'RC 把错误 Message 转为主机中断（模型记为 MSI Vector 0）',
      ],
      meaning: '上报只负责把“发生了什么、发生在谁身上”告诉系统，不改变链路状态。错误 Message 本身不是 MSI：它由 EP 发出、路由到 RC，RC 再转成主机中断交给 AER 处理程序；是否复位由软件策略决定。',
      value: (s, sim) => `日志 ${sim.aer.snapshot().log.length} 条`,
    },
    contain: {
      title: '隔离 · DPC / Egress Control',
      kind: '机制',
      io: '下游端口 → 阻塞链路',
      formula: [
        '不可纠正错误 → DPC Triggered',
        'Egress Control：阻止下游 TLP 继续下泄',
        'RP PIO：为未转发请求生成 UR Completion',
      ],
      meaning: 'DPC 的价值是把故障限制在端口以下：错误 TLP 不再进入上游，主机与其它设备继续工作；它本身不修复错误，只创造可恢复的边界。',
      value: (s, sim) => {
        const d = sim.dpc.snapshot();
        return `${d.state}${d.reason ? ` · ${d.reason}` : ''} · 丢弃 ${d.blocked} · UR ${d.urCompletions}`;
      },
    },
    recover: {
      title: '恢复 · FLR / Hot Reset / 热插拔',
      kind: '动作',
      io: '软件 / 平台 → 设备或链路',
      formula: [
        'FLR：仅复位单个 Function',
        'Hot Reset / SBR：复位链路或总线，重新训练',
        'Hot-Plug：重新上电 + 枚举（最彻底）',
      ],
      meaning: '恢复动作按代价递增选择：先尝试功能级复位，失败再链路级复位，仍不可用才换卡。动作越重，t_reset 与 t_retrain 越大。',
      value: (s, sim) => `DPC ${sim.dpc.snapshot().state} · 链路 ${sim.link.ports.RC.state}`,
    },
  },
  doe: {
    'doe-sw': {
      title: '系统固件 / 软件 · DOE 发起者',
      kind: '软件',
      io: '配置空间 → DOE 邮箱',
      formula: [
        'CfgWr：每次写 1 DW 到 Write Data Mailbox',
        'CfgWr：写 Control.Go = 1 启动',
        'CfgRd：每次读 1 DW 从 Read Data Mailbox',
      ],
      meaning: 'DOE 完全由配置请求驱动，没有自己的 TLP 类型；因此只能在配置空间可访问之后使用，也无法在 Function 之间直接 P2P。',
      value: '逐 DW、全字节使能',
    },
    'doe-cfg': {
      title: '配置请求通路',
      kind: '通路',
      io: '软件 ↔ Function 配置空间',
      formula: ['CfgWr / CfgRd 均为 Non-Posted', '每次完成对应一个 DW 的搬运'],
      meaning: '每次邮箱访问都要等 Completion，所以 DOE 的往返延迟远高于突发 TLP；它适合小数据对象与管理命令，不适合大数据搬运。',
      value: '1 DW / 次',
    },
    'doe-regs': {
      title: 'DOE 扩展能力寄存器块',
      kind: '寄存器',
      io: '配置空间 +00h … +14h',
      formula: [
        '+00h Capability Header / +04h Capabilities',
        '+08h Control：Go、Abort、Interrupt Enable',
        '+0Ch Status：Busy、Data Object Ready、Error',
        '+10h Write Data Mailbox / +14h Read Data Mailbox',
      ],
      meaning: '邮箱是单缓冲：写侧与读侧各一个 32-bit 窗口，靠 Go / Busy / Ready 三个握手位串行化整个数据对象。',
      value: '24 B · 6 个寄存器',
    },
    'doe-object': {
      title: '数据对象（Data Object）',
      kind: '数据',
      io: '软件 → DOE 实例',
      formula: [
        'DW0：Vendor ID [15:0] + Data Object Type [23:16]',
        'DW1：Length [17:0] + Connection ID [29:18]',
        '长度 2 DW … 2^18 DW；0001h 非法',
      ],
      meaning: '类型由 Vendor ID + Type 两级命名；长度不符时整个对象被静默丢弃，过长则只处理期望部分。',
      value: '2 DW 起',
    },
    'doe-engine': {
      title: 'DOE 实例 · 解析与分发',
      kind: '硬件',
      io: '数据对象 → 特性实现',
      formula: [
        '检查 Busy、接收完整对象、置 Busy=1',
        '解析 DW0 / DW1，按 Type 交给特性',
        '1 s 内完成：Ready=1；否则 Error=1',
      ],
      meaning: '一个 Function 可以有多个 DOE 实例；同一实例同一时间只处理一个数据对象，多个 feature 必须由软件串行化。',
      value: '1 s 完成时限',
    },
    'doe-feature': {
      title: 'DOE 特性',
      kind: '能力',
      io: '数据对象 → 具体功能',
      formula: [
        'Discovery（00h）：必须实现，枚举类型',
        'CMA-SPDM（01h / 02h）：认证与安全会话',
        'IDE_KM：经安全会话编程 IDE 密钥',
        'Async Message（05h）：设备主动上报',
      ],
      meaning: 'DOE 本身只是传输层；真正做什么由特性定义。Discovery 让软件在不预先知道实现的情况下枚举其余类型。',
      value: 'Discovery 必选',
    },
    'doe-io': {
      title: 'DOE → Function 内部',
      kind: '通路',
      io: '数据对象 → 度量 / 密钥 / 配置',
      formula: ['数据对象由 Function 内部逻辑消费', '结果通过同一邮箱返回'],
      meaning: '特性实现可以访问设备内部的度量、密钥库或配置；DOE 不规定内部实现，只规定邮箱与数据对象格式。',
      value: '实现相关',
    },
    'doe-consumer': {
      title: 'Function 内部 · 特性实现',
      kind: '硬件',
      io: 'DOE 数据对象 ↔ 设备内部',
      formula: ['认证与度量结果', '密钥写入 / 状态查询', '设备配置与调试接口'],
      meaning: 'DOE 提供标准化入口，但具体能力与安全边界由设备实现；规范只要求 Discovery 可用。',
      value: '由特性定义',
    },
  },
  ide: {
    'ide-plain': {
      title: 'TL 明文 TLP',
      kind: '信号',
      io: 'TL → IDE 引擎',
      formula: ['A = IDE Prefix / OHC-C ‖ Header', 'P = TLP Data Payload'],
      meaning: '进入 IDE 引擎前是普通 TLP；IDE 把 Header 当作附加认证数据（不加密），只加密数据载荷。',
      value: 'A / P 分离',
    },
    'ide-in': {
      title: 'TLP 进入 IDE 引擎',
      kind: '通路',
      io: 'TL → IDE TX',
      formula: ['按 Stream 关联规则选择 TLP', 'Link IDE：除 Selective 外的全部 TLP', 'Selective IDE：按 Stream_ID 等规则选定'],
      meaning: '先判定 TLP 属于哪条流、哪个子流，再决定使用哪套密钥；不属于任何流的 TLP 走普通路径。',
      value: '按流关联',
    },
    'ide-gcm': {
      title: 'IDE TX · AES-GCM',
      kind: '运算',
      io: 'A / P → C + MAC',
      formula: [
        'C = GCTR_K(IV, P)',
        'MAC = GHASH_H(A, C) ⊕ E_K(J0)',
        'MAC 长度固定 96 b',
      ],
      meaning: 'AES-GCM 同时提供机密性与完整性：载荷被加密，头部与密文一起被认证；任何一位改动都会让 MAC 不匹配。',
      value: 'AES-GCM · 96 b MAC',
    },
    'ide-enc': {
      title: '加密输出',
      kind: '信号',
      io: '明文 P → 密文 C',
      formula: ['|C| = |P|（CTR 模式不改变长度）', 'MAC 附在 TLP 上，计入 Header Credit'],
      meaning: '密文与明文等长；额外开销只有前缀、MAC 与可选 PCRC。MAC 不是数据载荷，流控上按 Header Credit 计算。',
      value: '长度不变',
    },
    'ide-wire': {
      title: '线上 IDE TLP',
      kind: '信号',
      io: 'IDE TX → 链路',
      formula: [
        'NFM：IDE Prefix（1 DW）+ Header + C + MAC',
        'FM：OHC-C + Header + C + Trailer（MAC / PCRC）',
      ],
      meaning: '接收端靠前缀 / OHC-C 识别流与子流；同一对 Partner 端口必须同为 NFM 或同为 FM，否则按 Misrouted IDE TLP 处理。',
      value: '4 B + 12 B',
    },
    'ide-link': {
      title: 'IDE 流标识与密钥选择',
      kind: '机制',
      io: '前缀 / OHC-C → 密钥库',
      formula: ['Stream_ID[7:0] + Sub-Stream[2:0]', 'K 位选择 K0 / K1 密钥集'],
      meaning: 'Stream ID 决定用哪条流的密钥，Sub-Stream 决定具体子流，K 位支持不中断业务地切换密钥。',
      value: 'Stream + 子流 + K 位',
    },
    'ide-link2': {
      title: '物理链路 · 威胁模型',
      kind: '环境',
      io: '两个 IDE 端点之间',
      formula: [
        '可被窃听：分析仪 / 中间板 / 流氓 Retimer',
        '可被篡改：增删 TLP、改内容、重排',
        '可被替换：伪装成已认证设备',
      ],
      meaning: 'IDE 假设链路可被物理攻击，因此必须同时保证机密性、完整性与重放保护；认证后的密钥让伪装设备无法生成合法 IDE TLP。',
      value: '链路是攻击面',
    },
    'ide-rx': {
      title: 'IDE RX · 校验与解密',
      kind: '运算',
      io: 'C / MAC → 明文 TLP',
      formula: ['重算 GHASH 并比较 MAC', 'MAC 一致 → 解密并交付', 'MAC 不符 → 丢弃 + IDE Check Failed'],
      meaning: '接收端先认证再解密，绝不把未通过校验的数据交给上层；PCRC 再额外检查加解密逻辑是否出错。',
      value: '先验后解',
    },
    'ide-ctrl': {
      title: '系统固件 / 软件 · 中央权威',
      kind: '软件',
      io: '配置寄存器 + 密钥编程',
      formula: [
        '配置 IDE Extended Capability（ID 0030h）',
        '选择算法、PCRC、聚合、TC 与 Stream ID',
        '触发两端 IDE_KM，最后置 Stream Enable',
      ],
      meaning: '系统软件是密钥与配置的唯一来源，必须保证密钥只经安全会话传输；平台信任策略本身不在 IDE 规范范围内。',
      value: '配置 + 密钥',
    },
    'ide-spdm': {
      title: 'SPDM 安全会话',
      kind: '协议',
      io: 'Requester ↔ Responder',
      formula: ['GET_VERSION / CAPABILITIES / ALGORITHMS', '证书 / 度量 / KEY_EXCHANGE / FINISH', '之后的消息在安全会话内传递'],
      meaning: '先认证对端身份并建立加密会话，后续 IDE_KM 才可信；没有这一步，密钥可能被中间人替换。',
      value: '认证 + 加密',
    },
    'ide-spdm2': {
      title: 'DOE + CMA-SPDM',
      kind: '传输',
      io: 'DOE 数据对象 01h / 02h',
      formula: ['01h：CMA-SPDM（明文会话建立）', '02h：Secured CMA-SPDM（安全会话）', '也可经 MCTP / SMBus 传输'],
      meaning: 'DOE 是 IDE 密钥管理最常见的带内传输；RC 直连 EP 时，主机通过 DOE 与 EP 的上游端口完成 SPDM 与 IDE_KM。',
      value: '01h / 02h',
    },
    'ide-km': {
      title: 'IDE_KM 协议',
      kind: '协议',
      io: 'Requester → Responder',
      formula: [
        'QUERY / QUERY_RESP：按 PortIndex 查询能力',
        'KEY_PROG / KP_ACK：256 b Key + 64 b IFV，每条流 6 次',
        'K_SET_GO / K_SET_STOP / K_GOSTOP_ACK：启停 Key Set',
      ],
      meaning: 'IDE_KM 基于 SPDM VENDOR_DEFINED 消息，本身必须放在 Secured-SPDM 中；未受保护的请求必须丢弃且不得响应。',
      value: '256 b × 6 把 / 流',
    },
    'ide-km2': {
      title: 'IDE_KM 数据对象',
      kind: '协议',
      io: '软件 ↔ Partner 端口',
      formula: [
        'DW0：Protocol ID = 00h，Object ID = 00h–06h',
        'KEY_PROG：PortIndex + Stream ID + 子流 + RxTxB + Key Set',
        'K_SET_GO 后 10 ms 内生效；KP_ACK ≤1 s',
      ],
      meaning: '两个 key set 支持热切换：先编程备用 bank，再切 K 位，最后停旧 bank，全程不打断业务。',
      value: 'K0 / K1 双 bank',
    },
    'ide-keys': {
      title: '密钥库',
      kind: '存储',
      io: 'IDE_KM → IDE 引擎',
      formula: [
        '每把密钥 256 b',
        '3 个子流 × Rx / Tx = 6 把 / 流',
        '收发、子流之间不得复用密钥',
      ],
      meaning: '密钥只能存在于受保护存储中，不能出现在调试寄存器或明文缓冲区；旧 bank 在切换后必须标记无效。',
      value: '256 b × 6',
    },
    'ide-keys2': {
      title: '密钥 bank 与 K 位',
      kind: '机制',
      io: 'K 位 → 密钥 bank',
      formula: ['K=0 → bank 0；K=1 → bank 1', '切换后旧 bank 立即失效', '各子流切换互不影响'],
      meaning: 'K 位是数据平面上的换钥信号，不需要停止流；接收端看到 K 位翻转就切换 bank，直到软件重新编程旧 bank。',
      value: '热切换',
    },
    'ide-prefix': {
      title: 'IDE Prefix / OHC-C',
      kind: '字段',
      io: '标识流与密钥',
      formula: [
        'Byte 0：Fmt = 1001b，Type = 0010b',
        'Byte 1：PR_Sent_Counter；Byte 2：Stream_ID',
        'Byte 3[7:4]：Sub-Stream；[3]P [2]M [1]K [0]T',
      ],
      meaning: '这是接收端识别 IDE TLP 的唯一入口；NFM 用 1 DW 前缀，FM 把这些字段放进 OHC-C，MAC / PCRC 是否存在由 TS 字段指示。',
      value: '1 DW = 4 B',
    },
    'ide-header': {
      title: 'Header · 附加认证数据（A）',
      kind: '字段',
      io: 'Header → GHASH',
      formula: ['Header 参与 MAC 计算，但不加密', '路由字段保持明文，便于 Switch 转发'],
      meaning: '头部不加密是为了让中间端口仍能路由；机密性由载荷加密提供，完整性由 MAC 覆盖头部与载荷。',
      value: '认证不加密',
    },
    'ide-payload': {
      title: 'Data Payload · 明文 P → 密文 C',
      kind: '字段',
      io: 'P → C',
      formula: ['C = GCTR_K(IV, P)', 'PCRC 可选择随 P 一起加密'],
      meaning: '载荷是唯一被加密的部分；没有载荷的 TLP（如纯读请求）只受 MAC 保护。',
      value: 'CTR 加密',
    },
    'ide-mac': {
      title: 'MAC · 96 b 认证标签',
      kind: '字段',
      io: 'A + C → MAC',
      formula: ['MAC = GHASH_H(A, C) ⊕ E_K(J0)', '固定 96 b = 12 B', '流控按 Header Credit 计'],
      meaning: 'MAC 覆盖前缀 / OHC-C、Header、端到端前缀与密文；聚合时多个 TLP 共用一个 MAC，按聚合单元计算。',
      value: '12 B',
    },
    'ide-out': {
      title: '输出到对端',
      kind: '通路',
      io: 'C + MAC → RX 引擎',
      formula: ['DL 先做 LCRC / 重传，再交给 IDE 校验', 'IDE 校验失败不重传，直接丢弃并报错'],
      meaning: 'IDE 复用 DL 的可靠传输，但 MAC 失败不是链路错误，重传也无法修复，因此按安全错误处理。',
      value: '先 DL 后 IDE',
    },
  },
  tdisp: {
    'tdisp-tvm': {
      title: 'TVM · TEE 虚拟机',
      kind: '软件',
      io: 'TVM 数据 ↔ TDI',
      formula: ['TDI 分配给 TVM 后由 TVM 独占', 'T=1 的 TLP 属于该 TVM', '只有 RUN 才能访问 TDI'],
      meaning: 'TVM 不信任 VMM 与 PF，只信任 TSM 与设备 DSM 提供的安全通道；机密数据只能在 RUN 状态放入 TDI。',
      value: 'TDI 拥有者',
    },
    'tdisp-tvm2': {
      title: '第二个 TVM',
      kind: '软件',
      io: '各自的 TDI ↔ 各自的 IDE 流',
      formula: ['不同 TVM 使用不同 TDI', '同一对端口可共享一条 IDE 流', 'DSM 保证 TDI 之间隔离'],
      meaning: '多个 TVM 可以同时使用同一设备的不同 TDI；彼此的数据靠 T 位、地址检查与设备内部隔离区分，而不是靠多条 IDE 流。',
      value: '独立 TDI',
    },
    'tdisp-legacy': {
      title: 'Legacy VM',
      kind: '软件',
      io: '普通 MMIO / DMA',
      formula: ['隐式信任 VMM', 'TLP 的 T 位为 0', '可共用 IDE 流但不能访问 TVM 机密数据'],
      meaning: 'Legacy VM 与 TVM 可以共存；绑定给 TDISP 的 IDE 流也允许承载非 TDISP TLP，但 DSM 必须阻止它们访问 TVM 数据。',
      value: 'T=0 流量',
    },
    'tdisp-vmm': {
      title: 'VMM · 资源管理',
      kind: '软件',
      io: '配置空间 / PF 接口 → TDI',
      formula: ['锁定前配置 BAR、队列、地址映射', '锁定后不得影响 TDI 安全属性', '通过 PF 驱动管理设备'],
      meaning: 'VMM 与 PF 负责资源管理，但不在 TVM 的 TCB 内；TDISP 要求设备在锁定后检测并拒绝它们的安全相关改动。',
      value: '不在 TVM 的 TCB',
    },
    'tdisp-tsm': {
      title: 'TSM · 主机侧信任代理',
      kind: '软件',
      io: 'TVM ↔ DSM',
      formula: [
        '认证设备并建立 SPDM 安全会话',
        '发起 LOCK / REPORT / START / STOP',
        '绑定 IDE 流并维护 TDI 状态',
      ],
      meaning: 'TSM 代表 TVM 执行 TDISP；它必须保证请求发生在安全会话内，并把 nonce 与 IDE Stream ID 一并绑定到 TDI。',
      value: 'TDISP 发起方',
    },
    'tdisp-mem': {
      title: 'TEE memory',
      kind: '存储',
      io: 'TVM 机密数据',
      formula: ['必须具备机密性机制', '可选提供完整性', 'HPA 由 TA 转换后访问'],
      meaning: 'TEE 内存是 TVM 机密数据的存放处；IDE 只保护链路，内存本身的加密 / 完整性由平台机制保证。',
      value: '机密性必需',
    },
    'tdisp-mem2': {
      title: 'Non-TEE memory',
      kind: '存储',
      io: '可共享数据',
      formula: ['不假定有机密性机制', '对应 IS_NON_TEE_MEM=1 的 MMIO 范围'],
      meaning: '非 TEE 内存可以与非 TVM 实体共享；只有显式标记为 IS_NON_TEE_MEM 的范围才允许 T=0 访问。',
      value: '可共享',
    },
    'tdisp-ta': {
      title: 'TA / IOMMU · 地址转换',
      kind: '硬件',
      io: 'HPA → TDI / 内存',
      formula: ['MMIO 请求按 HPA 路由到 TDI', '维护 IOMMU 翻译与访问控制', '错误路由按攻击处理'],
      meaning: 'TA 把 TVM 的物理地址映射到正确的 TDI 与内存；它和 TSM 一起保证 TLP 不会因为路由错误而绕过访问检查。',
      value: 'HPA 路由',
    },
    'tdisp-pf': {
      title: 'PF · 管理接口',
      kind: '硬件',
      io: 'VMM → TDI 配置',
      formula: ['锁定前可配置 TDI', '锁定后改动被视为安全违规', '不得访问其它 TDI 的机密数据'],
      meaning: 'PF 是资源管理入口，但不是信任根；设备必须把它与 TDI 的机密数据隔离，防止 PF 越权访问。',
      value: '锁定后受限',
    },
    'tdisp-dsm': {
      title: 'DSM · 设备侧信任代理',
      kind: '硬件',
      io: 'TDISP 消息 → TDI',
      formula: [
        '校验消息来自安全会话',
        '执行 LOCK / START / STOP 并维护状态',
        '跟踪配置变化，违规则转 ERROR',
      ],
      meaning: 'DSM 是设备内的安全执行点；它必须独立于 PF，拒绝未受安全保护或状态非法的请求。',
      value: 'TDISP 执行方',
    },
    'tdisp-tdi': {
      title: 'TDI · TEE 设备接口',
      kind: '接口',
      io: '状态机 + T 位',
      formula: ['CONFIG_UNLOCKED → CONFIG_LOCKED → RUN', '任意状态 → ERROR → CONFIG_UNLOCKED', '每个 TDI 有唯一 INTERFACE_ID'],
      meaning: 'TDI 可以是整个设备、非 IOV Function、PF（含下属 VF）或单个 VF；每个 TDI 有独立状态机与绑定 IDE 流。',
      value: '独立状态机',
    },
    'tdisp-tdi2': {
      title: 'TDI · 独立安全域',
      kind: '接口',
      io: 'TVM ↔ 设备资源',
      formula: ['每个 TDI 单独锁定 / 启动 / 停止', 'DSM 只允许有效 TDI 被寻址'],
      meaning: '同一设备内的多个 TDI 可以分别分配给不同 TVM；DSM 必须保证一个 TDI 的操作不会影响另一个 TDI 的安全状态。',
      value: '可多实例',
    },
    'tdisp-tdi3': {
      title: 'TDI · INTERFACE_ID',
      kind: '接口',
      io: 'FUNCTION_ID + Reserved',
      formula: ['FUNCTION_ID：RID[15:0]、Segment[23:16]、RSV[24]', 'Bus / Segment 在 CONFIG_LOCKED / RUN 不得改变'],
      meaning: 'INTERFACE_ID 是 TSM 与 DSM 消息中定位 TDI 的唯一标识；RID 变化会让 TDI 进入 ERROR。',
      value: '12 B',
    },
    'tdisp-atc': {
      title: 'ATC · ATS 翻译缓存',
      kind: '硬件',
      io: 'TDI ↔ TA',
      formula: ['ATS 能力需在设备上使能', 'LOCK / STOP 时失效该 TDI 的翻译', 'P2P 需要 ATS 已启用'],
      meaning: '设备缓存地址翻译以减少往返；锁定与停止时必须让该 TDI 的旧翻译失效，避免继续访问已撤销的映射。',
      value: 'ATS 缓存',
    },
    'tdisp-cert': {
      title: '设备证书与私钥',
      kind: '安全',
      io: 'SPDM 认证 → TSM / TVM',
      formula: ['ModelCert：型号级证书', 'per-part DevPrivKey：每颗芯片独立私钥', 'DevCert：设备证书与度量'],
      meaning: 'TSM 用证书链验证设备身份与固件度量；per-part 私钥让设备无法被另一颗芯片伪装替代。',
      value: '身份与度量',
    },
    'tdisp-statechip': {
      title: 'TDI 的 TDISP 状态',
      kind: '状态',
      io: '每个 TDI 一个实例',
      formula: ['0 = CONFIG_UNLOCKED', '1 = CONFIG_LOCKED', '2 = RUN', '3 = ERROR'],
      meaning: 'DEVICE_INTERFACE_STATE 用 1 B 返回该值，所有其它编码保留；TSM 可在任意状态查询。',
      value: '4 个状态',
    },
    'tdisp-msg': {
      title: 'TSM ↔ DSM 安全消息',
      kind: '通路',
      io: 'Secured-SPDM over DOE',
      formula: [
        'SPDM VENDOR_DEFINED_REQUEST / RESPONSE',
        'Application Data 用 AES-256-GCM 保护',
        '未安全传输的消息丢弃且不响应',
      ],
      meaning: 'TDISP 消息复用 DOE 的 SPDM 通道；安全性来自 Secured-SPDM 会话，而不是 TDISP 自己重新造一套加密。',
      value: 'DOE 01h / 02h',
    },
    'tdisp-data': {
      title: 'TVM 数据通路',
      kind: '通路',
      io: 'TVM 内存 ↔ TDI 资源',
      formula: [
        'T=1 的 TLP 只能走绑定到该 TDI 的 IDE 流',
        '内存读 / 写仅 RUN 状态允许',
        '绑定的 IDE 流 Insecure → TDI 转 ERROR',
      ],
      meaning: 'T 位解决“这是谁的 TLP”，IDE 解决“链路上是否机密完整”；两者绑定后，VMM 无法把别的流量混进 TVM 的信任域。',
      value: 'IDE + T 位',
    },
    'tdisp-lock': {
      title: 'LOCK_INTERFACE_REQUEST（83h）',
      kind: '消息',
      io: 'CONFIG_UNLOCKED → CONFIG_LOCKED',
      formula: [
        'FLAGS：NO_FW_UPDATE / LOCK_MSIX / BIND_P2P / ALL_REQUEST_REDIRECT',
        'Stream ID（default stream）+ MMIO_REPORTING_OFFSET',
        '设备生成 32 B nonce 并在响应中返回',
      ],
      meaning: '锁定是信任建立的起点：此后任何影响 TDI 安全的配置改动都会让 TDI 进入 ERROR。默认流必须是 TC0，密钥必须由同一 SPDM 会话编程。',
      value: '仅 CONFIG_UNLOCKED 合法',
    },
    'tdisp-start': {
      title: 'START_INTERFACE_REQUEST（86h）',
      kind: '消息',
      io: 'CONFIG_LOCKED → RUN',
      formula: [
        '携带 LOCK 阶段生成的 32 B nonce',
        '校验通过后进入 RUN 并销毁 nonce',
        '失败返回 INVALID_NONCE / INVALID_INTERFACE_STATE',
      ],
      meaning: 'nonce 校验保证 LOCK 与 START 发生在同一个 SPDM 安全会话内，防止中间人拼接两次合法交互。',
      value: '仅 CONFIG_LOCKED 合法',
    },
  },
  cxs: {
    'cxs-rnf': {
      title: 'CPU / RN-F',
      kind: '硬件',
      io: 'CHI 请求节点',
      formula: [
        '发起 ReadShared / ReadUnique / WriteBack',
        '通过 CHI REQ 通道进入 CMN',
        'CXL.cache 场景由 DCOH 代理设备侧一致性',
      ],
      meaning: 'RN-F 是完全一致的请求节点；它不知道请求会走本地 DDR 还是跨芯片 CXL，路由由 HN-F 决定。',
      value: 'CHI RN-F',
    },
    'cxs-mesh': {
      title: 'CMN Mesh',
      kind: '硬件',
      io: 'CHI 路由',
      formula: ['在 RN-F / HN-F / SN-F 之间路由 CHI 消息', '挂接 CXS 与 CXL 控制器', '可选 SLC 作为系统级缓存'],
      meaning: '一致性网格是 SoC 内的交换网络；CXS 只是它通往外部 CXL 控制器的一个出口。',
      value: 'CHI 网格',
    },
    'cxs-hnf': {
      title: 'HN-F · Home Node',
      kind: '硬件',
      io: '一致性排序点',
      formula: ['持有 Snoop Filter / 目录', '决定本地命中、snoop 还是访问内存', '生成跨芯片 CXL.mem 请求'],
      meaning: 'HN-F 是每个地址的一致性权威；跨芯片请求必须先到 HN-F，不能由 RN-F 直接发给对端。',
      value: 'PoC / PoS',
    },
    'cxs-snf': {
      title: 'SN-F · 内存节点',
      kind: '硬件',
      io: 'DDR 访问',
      formula: ['接收 HN-F 的读写请求', '访问本地 DDR 并返回数据', '支持 interleave 与 QoS'],
      meaning: 'SN-F 是本地内存的从节点；对端通过 CXL.mem 访问时，最终也落到 SN-F。',
      value: '内存从节点',
    },
    'cxs-cxs': {
      title: 'CXS · AMBA 流式接口',
      kind: '协议',
      io: 'CHI ↔ CXL 控制器',
      formula: [
        '带信用、非阻塞的点对点流式接口',
        '宽接口，可合并多个包到一次传输',
        'Issue B 支持多条协议流（multi-stream）',
      ],
      meaning: 'CXS 只负责可靠搬运 CXL 包与流控，不定义 cache 行状态；一致性语义仍由 CHI 与 HN-F 决定。',
      value: '信用 / 多流',
    },
    'cxs-ctrl': {
      title: 'CXL Controller',
      kind: '硬件',
      io: 'CXS ↔ PCIe PHY',
      formula: [
        'CXL.io：枚举、配置、DVSEC',
        'CXL.cache：设备缓存主机内存，DCOH 代理',
        'CXL.mem：HDM Decoder 映射对端内存',
      ],
      meaning: '控制器把 CXS 上的 CHI 侧请求翻译成 CXL 包；CXL.io 与数据面解耦，枚举完成后才启用 cache / mem。',
      value: '三协议复用',
    },
    'cxs-phy': {
      title: 'PCIe / CXL PHY · x16 SerDes',
      kind: '硬件',
      io: 'CXL 控制器 ↔ 差分对',
      formula: [
        'PCS + PMA：lane 按 4 lane 一组绑定，x16 = 4 个 x4 macro，x8 = 2 个，x4 = 1 个',
        'PLL：共享经 REF CLK 的 MPLL，per-lane RPLL 也可由独立源提供',
        '速率：Gen5 32 GT/s、Gen6 64 GT/s（PAM4），编码 128b/130b 或 Flit',
      ],
      meaning: 'PHY 只负责把控制器交来的符号可靠地送过封装与板级走线；它不理解 CXL 包，链路建不起来时上层只能看到「设备不出现」。',
      value: 'lane 按 4 lane 分组',
    },
    'cxs-link': {
      title: '芯片间链路 · 差分对 / AC 耦合',
      kind: '电气',
      io: 'PHY A ↔ PHY B',
      formula: [
        '每 lane 2 对差分线（TX / RX 各一对），x16 共 32 对、x8 共 16 对',
        'TX 侧串 AC 耦合电容隔直，两侧共模与供电域独立',
        '可选 Retimer 重建信号，对 LTSSM 透明但多一跳延迟',
      ],
      meaning: '芯片间互连的物理前提：走线损耗、AC 耦合、连接器与过孔都要在通道预算内；否则 LTSSM 会停在 Polling 或降宽降速。',
      value: '差分对 + AC 耦合',
    },
    'cxs-ltssm': {
      title: 'LTSSM · 链路训练',
      kind: '协议',
      io: 'PHY ↔ 对端 PHY',
      formula: [
        'Detect → Polling → Configuration → L0（异常回 Recovery）',
        'Polling：TS1 / TS2 完成 bit lock、symbol lock、lane 极性纠正',
        'Configuration：协商 link number、lane 数、速率，训练 TX / RX EQ',
      ],
      meaning: '链路训练是速率与宽度的协商过程：先按支持的速率建链，失败就降速 / 降宽重试；进入 L0 之前不能发任何 TLP，CXL 层协商必须等它完成。',
      value: 'Detect → L0',
    },
    'cxs-ddr': {
      title: '本地 DDR',
      kind: '硬件',
      io: '内存访问',
      formula: ['经 SN-F 访问', '可被本地 HN-F 或对端 CXL.mem 访问', 'HDM Decoder 决定远端可见范围'],
      meaning: '芯片间共享内存的最终落点；哪些地址暴露给对端由 HDM Decoder 与平台策略决定。',
      value: '共享内存',
    },
  },
  n2mc: {
    'n2mc-rnf': {
      title: 'N2 Cluster · RN-F',
      kind: '硬件',
      io: 'CHI 请求节点',
      formula: [
        '每颗 chip 的 N2 核经 CMN-700 mesh 组成 RN-F 集群',
        'RN-F 完全一致，cache 行状态由地址对应的 HN-F 维护',
        '支持 DVM 维护操作（TLB / ASID 同步）',
      ],
      meaning: '核不知道自己访问的数据在对端 chip 还是本地 DDR：地址决定 Home，Home 再决定 snoop 是否跨片。',
      value: 'RN-F · 多核集群',
    },
    'n2mc-mesh': {
      title: 'CMN-700 Mesh',
      kind: '硬件',
      io: 'CHI 交换与路由',
      formula: [
        '连接 RN-F / HN-F / SN-F / SLC 与 CML 端口',
        '按 NodeID 路由；multi-chip 时 NodeID 含 chip ID',
        '同一套 CHI 规则既服务片内也服务跨片请求',
      ],
      meaning: 'mesh 是一致性域的载体：multi-chip 模式下两个 mesh 被视为一个逻辑 mesh，所以跨片请求不需要额外协议转换。',
      value: 'CHI 网格',
    },
    'n2mc-hnf': {
      title: 'HN-F + SLC · Home Node',
      kind: '硬件',
      io: '一致性排序点',
      formula: [
        '地址交织后负责固定的一段物理地址',
        'Snoop Filter 记录本地与远端（另一颗 chip）副本',
        'SLC 可充当 Home，命中时不必出片',
      ],
      meaning: '「每个地址只有一个 Home」是多芯片一致性的根：所有读写、snoop、写回都被同一个 HN-F 串行化。',
      value: 'Home / PoC',
    },
    'n2mc-snf': {
      title: 'SN-F / 本地 DDR',
      kind: '硬件',
      io: '内存访问',
      formula: ['接收 Home 的读写请求，访问本地 DDR', '远端请求也落到本 chip 的 SN-F', '受本地 DDR 带宽与 CML 带宽双重约束'],
      meaning: '每颗 chip 的 DDR 只由本片 SN-F 访问；对端要来取数据，必须经 Home 与 CML。',
      value: '本地内存',
    },
    'n2mc-d2d': {
      title: 'Die-to-Die PHY · CML 物理层',
      kind: '电气',
      io: 'CML 端口 ↔ 对端 CML 端口',
      formula: [
        '并行 D2D（中介层）或 SerDes（基板 / 线缆），lane 数与速率由封装决定',
        '训练：lane 对齐 / de-skew、bit lock、TX / RX 均衡',
        '参考时钟共源或独立，弹性缓冲吸收 ppm 差',
      ],
      meaning: 'CML 的物理层不属于 CMN-700：协议一致，但 PHY 形态由封装与距离决定。训练完成前 CML 端口必须保持 down，否则跨片 snoop 会超时。',
      value: '并行 / SerDes',
    },
    'n2mc-cml': {
      title: 'CML · Coherent Mesh Link',
      kind: '电气 / 协议',
      io: 'Chip A mesh ↔ Chip B mesh',
      formula: [
        'die-to-die 双向链路，承载 CHI 的 REQ / SNP / RSP / DAT',
        '保持 CHI 排序与 PoC / PoS 语义，不额外引入协议层',
        '带宽与延迟直接决定跨片一致性开销',
      ],
      meaning: 'CML 是一致性的物理基础：不仅搬数据，还搬 snoop 与响应；链路不通就只能回退为非一致分区。',
      value: 'die-to-die',
    },
  },
  tph: {
    'tph-ep': {
      title: 'EP · DMA 引擎',
      kind: '硬件',
      io: '发起带 ST 的请求',
      formula: ['按用途选择 Steering Tag（读、写、双向数据结构）', 'ST 由驱动 / 平台软件在提交 DMA 时指定', '不改变请求语义，只影响数据放置'],
      meaning: 'DMA 引擎是最常见的 TPH 使用方：它知道数据接下来会被谁读，因此能给出有价值的放置提示。',
      value: '请求方',
    },
    'tph-req': {
      title: 'TPH Requester',
      kind: '寄存器',
      io: 'ST 表 ↔ TLP 头部 / 前缀',
      formula: [
        'TPH Requester Capability（0017h）：模式与 ST 表大小',
        'Control：00 关闭 / 01 ST 模式 / 10 Extended 模式',
        'ST 表：每项 16 bit，低 8 bit 为 ST',
      ],
      meaning: 'Requester 负责把软件给的提示变成线上字段；模式必须与对端能力匹配，否则提示会被忽略。',
      value: 'ST 表 + Enable',
    },
    'tph-tlp': {
      title: 'TLP · ST / TPH Prefix',
      kind: '协议',
      io: '请求方 ↔ 接收方',
      formula: [
        'ST 模式：ST 在 Memory Request 头部预留字段',
        'Extended 模式：TPH TLP Prefix 携带 ST',
        '两种模式不能混用；不认识前缀的实现按普通 TLP 处理',
      ],
      meaning: '提示随包走，不需要带外通道；因此 TPH 对链路与交换没有额外影响。',
      value: '提示随包',
    },
    'tph-rc': {
      title: 'RC / Home · 按 ST 放置',
      kind: '硬件',
      io: '选择落点',
      formula: ['按 ST 查自身策略，选择 LLC slice 或直达内存', '提示可被忽略：忽略时等同普通写', '不参与排序与 completion 语义'],
      meaning: '接收方是收益实现方：它不仅要知道 ST，还要有对应的 cache slice 选择逻辑，TPH 才真正生效。',
      value: '落点决策',
    },
    'tph-target': {
      title: 'LLC slice / DRAM',
      kind: '硬件',
      io: '数据落点',
      formula: ['命中目标 slice → 消费者后续读直接命中 LLC', '未命中 / 忽略提示 → 数据落内存', '收益与消费者访问模式强相关'],
      meaning: 'TPH 的价值只在「同一份数据马上被读」时成立；跨 die 或跨 socket 场景收益最明显。',
      value: 'cache slice',
    },
  },
  ptm: {
    'ptm-source': {
      title: 'PTM Time Source',
      kind: '硬件',
      io: '提供 PTM 时基',
      formula: ['通常位于 RC 或上游，作为整条层级的时间基准', '可由本地晶振或外部时源驱动', '时基切换会造成时间戳阶跃'],
      meaning: 'PTM 不规定时基怎么来，只规定怎么把时基传播到下游并测出偏差；时源本身的质量决定最终精度上限。',
      value: '时基',
    },
    'ptm-relay': {
      title: 'Switch · PTM 中继',
      kind: '硬件',
      io: '逐跳测量',
      formula: ['每一跳各自做 Request / Response 测量', '跳数越多，累计误差越大', '不支持 PTM 的 Switch 会截断时间分发'],
      meaning: 'PTM 是逐跳机制而不是端到端透传：中间设备既转发也测量，因此每一跳的对称性都会被累加进误差。',
      value: '逐跳',
    },
    'ptm-requester': {
      title: 'EP · PTM Requester',
      kind: '硬件',
      io: 't1 / t4 采样',
      formula: [
        'offset = ((t2 − t1) + (t3 − t4)) / 2',
        'delay = ((t4 − t1) − (t3 − t2)) / 2',
        '多次采样估计漂移率',
      ],
      meaning: 'Requester 只用自己的本地时钟就能算出与上游 PTM 时钟的偏差，不需要额外布线，这也是 PTM 相对外置时间同步的价值。',
      value: '计算 offset',
    },
    'ptm-gap': {
      title: '缺失 PTM 的环节',
      kind: '约束',
      io: '路径中断',
      formula: ['路径上任一跳不支持 PTM → Requester 建立不了 PTM', '此时只能退回外置时间同步（如 PTP / 独立时码）', '部分实现只报「PTM 不可用」，不影响链路功能'],
      meaning: 'PTM 的前提是整条路径的组件都支持并已使能；这也是平台设计时需要从 RC 到 EP 逐段确认的原因。',
      value: '整条路径要求',
    },
  },
  acel: {
    'acel-ar': {
      title: 'AR / R · inbound 读',
      kind: '协议',
      io: '互连 → 设备',
      formula: [
        'ARSNOOP：ReadNoSnoop(0b0000) / ReadOnce(0b0001)',
        'ARDOMAIN：非共享 / Inner / Outer / System',
        'ARCACHE：Modifiable 表示允许缓存该行',
        'ARLEN 跨 4 KB 边界时拆成多个 burst；ARUSER 携带地址奇偶校验',
      ],
      meaning: 'inbound 读是主机取设备内存：ReadNoSnoop 走非一致路径（快但要求软件维护一致性），ReadOnce 参与一致性域。',
      value: '读请求',
    },
    'acel-aw': {
      title: 'AW / W / B · inbound 写',
      kind: '协议',
      io: '互连 → 设备',
      formula: [
        'AWSNOOP：WriteNoSnoop(000) / WriteUnique(001) / WriteLineUnique(010)',
        'AWATOP[5:0]：原子操作编码，普通写为 0',
        'B 通道回 BRESP；完成状态由 CPL_STAT 决定回 SC / UR / RRS / CA',
      ],
      meaning: '写方向没有 AC 参与：NoSnoop 写不会触发 snoop，设备若有缓存必须由软件在前后做 flush / invalidate；原子写靠 AWATOP 表达。',
      value: '写请求',
    },
    'acel-ac': {
      title: 'AC · snoop 进入设备',
      kind: '协议',
      io: '互连 → 设备',
      formula: [
        'ACADDR 指出被 snoop 的行地址',
        'ACSNOOP：SnpOnce / SnpShared / SnpClean / SnpUnique / SnpCleanInvalid / SnpMakeInvalid 等',
        '子集由设备实现与互连配置共同决定',
      ],
      meaning: 'AC 是 inbound 方向唯一“由别人发起”的通道：设备必须能响应，否则主机的一致性写会拿到过期数据。',
      value: 'snoop 请求',
    },
    'acel-cr': {
      title: 'CR · snoop 响应',
      kind: '协议',
      io: '设备 → 互连',
      formula: [
        'CRRESP[4:0]：Data / PassDirty / Shared / WasUnique 等状态位',
        'Data=1 表示本次 snoop 有数据在 CD 通道返回',
        'CR 必须在 CD 之后完成',
      ],
      meaning: 'CR 是设备对 snoop 的“结论”：行是否还存在、脏数据是否已交出，互连据此更新目录状态。',
      value: 'snoop 应答',
    },
    'acel-cd': {
      title: 'CD · snoop 数据',
      kind: '协议',
      io: '设备 → 互连',
      formula: [
        'CDDATA 携带被 snoop 行的数据',
        'CDLAST 标记最后一个 beat',
        '仅在 CRRESP.Data=1 时有效',
      ],
      meaning: '只有脏行（或被要求回数据）时才用 CD；干净行只回 CR，可以省掉一整次数据传输。',
      value: 'snoop 数据',
    },
  },
  cxsb: {
    'cxsb-mesh': {
      title: 'CMN / CHI Mesh（CXS.B 发送侧）',
      kind: '硬件',
      io: 'CHI ↔ CXS.B',
      formula: [
        'REQ / SNP / RSP / DAT 四类包源',
        '目标由 NodeID 决定，CXS 不做路由',
        '每类通道有独立的 credit 计数',
      ],
      meaning: 'mesh 是路由与一致性决策的地方；CXS.B 只是把已经决定好方向的包搬到控制器，出网前先确认这条通道有 credit。',
      value: 'CHI 源',
    },
    'cxsb-ctrl': {
      title: 'CXL / CCIX 控制器（CXS.B 接收侧）',
      kind: '硬件',
      io: 'CXS.B ↔ 链路',
      formula: [
        '按 protocol ID 把包分到 CXL.io / cache / mem 或 CCIX',
        '完成地址与格式翻译后交给 CXL / PCIe 协议层',
        '译码失败或流未配置 → 包被丢弃 / 报错',
      ],
      meaning: '控制器是 CXS 的终点也是协议翻译点；它不认识 CHI 的一致性语义，只处理 CXL / CCIX 事务。',
      value: '控制器',
    },
    'cxsb-req': {
      title: 'REQ 通道 · 请求',
      kind: '协议',
      io: 'mesh → 控制器',
      formula: [
        'valid / ready 握手，data 可多 beat',
        '字段：protocol ID、源 NodeID、事务类型',
        '发送前消耗 credit，处理完才归还',
      ],
      meaning: '内存读写、配置与消息都走 REQ；包可以合并，多个小请求放在一次宽传输里，减少握手开销。',
      value: '请求',
    },
    'cxsb-snp': {
      title: 'SNP 通道 · 一致性 snoop',
      kind: '协议',
      io: '控制器 → mesh',
      formula: [
        '内容：行地址 + snoop 类型 + 目标 NodeID',
        '设备缓存主机内存时，主机经此通道发 snoop',
        '语义与 CHI SNP 完全一致',
      ],
      meaning: 'SNP 是 CXS 上唯一承载一致性动作的通道；它不产生 snoop，只是把 CXL.cache 侧的 snoop 送进 mesh。',
      value: 'snoop',
    },
    'cxsb-rsp': {
      title: 'RSP 通道 · 响应',
      kind: '协议',
      io: '双向',
      formula: ['响应码 / 状态', '与 REQ、SNP 配对返回'],
      meaning: '响应可能来自设备、snoop 结果或链路错误；它不携带数据，数据走 DAT。',
      value: '响应',
    },
    'cxsb-dat': {
      title: 'DAT 通道 · 数据',
      kind: '协议',
      io: '双向',
      formula: ['data + byte enable + last', '可多 beat，带宽由数据宽度与合并率决定'],
      meaning: '数据通道的利用率取决于包合并与 credit 供给；小包多时合并率高，吞吐才接近理论值。',
      value: '数据',
    },
    'cxsb-credit': {
      title: 'CREDIT 通道 · 流控',
      kind: '协议',
      io: '接收方 → 发送方',
      formula: ['每通道独立 credit', '发送消耗、接收归还', 'credit = 0 时该通道停流'],
      meaning: 'credit 把“发多快”交给接收方决定：接收方缓冲满就不归还，发送方自然停流，不会丢包。',
      value: '流控',
    },
  },
  ccg: {
    'ccg-mesh': {
      title: 'CHI Mesh（Arm CMN 内）',
      kind: '硬件',
      io: 'CHI ↔ CCG',
      formula: ['HN-F 是 Home，负责排序与 snoop', 'RN-F 发起请求', 'SLC / DDR 由本端管理'],
      meaning: 'CCG 不替代 Home：所有跨 CXL 的一致性仍由 HN-F 裁决，CCG 只是把 IO 侧的问题翻译进来。',
      value: 'Home 所在',
    },
    'ccg-chi': {
      title: 'CHI Protocol Bridge',
      kind: '协议',
      io: 'CHI 四通道 ↔ 事务层',
      formula: [
        'CHI REQ / SNP / RSP / DAT ↔ 事务层请求 / 响应',
        '按 protocol ID 区分 CXL.io / cache / mem / CCIX',
        '不做链路层的事：flit / CRC 在 ULL 以下',
      ],
      meaning: 'CCG 的最上层：把 mesh 的 CHI 包解码成事务层能处理的形式，再把回程结果编码回 CHI 通道。',
      value: 'CHI 翻译',
    },
    'ccg-tl': {
      title: 'Transaction Layer · 事务层',
      kind: '硬件',
      io: 'Bridge ↔ ULL',
      formula: [
        '地址翻译 + HDM 窗口判定',
        'DCOH 设备一致性代理（CXL.cache）',
        'CXL.io / cache / mem 分类与排序',
      ],
      meaning: 'CCG 的“大脑”：一致性代理、地址映射与事务分类都在这一层，CCG 不新增一致性点，最终仍由 HN-F 裁决。',
      value: '翻译 / 代理',
    },
    'ccg-ull': {
      title: 'Upper Data Link Layer（ULL）',
      kind: '协议',
      io: 'Transaction Layer ↔ CXS.B',
      formula: [
        'Flit 封装 / 解封装（68B、256B 由协商决定）',
        'CRC 校验与重传缓冲',
        'credit 管理（CCG 一侧）',
      ],
      meaning: 'CCG 侧的链路层：把事务层的结果装进 flit 并保证可靠传输；它与 CXL Controller 里的 LLL 配对，中间是 CXS.B。',
      value: 'CCG 链路层',
    },
    'ccg-cxsb': {
      title: 'AMBA CXS.B Interface',
      kind: '协议',
      io: 'CCG ↔ CXL Controller',
      formula: [
        'REQ / SNP / RSP / DAT 四通道 + credit',
        'protocol ID 区分 CXL.io / cache / mem / CCIX',
        '点对点流式传输，credit 用尽停流',
      ],
      meaning: 'CXS.B 是 CCG 与 CXL Controller 之间的接口（不是 CCG 内部模块）：把 ULL 侧的包交给控制器，不参与路由与一致性决策。',
      value: 'CCG ↔ 控制器',
    },
    'ccg-lll': {
      title: 'Lower Data Link Layer（LLL）',
      kind: '协议',
      io: 'CXS.B ↔ ARB / MUX',
      formula: [
        '链路 flit 的校验与重传',
        '信用管理与 PHY 握手',
        '与 ULL 分工：LLL 面向物理链路',
      ],
      meaning: 'CXL Controller 侧的链路层：与 ULL 对称，负责物理链路上的 flit 可靠性与重传；两侧以 CXS.B 为界。',
      value: '控制器链路层',
    },
    'ccg-arb': {
      title: 'ARB / MUX · 复用与仲裁',
      kind: '硬件',
      io: 'LLL ↔ Logical PHY',
      formula: [
        'CXL.io / cache / mem（或 CCIX）共享同一个 PHY',
        '按协议与优先级仲裁发送机会',
        '不同协议共享带宽，需要避免互相饿死',
      ],
      meaning: 'CXL 的多条协议在物理上只有一条链路：ARB / MUX 把多个协议的 flit 复用到同一组 PHY 通道上。',
      value: '多协议复用',
    },
    'ccg-lphy': {
      title: 'Logical PHY',
      kind: '硬件',
      io: 'ARB / MUX ↔ SerDes',
      formula: [
        'LTSSM 链路训练与状态机',
        'PIPE 接口驱动 SerDes',
        '均衡控制与低功耗状态切换',
      ],
      meaning: 'Logical PHY 把链路状态翻译成 PIPE 信号：链路训练、均衡、低功耗退出都在这里与 SerDes 协同完成。',
      value: 'PIPE / LTSSM',
    },
    'ccg-serdes': {
      title: 'SerDes',
      kind: '电气',
      io: 'Logical PHY ↔ 链路',
      formula: [
        '串行化 / 解串、CDR、PLL',
        'Gen5 32 GT/s、Gen6 64 GT/s（PAM4）',
        '宽度可配：x16 等',
      ],
      meaning: '模拟前端：与普通 PCIe PHY 相同，CXL 只是复用 PCIe 物理层再协商协议类型。',
      value: '模拟前端',
    },
    'ccg-dcoh': {
      title: 'DCOH · 设备一致性代理',
      kind: '硬件',
      io: 'CXL.cache ↔ mesh',
      formula: [
        '记录设备缓存了哪些主机行',
        '设备发 Req → 转成 CHI 请求交给 HN-F',
        '主机需要失效 / 取数 → 由 DCOH 转成 CXL snoop',
      ],
      meaning: 'CXL.cache 的一致性靠 DCOH 代理（位于 Transaction Layer）：设备不理解 CHI，DCOH 把设备的请求与主机的 snoop 双向翻译。',
      value: 'CXL.cache 核心',
    },
    'ccg-hdm': {
      title: 'HDM Decoder · 内存窗口',
      kind: '硬件',
      io: '主机地址 ↔ 设备内存',
      formula: [
        '把设备内存映射进主机物理地址空间',
        '支持 interleave 与多个 HDM 窗口',
        '读写按窗口路由到设备内存',
      ],
      meaning: 'CXL.mem 的前提（位于 Transaction Layer）：主机先通过 HDM Decoder 把设备内存“变成”自己地址空间的一段，之后才能当本地 NUMA 节点访问。',
      value: '地址映射',
    },
    'ccg-credit': {
      title: '信用 / 缓冲',
      kind: '硬件',
      io: '各协议流之间',
      formula: [
        '按协议流独立的 credit 与缓冲',
        '某条流拥塞时其它流仍可前进',
        '缓冲深度决定能同时在途多少事务',
      ],
      meaning: '如果所有流共享同一缓冲，慢流会把快流堵死（队头阻塞）；按流划分是多协议共存的常见做法。',
      value: '隔离',
    },
  },
  k4k: {
    'k4k-iommu': {
      title: '4 KB 页 · IOMMU / ATS 翻译粒度',
      kind: '约束',
      io: '地址翻译',
      formula: [
        '最小页 4 KB：一个 TLP 只对应一个翻译条目',
        '跨界 TLP 会需要两个页表项',
        '一页无效 → 整笔请求失败',
      ],
      meaning: '4 KB 边界的根源是页式翻译：把请求限制在一页内，Completer、IOMMU、NVMe PRP 才能用统一的页粒度描述一次访问。',
      value: '页粒度',
    },
    'k4k-req': {
      title: '请求方 · 负责拆分',
      kind: '软件 / 硬件',
      io: '驱动 / DMA 引擎 / RC',
      formula: [
        '软件或 DMA 引擎按 4 KB 边界切分请求',
        '缓冲 4 KB 对齐可减少拆分个数',
        '桥与 Completer 不拆、也不修正',
      ],
      meaning: '拆分责任在请求方：如果发出跨界 TLP，中间设备只会按地址转发，到 Completer 才报 Malformed TLP 或回 CA / UR。',
      value: '拆分责任',
    },
    'k4k-tlp': {
      title: '拆分后的 TLP',
      kind: '协议',
      io: 'TLP 头 Length',
      formula: [
        '每个 TLP：起始[11:0] + 长度 ≤ 4096',
        '长度同时受 MPS 限制（128 B–4 KB）',
        '拆成多段后各段独立完成、独立排序',
      ],
      meaning: '拆分后每个 TLP 各自有自己的 Completion / 响应；这既满足边界规则，也提高了并行度，但完成顺序不再保证与原始请求一致。',
      value: '合法 TLP',
    },
    'k4k-axi': {
      title: 'AXI4 / ACE-Lite burst',
      kind: '协议',
      io: 'AR / AW',
      formula: [
        'AXI 规定 burst 不得跨 4 KB',
        'inbound 桥按边界截断 ARLEN / AWLEN',
        '一个不跨界 TLP 通常对应一个 burst',
      ],
      meaning: 'AXI 与 PCIe 采用同一条 4 KB 规则，因此 ACE-Lite 桥接时多数情况可以 1:1 映射，只有遇到非法跨界请求才需要额外拆 burst。',
      value: '同一个 4 KB 规则',
    },
    'k4k-cxl': {
      title: 'CXL 与上层协议',
      kind: '协议',
      io: 'CXL.io / CXL.mem / NVMe PRP',
      formula: [
        'CXL.io：继承 PCIe TLP 规则',
        'CXL.mem：按 64 B 块访问，但页仍是 4 KB',
        'NVMe PRP：按 4 KB 页组织 PRP1 / PRP2 / PRP List',
      ],
      meaning: '4 KB 边界不是 PCIe 独有：从 TLP、AXI burst 到 NVMe PRP，几乎所有以页为翻译粒度的协议都沿用同一条规则。',
      value: '跨协议通用',
    },
  },
  scale: {
    'scale-up': {
      title: 'Scale-Up · 纵向扩展',
      kind: '系统',
      io: '一致性互连内加 CPU / DDR / IO',
      formula: [
        'SoC = CPU + DDR + PCIe IO + CXL IO',
        '同一一致性域：共享 DDR 地址空间、硬件 snoop',
        '互连：CXL / CCIX / CMN mesh / NVLink',
      ],
      meaning: 'Scale-Up 在一颗颗 SoC 之间拉一致性互连，把 CPU、DDR、PCIe IO、CXL IO 组成一个域：所有 CPU 看到同一份 DDR（NUMA），多出来的 DDR 经 CXL.mem 或另一颗 SoC 挂进来；编程简单，但域大小、互连带宽与 snoop 开销封顶。',
      value: '纵向 · 一致域',
    },
    'scale-out': {
      title: 'Scale-Out · 横向扩展',
      kind: '系统',
      io: '节点间网络（NIC 挂 PCIe）',
      formula: [
        '节点 = CPU + DDR（私有）+ PCIe IO + NIC',
        'PCIe 带宽 ≥ 网络带宽，NIC 才不饿死',
        '互连：RoCE / InfiniBand Switch',
      ],
      meaning: 'Scale-Out 每个节点是一个独立一致性域：CPU 只一致地访问本节点 DDR，跨节点要走 NIC：CPU 把数据经 PCIe IO 交给 NIC，再经 RoCE / InfiniBand 网络送到对端；节点数近似无上限，但延迟从百纳秒级升到微秒级。',
      value: '横向 · 多节点',
    },
    'scale-in': {
      title: 'Scale-In · 池化 / 收敛',
      kind: '系统',
      io: '资源池切分（CXL Switch）',
      formula: [
        '主机 = CPU + DDR + CXL IO → CXL Switch',
        '池 = Memory Pool（DDR 池）+ Accel Pool（GPU 池）',
        '按租户与租期切分、回收',
      ],
      meaning: 'Scale-In 把 DDR 与加速器从单机里解耦出来，收进 Memory Pool / Accel Pool：主机的 CPU 经 CXL IO 连到 CXL Switch，按需向池申请切片，租户之间靠隔离与 QoS 区分；代价是池化路径延迟、碎片与安全成本。',
      value: '向内 · 池化',
    },
  },
  mctp: {
    'mctp-fw': {
      title: 'Management Firmware · Host',
      kind: '软件',
      io: '平台管理 ↔ MCTP',
      formula: ['收集主机侧传感器 / 事件', '经 Bus Owner Proxy 与 BMC 交换消息'],
      meaning: '主机管理固件把本地状态提供给 BMC；它不直接分配 EID，跨总线通信由 Bus Owner 负责。',
      value: '平台管理',
    },
    'mctp-proxy': {
      title: 'Bus Owner Proxy',
      kind: '软件',
      io: 'Host MCTP ↔ BMC Bus Owner',
      formula: ['把 Host 侧请求转发给 BMC 的 Bus Owner', '缓存返回结果'],
      meaning: 'Bus Owner 位于 BMC 时，Host 侧需要一个代理把 Route to RC 的消息送到 BMC；具体实现不在 DSP0238 范围内。',
      value: '代 BMC 转发',
    },
    'mctp-hoststack': {
      title: 'MCTP Stack · Host',
      kind: '协议',
      io: 'TLP ↔ 消息',
      formula: ['PCIe VDM 组包 / 解包', 'EID 过滤与消息分片', 'MCTP Control / PLDM 上层'],
      meaning: '协议栈负责把 MCTP 消息封装成 VDM，并按 EID 与 Message Type 分发给上层应用。',
      value: '组包 / 路由',
    },
    'mctp-rc1': {
      title: 'PCIe RC #1',
      kind: '硬件',
      io: 'Host ↔ EP',
      formula: ['Route to RC / Route by ID / Broadcast', 'Requester ID 作为物理地址'],
      meaning: 'MCTP 复用 PCIe 路由：Root Complex 负责把 VDM 转发到对应端点，MCTP 本身不配置 PCIe 总线。',
      value: 'PCIe 路由',
    },
    'mctp-rc2': {
      title: 'PCIe RC #2',
      kind: '硬件',
      io: 'Host ↔ EP',
      formula: ['与 RC1 相同的 MCTP 规则', '每个 PF 独立维护 MCTP 状态'],
      meaning: '一个设备有多个 PCIe 功能时，每个功能的 MCTP 通信相互独立；不能把 EID / 密钥混用。',
      value: '独立功能',
    },
    'mctp-ep1': {
      title: 'PCIe EP · MCTP Sensor',
      kind: '硬件',
      io: 'PCIe VDM ↔ MCTP',
      formula: ['接收 Broadcast / Route by ID', '用 Discovery Notify 申请 EID', '在 Set Endpoint ID 时记录 RID'],
      meaning: '端点把传感器数据封装为 MCTP 消息；地址变化或首次上线时必须重新发现。',
      value: 'MCTP 端点',
    },
    'mctp-ep2': {
      title: 'PCIe EP · MCTP + SMBus',
      kind: '硬件',
      io: 'PCIe VDM / SMBus ↔ MCTP',
      formula: ['同一端点可同时支持两种介质', '跨介质消息经 Bus Owner 转发'],
      meaning: '双介质端点让 BMC 在主机下电时仍能通过 SMBus 访问；上电后切到 PCIe VDM 以获得更高带宽。',
      value: '双介质',
    },
    'mctp-bmcep': {
      title: 'BMC PCIe EP',
      kind: '硬件',
      io: 'Host ↔ BMC',
      formula: ['BMC 作为 PCIe 端点接入 Host', '承载 BMC 与 Host 之间的管理流量'],
      meaning: 'BMC 通过自己的 PCIe 端点与主机通信；它也可以作为 MCTP 端点参与发现。',
      value: 'BMC 侧端点',
    },
    'mctp-bmcstack': {
      title: 'MCTP Stack · BMC',
      kind: '协议',
      io: 'PCIe / SMBus ↔ mctpd',
      formula: ['PCIe VDM 与 SMBus 两套绑定', '统一的消息队列与分片'],
      meaning: 'BMC 协议栈同时接入 PCIe 与 SMBus，把不同介质上的消息汇聚给 mctpd 与上层服务。',
      value: '双介质栈',
    },
    'mctp-busowner': {
      title: 'OpenBMC mctpd · Bus Owner',
      kind: '软件',
      io: 'EID 分配 · 路由表',
      formula: [
        '维护 EID ↔ 物理地址映射',
        '发起 Prepare / Endpoint Discovery / Set Endpoint ID',
        '跨介质转发与 EID 回收（TRECLAIM 5 s）',
      ],
      meaning: 'Bus Owner 是整条 MCTP 总线的地址与路由权威；它可以位于 BMC、Host RC 或独立管理控制器中。',
      value: 'EID / 路由权威',
    },
    'mctp-smbus': {
      title: 'SMBus · 带外管理',
      kind: '硬件',
      io: 'BMC ↔ EP',
      formula: ['MCTP over SMBus（DSP0237）', '主机下电仍可访问', '速率低但功耗低'],
      meaning: 'SMBus 让 BMC 在主机不可用时仍能访问传感器；MCTP 消息格式相同，仅介质绑定不同。',
      value: '带外通路',
    },
    'mctp-lan': {
      title: 'LAN · Redfish / 带外管理',
      kind: '接口',
      io: 'BMC ↔ 管理网络',
      formula: ['Redfish / IPMI 等管理协议', '与 MCTP 在上层解耦'],
      meaning: 'LAN 是管理网络的出口；MCTP 负责设备内部管理总线，Redfish 负责外部管理接口。',
      value: '管理网络',
    },
    'mctp-fig1': {
      title: 'Figure 1 · MCTP over PCIe VDM（NFM）',
      kind: '布局',
      io: 'MCTP 消息 → PCIe TLP',
      figure: mctpLayoutFigure('nfm'),
      formula: [
        'PCIe VDM Header：16 B（Fmt/Type/TC/ID/Vendor ID）',
        'MCTP Transport Header：4 B + Message Type 1 B',
        'Payload + Pad（0–3 B）',
        '可选 TLP Digest / ECRC 4 B',
        'IDE 时另加 IDE Prefix 与 3 DW MAC',
      ],
      meaning: 'Non-Flit Mode 用固定的 16 B VDM 头；MCTP 头紧接其后，没有 OHC，末端按需补 ECRC。',
      value: '16 B + 5 B',
    },
    'mctp-fig2': {
      title: 'Figure 2 · FM 单段（within a segment）',
      kind: '布局',
      io: 'MCTP 消息 → Flit Mode TLP',
      figure: mctpLayoutFigure('fm'),
      formula: [
        'VDM Header Base：3–7 DW，Type 为 8 bit',
        'OHC 可选：无 / OHC-C（IDE）',
        'MCTP Header 5 B + Payload + Pad',
        'Trailer 由 TS 指示：无 / ECRC 1 DW / IDE MAC 3 DW',
      ],
      meaning: 'Flit Mode 的头部由 Base + OHC 组成，单段通信不需要 OHC-A4；IDE 时 OHC-C 携带流与子流信息。',
      value: 'FM · 单段',
    },
    'mctp-fig3': {
      title: 'Figure 3 · FM 跨段 / IDE',
      kind: '布局',
      io: 'MCTP 消息 → 跨 Segment TLP',
      figure: mctpLayoutFigure('ide'),
      formula: [
        'OHC-A4：Destination Segment + DSV',
        'OHC-C：Requester Segment + RSV + IDE 参数',
        'Trailer：IDE MAC 3 DW 或 MAC + PCRC 4 DW',
        '跨段物理地址：Segment + BDF / ARI（3 B）',
      ],
      meaning: '跨 Segment 时必须带 OHC-A4 指明目的段；启用 IDE 时再用 OHC-C 与 MAC/PCRC 保护整条消息。',
      value: 'FM · 跨段 / IDE',
    },
    'mctp-pkt-vdm': {
      title: 'PCIe VDM Header',
      kind: '字段',
      io: '封装 MCTP 消息',
      formula: [
        'Fmt = 11b；Type = 10b + 路由',
        'TC = 000b；Length 以 DW 计',
        'Requester ID / Target ID = BDF 或 ARI',
        'Vendor ID = 1AB4h；Message Code = 7Fh',
        'MCTP VDM Code = 0000b；Pad Len = 0–3',
      ],
      meaning: 'VDM 头负责 PCIe 层的路由与识别；MCTP 只使用其中的 Type 1 VDM 与 DMTF Vendor ID。',
      value: 'NFM 16 B',
    },
    'mctp-pkt-mctp': {
      title: 'MCTP Transport Header',
      kind: '字段',
      io: '端点寻址与分包',
      formula: [
        'Hdr Version = 0001b',
        'Destination / Source EID（各 8 bit）',
        'SOM / EOM + Packet Sequence',
        'Msg Tag / TO + IC',
        'Message Type（00h = MCTP Control）',
      ],
      meaning: 'MCTP 头决定消息交给哪个端点、是否多包、以及请求与响应如何匹配。',
      value: '5 B',
    },
    'mctp-pkt-trailer': {
      title: 'Pad 与 Trailer',
      kind: '字段',
      io: '对齐与完整性',
      formula: [
        'Pad：0–3 个 00h，补齐到 DWORD',
        'ECRC：4 B（可选）',
        'IDE MAC：12 B',
        'IDE MAC + PCRC：16 B',
      ],
      meaning: '只有 EOM=1 的末包可能不足传输单元而需要 Pad；Trailer 的大小在 FM 中由 TS 字段指示。',
      value: '0–16 B',
    },
  },
};

/** 架构方块的输入/输出关系（用于结构化解析）。 */
const ARCH_IO = {
  eq: {
    ffe: 'x[n] → y[n]',
    channel: 'y[n] → r[n]',
    ctle: 'r[n] → z₁[n]',
    dfe: 'z₁[n] → z[n]',
    sampler: 'z[n] → 0 / 1',
  },
  cdr: {
    pd: 'φ_in → φ_e',
    lf: 'φ_e → φ_c',
    vco: 'φ_c → f_clk',
  },
  pll: {
    pd: 'φ_ref / φ_fb → φ_e',
    lf: 'φ_e → φ_c',
    vco: 'φ_c → f_vco',
    div: 'f_vco → f_fb',
  },
  pm: {
    platform: 'Vcc / Vaux / REF CLK / PERST# → RP',
    rp: 'LTSSM ↔ 链路；Slot Control ↔ 槽位',
    'rp-ctrl': 'RP 控制器 ↔ RP PHY（并行）',
    rpphy: 'RP 控制器 ↔ 差分对',
    epphy: 'EP 控制器 ↔ 差分对',
    slot: 'RP PHY ↔ 金手指 ↔ EP PHY',
    refclk: '平台 → 连接器 → EP PHY',
    clkreq: 'EP → 连接器 → 平台',
    clkgate: 'CLKREQ# + Idle → REF CLK EN',
    ep: 'PMCSR → D 状态 → 链路请求',
    pwr: '平台 → RP：电源 / 时钟 / 复位',
    link: 'RP ↔ EP：L0 / L1 / L2',
    sideband: 'EP → RP：CLKREQ# / Beacon / WAKE# / PM_PME',
    dmap: 'D 状态 → L 状态',
    lwake: 'L 状态 → 唤醒源',
    dstate: 'PMCSR.PowerState → D0…D3cold',
    lstate: 'LTSSM / ASPM → L0…L3',
    wake: 'CLKREQ# / Beacon / WAKE# / PME → 平台',
  },
  ras: {
    detect: '线路 / TLP → 错误指示',
    severity: '错误类型 → Correctable / Non-Fatal / Fatal',
    report: '错误状态 → ERR_* Message → RC',
    contain: '下游端口 → 阻塞链路',
    recover: '软件 / 平台 → 复位或换卡',
  },
};

/** 取某个架构方块/信号的说明；s 为 PhyModel.snapshot()，sim 为 Sim 实例（PM 模型使用）。 */
export function archInfo(model, key, s, sim) {
  const info = ARCH_INFO[model]?.[key];
  if (!info) return null;
  return {
    title: info.title,
    kind: info.kind || '环节',
    io: info.io || ARCH_IO[model]?.[key] || '',
    figure: info.figure || '',
    formula: info.formula,
    meaning: info.meaning,
    value: typeof info.value === 'function' ? info.value(s, sim) : (info.value || ''),
  };
}
