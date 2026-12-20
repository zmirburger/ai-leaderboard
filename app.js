const fmt = (d) => {
  if (!d) return '—';
  const dt = new Date(d);
  return isNaN(dt) ? '—' : dt.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
};
const daysSince = (d) => {
  if (!d) return NaN;
  return Math.floor((Date.now() - new Date(d)) / 86400000);
};

// ---------- score breakdown (debug) ----------
// Everything here is written by refresh.py: each priority score is the mean of
// normalized benchmark inputs (score_detail), and the composite is the weighted
// mean over the priorities every model has (composite_basis).
const DIM_LABELS = { accuracy: 'Accuracy', long_context: 'Long context', agent: 'Agent', cost: 'Cost' };
const STATUS_TEXT = {
  measured: 'Measured on every benchmark',
  partial: 'Measured; some boards don\'t list it',
  provisional: 'Provisional: uses an older version\'s results',
  none: 'No benchmark data',
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
}[c]));
const safeHttpsUrl = (raw) => {
  try {
    const u = new URL(String(raw || '').trim());
    return u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
};
const safeCssToken = (s) => String(s || '').replace(/[^a-zA-Z0-9_-]/g, '');
const isProvisional = (m) => Object.values(m.score_detail || {}).some(x => x.status === 'provisional');
const getCoverage = (m) => m.coverage || {
  measured: Object.values(m.score_detail || {}).reduce((sum, det) => sum + (det.inputs || []).filter(i => !i.inherited).length, 0),
  total: Object.values(m.score_detail || {}).reduce((sum, det) => sum + (det.inputs || []).length, 0),
  provisional: Object.values(m.score_detail || {}).reduce((sum, det) => sum + (det.inputs || []).filter(i => i.inherited).length, 0),
};

const dimScore = (m, k) => (m.per_priority_unrounded && m.per_priority_unrounded[k] != null)
  ? m.per_priority_unrounded[k]
  : (m.per_priority ? m.per_priority[k] : null);

function compareModels(a, b) {
  const ca = a.composite_unrounded ?? (a.composite_overall ?? -1);
  const cb = b.composite_unrounded ?? (b.composite_overall ?? -1);
  if (cb !== ca) return cb - ca;
  const aa = dimScore(a, 'accuracy') ?? -1;
  const ab = dimScore(b, 'accuracy') ?? -1;
  if (ab !== aa) return ab - aa;
  const ga = dimScore(a, 'agent') ?? -1;
  const gb = dimScore(b, 'agent') ?? -1;
  if (gb !== ga) return gb - ga;
  return String(a.name || '').localeCompare(String(b.name || ''));
}

function competitionRank(list, scoreFn, targetScore) {
  if (targetScore == null) return '—';
  let better = 0;
  for (const item of list) {
    const s = scoreFn(item);
    if (s != null && s > targetScore) better += 1;
  }
  return 1 + better;
}

function renderDebugTab(d) {
  const w = d.weights;
  const dims = Object.keys(w);
  const cb = d.composite_basis || { included: dims, excluded: {} };
  const incW = cb.included.reduce((t, k) => t + w[k], 0);
  const rows = [...d.models].sort(compareModels);
  const rankIn = (m, k) => competitionRank(d.models, o => dimScore(o, k), dimScore(m, k));
  const excluded = Object.entries(cb.excluded || {});

  const leaderRows = rows.map(m => {
    const r = m.composite_unrounded != null
      ? competitionRank(rows, x => x.composite_unrounded, m.composite_unrounded) + '.'
      : '—';
    return `<tr><td>${r} ${esc(m.name)} <span class="tier-chip" style="font-size:10px;padding:1px 5px;margin-left:4px;">${esc(m.target_effort)} effort</span></td><td>${m.composite_unrounded ?? '—'}</td><td>${m.composite_overall ?? '—'}</td></tr>`;
  }).join('');

  const cards = rows.map(m => {
    const pp = m.per_priority;
    const cov = getCoverage(m);
    const compRank = m.composite_unrounded != null
      ? competitionRank(rows, x => x.composite_unrounded, m.composite_unrounded) + '.'
      : '—';
    const lines = dims.map(k => {
      const v = pp[k];
      const vu = dimScore(m, k);
      const inComp = cb.included.includes(k);
      const eff = inComp && incW ? w[k] / incW : 0;
      const det = (m.score_detail || {})[k] || { status: 'none', inputs: [], missing: [] };
      const detCov = det.coverage || {
        measured: (det.inputs || []).filter(i => !i.inherited).length,
        total: (det.inputs || []).length,
        provisional: (det.inputs || []).filter(i => i.inherited).length,
      };
      const covSuffix = det.inputs.length > 0 ? ` (${detCov.measured}/${detCov.total})` : '';
      const inputs = det.inputs.map(i => {
        const flags = [i.inherited ? `inherited from ${esc(i.board_name)}` : '', i.stale ? `as of ${esc(i.as_of)}` : ''].filter(Boolean).join(', ');
        const runName = i.effort ? `${esc(i.name)} (${esc(i.effort)})` : esc(i.name);
        return `${runName}: ${esc(i.display)} → <b>${Math.round(i.score)}</b>${flags ? ` <span class="dbg-flag">(${flags})</span>` : ''}`;
      });
      if (det.inputs.length > 1) inputs.push(`mean of ${det.inputs.length} = ${esc(vu != null ? vu.toFixed(2) : v)}`);
      if (det.missing.length) inputs.push(`not listed on ${esc(det.missing.join(', '))}`);
      if (!inComp) inputs.push('not in composite: most models have no data for this priority');
      const safeStatus = safeCssToken(det.status || 'none');
      return `<tr class="dbg-main">
        <td>${esc(DIM_LABELS[k] || k)} <span class="dbg-status dbg-${safeStatus}">${esc(STATUS_TEXT[det.status] || '')}${esc(covSuffix)}</span></td>
        <td>${v ?? '—'}</td>
        <td>${v != null ? '#' + rankIn(m, k) : '—'}</td>
        <td>${inComp ? '× ' + eff.toFixed(2) : '—'}</td>
        <td>${inComp && vu != null ? (vu * eff).toFixed(2) : '—'}</td>
      </tr><tr><td colspan="5" class="dbg-basis">${inputs.join('<br>') || 'No benchmark data yet.'}</td></tr>`;
    }).join('');
    const formula = cb.included.map(k => {
      const vu = dimScore(m, k);
      return `${vu != null ? vu.toFixed(2) : '—'}×${(w[k] / incW).toFixed(2)}`;
    }).join(' + ') + ` = ${m.composite_unrounded ?? '—'} → ${m.composite_overall ?? '—'}`;
    return `<div class="dbg-card">
      <div class="dbg-head">
        <div class="model-name-row"><p class="model-name">${compRank} ${esc(m.name)}</p>${m.tier ? `<span class="tier-chip">${esc(m.tier)}</span>` : ''}${m.target_effort ? `<span class="tier-chip">${esc(m.target_effort)} effort</span>` : ''}${isProvisional(m) ? `<span class="calibrating-chip" title="${cov.measured}/${cov.total} benchmarks measured">Provisional (${cov.measured}/${cov.total})</span>` : `<span class="new-chip">${cov.measured}/${cov.total} measured</span>`}</div>
        <span class="dbg-total">Composite <b>${m.composite_overall ?? '—'}</b></span>
      </div>
      <table class="dbg-table">
        <thead><tr><th>Priority</th><th>Score</th><th>Rank</th><th>Weight</th><th>Adds</th></tr></thead>
        <tbody>${lines}<tr class="dbg-sum"><td>Composite (unrounded)</td><td></td><td></td><td></td><td>${m.composite_unrounded ?? '—'}</td></tr></tbody>
      </table>
      ${incW ? `<p class="dbg-formula">${formula}</p>` : ''}
    </div>`;
  }).join('');

  return `
    <p class="section-label" style="margin-top:8px;">Best overall card: how the winner is picked</p>
    <div class="dbg-card">
      <table class="dbg-table">
        <thead><tr><th>Model</th><th>Unrounded</th><th>Shown</th></tr></thead>
        <tbody>${leaderRows}</tbody>
      </table>
      <p class="cl-note">Ranked on the unrounded composite. ${excluded.length
        ? `Left out of every model's composite because most models have no data: ${excluded.map(([k, ms]) => `<b>${esc(DIM_LABELS[k] || k)}</b> (missing: ${esc(ms.join(', '))})`).join('; ')}. The remaining weights are rescaled to sum to 1. `
        : ''}${Object.keys(cb.unranked || {}).length
        ? `Not ranked, because data is missing for a priority the others are scored on: ${Object.entries(cb.unranked).map(([n, ks]) => `<b>${esc(n)}</b> (${ks.map(k => esc(DIM_LABELS[k] || k)).join(', ')})`).join('; ')}.`
        : ''}${!excluded.length && !Object.keys(cb.unranked || {}).length ? 'All four priorities have data for every model.' : ''}${Object.keys(d.dropped_benchmarks || {}).length
        ? ` Not scored, because the board has stopped testing current models: ${Object.entries(d.dropped_benchmarks).map(([n, why]) => `<b>${esc(n)}</b> (${esc(why)})`).join('; ')}.`
        : ''}</p>
    </div>

    <p class="section-label">Per model: every input behind every score</p>
    ${cards}
    <p class="cl-note">How a raw result becomes 0–100: linear benchmarks use <b>value ÷ best on that leaderboard × 100</b> (Accuracy: AA Intelligence Index v5.1, AA Omniscience Accuracy &amp; Non-Hallucination, BenchLM; Long context: GDP.pdf v1.1; Agent: Terminal-Bench 4.1, AutomationBench, FrontierCode 2.0, Terminal-Bench Science). Cost efficiency uses AA Cost per Solved Task (AA Cost per Task ÷ Intelligence Index) log-scaled across tracked models: the lowest $/solved task scores 100, the highest 0. The Singularity Gate (post-cutoff scientific discovery tasks) is tracked in the Efficiency and Benchmark details tabs as a reference board without altering the 4-priority composite. All numbers are computed by refresh.py; none are typed in by hand.</p>
  `;
}

let currentData = null;
let activeTab = 'models';
let modelDetailsOpen = false;

const WEIGHT_STORAGE_KEY = 'airank_custom_weights_v1';
const weightKeys = ['accuracy', 'long_context', 'agent', 'cost'];
const DIM_TITLES = {
  accuracy: 'Accuracy & low hallucination',
  long_context: 'Long instructions & context',
  agent: 'Autonomous agent',
  cost: 'Cost efficiency'
};

let weightState = {
  accuracy: 25,
  long_context: 25,
  agent: 25,
  cost: 25
};

let lockedWeights = {
  accuracy: false,
  long_context: false,
  agent: false,
  cost: false
};

const PRESETS = {
  equal: { label: 'Equal (25%)', weights: { accuracy: 25, long_context: 25, agent: 25, cost: 25 } },
  agent: { label: 'Agent Heavy (50%)', weights: { accuracy: 20, long_context: 20, agent: 50, cost: 10 } },
  accuracy: { label: 'Accuracy Heavy (50%)', weights: { accuracy: 50, long_context: 20, agent: 20, cost: 10 } },
  cost: { label: 'Budget / Cost (40%)', weights: { accuracy: 20, long_context: 20, agent: 20, cost: 40 } },
  context: { label: 'Context Heavy (50%)', weights: { accuracy: 25, long_context: 50, agent: 15, cost: 10 } },
};

function initWeights(data) {
  try {
    const saved = localStorage.getItem(WEIGHT_STORAGE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (
        typeof parsed.accuracy === 'number' &&
        typeof parsed.long_context === 'number' &&
        typeof parsed.agent === 'number' &&
        typeof parsed.cost === 'number'
      ) {
        const sum = parsed.accuracy + parsed.long_context + parsed.agent + parsed.cost;
        if (sum === 100) {
          weightState = { ...parsed };
          return;
        }
      }
    }
  } catch (e) {}

  if (data && data.weights) {
    const rawSum = Object.values(data.weights).reduce((s, v) => s + v, 0);
    if (rawSum > 0) {
      weightState = {
        accuracy: Math.round(data.weights.accuracy / rawSum * 100),
        long_context: Math.round(data.weights.long_context / rawSum * 100),
        agent: Math.round(data.weights.agent / rawSum * 100),
        cost: Math.round(data.weights.cost / rawSum * 100),
      };
      const total = weightState.accuracy + weightState.long_context + weightState.agent + weightState.cost;
      if (total !== 100) {
        weightState.accuracy += (100 - total);
      }
      return;
    }
  }

  weightState = { accuracy: 25, long_context: 25, agent: 25, cost: 25 };
}

function saveWeights() {
  try {
    localStorage.setItem(WEIGHT_STORAGE_KEY, JSON.stringify(weightState));
  } catch (e) {}
}

function updateHeaderWeightsMeta() {
  const wMap = { accuracy: 'acc', long_context: 'ctx', agent: 'agent', cost: 'cost' };
  const wStr = Object.entries(weightState).map(([k, v]) => `${v} ${wMap[k] || k}`).join(' · ');
  const wEl = document.getElementById('weights-meta');
  if (wEl) wEl.textContent = 'Weights: ' + wStr;
}

function recomputeWithWeights(d, w) {
  const totalW = w.accuracy + w.long_context + w.agent + w.cost;
  const decW = {
    accuracy: totalW ? w.accuracy / totalW : 0.25,
    long_context: totalW ? w.long_context / totalW : 0.25,
    agent: totalW ? w.agent / totalW : 0.25,
    cost: totalW ? w.cost / totalW : 0.25,
  };
  d.weights = decW;

  const has = (m, k) => m.per_priority && m.per_priority[k] != null;
  const activeDims = Object.keys(decW).filter(k => decW[k] > 0);
  const included = activeDims.filter(k =>
    d.models.filter(m => has(m, k)).length * 2 >= d.models.length && d.models.some(m => has(m, k))
  );
  const excluded = {};
  for (const k of activeDims) {
    if (!included.includes(k)) {
      excluded[k] = d.models.filter(m => !has(m, k)).map(m => m.name);
    }
  }
  const unranked = {};
  for (const m of d.models) {
    const miss = included.filter(k => !has(m, k));
    if (miss.length) unranked[m.name] = miss;
  }
  d.composite_basis = { included, excluded, unranked };

  const incSum = included.reduce((s, k) => s + decW[k], 0);
  for (const m of d.models) {
    if (!incSum || unranked[m.name]) {
      m.composite_unrounded = null;
      m.composite_overall = null;
    } else {
      const raw = included.reduce((s, k) => s + dimScore(m, k) * decW[k], 0) / incSum;
      m.composite_unrounded = Math.round((raw + 1e-12) * 100) / 100;
      m.composite_overall = Math.round(raw + 1e-12);
    }
  }
}

function renderWeightPanel() {
  const container = document.getElementById('weight-panel-container');
  if (!container) return;

  if (!document.getElementById('weight-card')) {
    const presetButtons = Object.entries(PRESETS).map(([key, p]) => {
      return `<button type="button" class="filter-chip preset-chip" id="preset-btn-${esc(key)}" data-action="preset" data-preset="${esc(key)}">${esc(p.label)}</button>`;
    }).join('');

    const sliderItems = weightKeys.map(k => {
      return `
        <div class="weight-item" id="weight-item-${esc(k)}">
          <div class="weight-item-head">
            <span class="weight-name" title="${esc(DIM_TITLES[k] || k)}">${esc(DIM_LABELS[k] || k)}</span>
            <div style="display:flex;align-items:center;gap:6px;">
              <span class="weight-pct" id="weight-val-${esc(k)}">${weightState[k]}%</span>
              <button type="button" class="weight-lock-btn ${lockedWeights[k] ? 'locked' : ''}" id="lock-btn-${esc(k)}" data-action="lock-weight" data-weight="${esc(k)}" title="Lock weight while adjusting others">${lockedWeights[k] ? '🔒' : '🔓'}</button>
            </div>
          </div>
          <input type="range" min="0" max="100" step="1" value="${weightState[k]}" id="slider-${esc(k)}" class="weight-slider" data-action="weight-slider" data-weight="${esc(k)}" ${lockedWeights[k] ? 'disabled' : ''}>
        </div>
      `;
    }).join('');

    container.innerHTML = `
      <div class="weight-card" id="weight-card">
        <div class="weight-head">
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="weight-title">Custom Weightings</span>
            <span id="weight-total-badge" class="weight-total-badge">100% total</span>
          </div>
          <button type="button" class="filter-reset-link" data-action="reset-weights">Reset to 25% each</button>
        </div>
        <div class="weight-presets">
          <span class="filter-label" style="min-width:auto;">Presets:</span>
          <div class="filter-chips">${presetButtons}</div>
        </div>
        <div class="weight-grid">
          ${sliderItems}
        </div>
      </div>
    `;
  }

  updateSliderUI();
}

function updateSliderUI() {
  const total = weightKeys.reduce((s, k) => s + weightState[k], 0);
  const totalBadge = document.getElementById('weight-total-badge');
  if (totalBadge) totalBadge.textContent = total + '% total';

  for (const k of weightKeys) {
    const slider = document.getElementById('slider-' + k);
    const valText = document.getElementById('weight-val-' + k);
    const lockBtn = document.getElementById('lock-btn-' + k);
    if (slider) {
      if (document.activeElement !== slider) {
        slider.value = weightState[k];
      }
      slider.disabled = !!lockedWeights[k];
    }
    if (valText) valText.textContent = weightState[k] + '%';
    if (lockBtn) {
      lockBtn.textContent = lockedWeights[k] ? '🔒' : '🔓';
      lockBtn.classList.toggle('locked', !!lockedWeights[k]);
    }
  }

  for (const [key, p] of Object.entries(PRESETS)) {
    const btn = document.getElementById('preset-btn-' + key);
    if (btn) {
      const match = weightKeys.every(k => weightState[k] === p.weights[k]);
      btn.classList.toggle('active', match);
    }
  }
}

function toggleWeightLock(k) {
  lockedWeights[k] = !lockedWeights[k];
  const lockedCount = weightKeys.filter(key => lockedWeights[key]).length;
  if (lockedCount >= weightKeys.length - 1) {
    lockedWeights[k] = false;
  }
  updateSliderUI();
}

function applyPreset(name) {
  const p = PRESETS[name];
  if (!p) return;
  weightState = { ...p.weights };
  lockedWeights = { accuracy: false, long_context: false, agent: false, cost: false };
  for (const k of weightKeys) {
    const slider = document.getElementById('slider-' + k);
    if (slider) slider.value = weightState[k];
  }
  updateSliderUI();
  saveWeights();
  applyWeightsAndRender();
}

function resetWeights() {
  applyPreset('equal');
}

function handleSliderChange(changedKey, targetVal) {
  targetVal = Math.max(0, Math.min(100, Math.round(targetVal)));
  if (lockedWeights[changedKey]) return;

  const currentVal = weightState[changedKey];
  const delta = targetVal - currentVal;
  if (delta === 0) return;

  const otherKeys = weightKeys.filter(k => k !== changedKey && !lockedWeights[k]);
  if (otherKeys.length === 0) {
    const slider = document.getElementById('slider-' + changedKey);
    if (slider) slider.value = currentVal;
    return;
  }

  const otherSum = otherKeys.reduce((sum, k) => sum + weightState[k], 0);

  let actualDelta = delta;
  if (actualDelta > otherSum) {
    actualDelta = otherSum;
    targetVal = currentVal + actualDelta;
  }

  weightState[changedKey] = targetVal;

  if (otherSum > 0) {
    let distributed = 0;
    const newOtherVals = {};
    for (let i = 0; i < otherKeys.length; i++) {
      const k = otherKeys[i];
      if (i === otherKeys.length - 1) {
        newOtherVals[k] = Math.max(0, otherSum - actualDelta - distributed);
      } else {
        const share = Math.round(weightState[k] - actualDelta * (weightState[k] / otherSum));
        const clamped = Math.max(0, share);
        newOtherVals[k] = clamped;
        distributed += clamped;
      }
    }
    for (const k of otherKeys) {
      weightState[k] = newOtherVals[k];
    }
  } else {
    const toDistribute = -actualDelta;
    const base = Math.floor(toDistribute / otherKeys.length);
    let rem = toDistribute % otherKeys.length;
    for (const k of otherKeys) {
      weightState[k] = base + (rem > 0 ? 1 : 0);
      if (rem > 0) rem--;
    }
  }

  let total = weightKeys.reduce((s, k) => s + weightState[k], 0);
  if (total !== 100) {
    const diff = 100 - total;
    const candidates = otherKeys.length > 0 ? otherKeys : [changedKey];
    candidates.sort((a, b) => weightState[b] - weightState[a]);
    weightState[candidates[0]] = Math.max(0, weightState[candidates[0]] + diff);
  }

  updateSliderUI();
  saveWeights();
  applyWeightsAndRender();
}

function applyWeightsAndRender() {
  if (!currentData) return;
  recomputeWithWeights(currentData, weightState);
  updateHeaderWeightsMeta();
  render(currentData);
}

const ALL_EFFORTS = ['medium', 'high', 'xhigh', 'max'];
const EFFORT_DISPLAY = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Xhigh',
  max: 'Max',
  'non-reasoning': 'Non-reasoning',
  default: 'Default',
};
const getBaseName = (m) => m.base_name || String(m.name || '').replace(/\s*\((?:Low|Medium|High|Xhigh|Max)\)\s*$/i, '');

const filterState = {
  vendors: new Set(),
  efforts: new Set(ALL_EFFORTS),
  excludedBaseModels: new Set(),
  excludedIds: new Set(),
  bestPerModel: false,
};

function initFilters(data) {
  const allVendors = [...new Set(data.models.map(m => m.vendor))];

  try {
    const saved = localStorage.getItem('airank_filters_v2');
    if (saved) {
      const parsed = JSON.parse(saved);
      filterState.vendors = Array.isArray(parsed.vendors)
        ? new Set(parsed.vendors.filter(v => allVendors.includes(v)))
        : new Set(allVendors);
      filterState.efforts = Array.isArray(parsed.efforts)
        ? new Set(parsed.efforts.filter(e => ALL_EFFORTS.includes(e)))
        : new Set(ALL_EFFORTS);
      filterState.excludedBaseModels = Array.isArray(parsed.excludedBaseModels)
        ? new Set(parsed.excludedBaseModels)
        : new Set();
      filterState.excludedIds = Array.isArray(parsed.excludedIds)
        ? new Set(parsed.excludedIds)
        : new Set();
      filterState.bestPerModel = !!parsed.bestPerModel;
      return;
    }
  } catch (e) {}

  filterState.vendors = new Set(allVendors);
  filterState.efforts = new Set(ALL_EFFORTS);
  filterState.excludedBaseModels = new Set();
  filterState.excludedIds = new Set();
  filterState.bestPerModel = false;
}

function saveFilters() {
  try {
    localStorage.setItem('airank_filters_v2', JSON.stringify({
      vendors: Array.from(filterState.vendors),
      efforts: Array.from(filterState.efforts),
      excludedBaseModels: Array.from(filterState.excludedBaseModels),
      excludedIds: Array.from(filterState.excludedIds),
      bestPerModel: filterState.bestPerModel,
    }));
  } catch (e) {}
}

function isModelActive(m) {
  if (!filterState.vendors.has(m.vendor)) return false;
  const eff = (m.target_effort || 'medium').toLowerCase();
  if (!filterState.efforts.has(eff)) return false;
  if (filterState.excludedBaseModels.has(getBaseName(m))) return false;
  if (filterState.excludedIds.has(m.id) || filterState.excludedIds.has(m.name)) return false;
  return true;
}

function toggleVendor(vendor) {
  if (filterState.vendors.has(vendor)) {
    filterState.vendors.delete(vendor);
  } else {
    filterState.vendors.add(vendor);
  }
  saveFilters();
  if (currentData) render(currentData);
}

function toggleEffort(effort) {
  const eff = effort.toLowerCase();
  if (filterState.efforts.has(eff)) {
    filterState.efforts.delete(eff);
  } else {
    filterState.efforts.add(eff);
  }
  saveFilters();
  if (currentData) render(currentData);
}

function toggleBestPerModel() {
  filterState.bestPerModel = !filterState.bestPerModel;
  saveFilters();
  if (currentData) render(currentData);
}

function toggleBaseModelExclude(baseName, e) {
  if (e) {
    e.stopPropagation();
    e.preventDefault();
  }
  if (filterState.excludedBaseModels.has(baseName)) {
    filterState.excludedBaseModels.delete(baseName);
    if (currentData) {
      for (const m of currentData.models) {
        if (getBaseName(m) === baseName) {
          filterState.excludedIds.delete(m.id);
          filterState.excludedIds.delete(m.name);
        }
      }
    }
  } else {
    filterState.excludedBaseModels.add(baseName);
  }
  saveFilters();
  if (currentData) render(currentData);
}

function toggleModelExclude(id, e) {
  if (e) {
    e.stopPropagation();
    e.preventDefault();
  }
  if (filterState.excludedIds.has(id)) {
    filterState.excludedIds.delete(id);
  } else {
    filterState.excludedIds.add(id);
  }
  saveFilters();
  if (currentData) render(currentData);
}

function setAllBaseModels(includeAll) {
  if (!currentData) return;
  if (includeAll) {
    filterState.excludedBaseModels = new Set();
    filterState.excludedIds = new Set();
  } else {
    filterState.excludedBaseModels = new Set(currentData.models.map(getBaseName));
  }
  saveFilters();
  render(currentData);
}

function resetAllFilters() {
  if (!currentData) return;
  filterState.vendors = new Set(currentData.models.map(m => m.vendor));
  filterState.efforts = new Set(ALL_EFFORTS);
  filterState.excludedBaseModels = new Set();
  filterState.excludedIds = new Set();
  filterState.bestPerModel = false;
  saveFilters();
  render(currentData);
}

function renderFilterBar(d, activeModels) {
  const allVendors = [...new Set(d.models.map(m => m.vendor))];
  const allBaseModels = [...new Set(d.models.map(getBaseName))];
  const activeBaseCount = allBaseModels.filter(bn => !filterState.excludedBaseModels.has(bn)).length;

  const hasAnyFilter = filterState.vendors.size < allVendors.length
    || filterState.efforts.size < ALL_EFFORTS.length
    || filterState.excludedBaseModels.size > 0
    || filterState.excludedIds.size > 0
    || filterState.bestPerModel;

  const vendorChips = allVendors.map(v => {
    const active = filterState.vendors.has(v);
    return `<button type="button" class="filter-chip ${active ? 'active' : 'inactive'}" data-action="toggle-vendor" data-vendor="${esc(v)}">${esc(v)} ${active ? '✓' : ''}</button>`;
  }).join('');

  const effortChips = ALL_EFFORTS.map(e => {
    const active = filterState.efforts.has(e);
    const label = EFFORT_DISPLAY[e] || e;
    return `<button type="button" class="filter-chip ${active ? 'active' : 'inactive'}" data-action="toggle-effort" data-effort="${esc(e)}">${esc(label)} ${active ? '✓' : ''}</button>`;
  }).join('');

  const bestChip = `<button type="button" class="filter-chip ${filterState.bestPerModel ? 'active' : ''}" data-action="toggle-best-per-model" title="Show only the top-scoring effort per model family">Best effort / model${filterState.bestPerModel ? ' ✓' : ''}</button>`;

  const excludedBaseChips = [...filterState.excludedBaseModels].map(bn =>
    `<span class="active-exclusion-chip" data-action="toggle-base-model" data-base="${esc(bn)}" title="Click to unhide">${esc(bn)} (all) ✕</span>`
  );
  const excludedIdChips = [...filterState.excludedIds].map(id => {
    const m = d.models.find(x => x.id === id || x.name === id);
    const label = m ? m.name : id;
    return `<span class="active-exclusion-chip" data-action="toggle-model" data-model-id="${esc(id)}" title="Click to unhide">${esc(label)} ✕</span>`;
  });
  const excludedChips = [...excludedBaseChips, ...excludedIdChips].join('');

  const modelGroups = allVendors.map(vendor => {
    const bases = [...new Set(d.models.filter(m => m.vendor === vendor).map(getBaseName))];
    const chips = bases.map(bn => {
      const included = !filterState.excludedBaseModels.has(bn);
      return `<button type="button" class="filter-chip ${included ? 'active' : 'inactive'}" data-action="toggle-base-model" data-base="${esc(bn)}">${esc(bn)} ${included ? '✓' : ''}</button>`;
    }).join('');
    return `
      <div class="model-filter-group">
        <p class="model-filter-vendor">${esc(vendor)}</p>
        <div class="filter-chips">${chips}</div>
      </div>
    `;
  }).join('');

  return `
    <div class="filter-bar">
      <div class="filter-head">
        <span class="title">Filter Top 5 & Rankings</span>
        ${hasAnyFilter ? `<button type="button" class="filter-reset-link" data-action="reset-filters">Reset filters</button>` : ''}
      </div>
      <div class="filter-section">
        <span class="filter-label">Company:</span>
        <div class="filter-chips">${vendorChips}</div>
      </div>
      <div class="filter-section">
        <span class="filter-label">Effort:</span>
        <div class="filter-chips">${effortChips}<span class="filter-sep"></span>${bestChip}</div>
      </div>
      ${excludedChips ? `
        <div class="active-exclusions-bar">
          <span class="filter-label" style="min-width:auto;">Excluded:</span>
          ${excludedChips}
        </div>
      ` : ''}
      <details class="filter-model-details" data-filter-details ${modelDetailsOpen ? 'open' : ''}>
        <summary class="filter-model-summary">Filter by model (${activeBaseCount}/${allBaseModels.length} models · ${activeModels.length}/${d.models.length} configs)</summary>
        <div class="model-filter-head-actions">
          <button type="button" class="filter-reset-link" data-action="set-all-base" data-include="true">Select all</button>
          <span>·</span>
          <button type="button" class="filter-reset-link" data-action="set-all-base" data-include="false">Clear all</button>
        </div>
        ${modelGroups}
      </details>
    </div>
  `;
}

async function load() {
  try {
    const res = await fetch('data.json?_=' + Date.now());
    const data = await res.json();
    currentData = data;
    initFilters(data);
    initWeights(data);
    recomputeWithWeights(data, weightState);
    document.getElementById('last-updated').textContent = 'Updated ' + fmt(data.last_updated);
    updateHeaderWeightsMeta();
    render(data);
  } catch (e) {
    document.getElementById('content').innerHTML = '<p style="color:var(--text-muted);text-align:center;padding:40px 0;">Could not load data.json — has the scraper run yet?</p>';
  }
}

const effState = {
  source: 'aa',
  maxCost: '',
  maxSolved: '',
  scope: 'all',
  sortKey: 'cost_per_task',
  sortDir: 'asc',
  excludedEfforts: new Set(),
};

function fmtUsdTask(v) {
  if (v == null || isNaN(v)) return '—';
  return v < 0.01 ? '$' + v.toFixed(3) : '$' + v.toFixed(2);
}

function fmtSubPct(v) {
  if (v == null || isNaN(v)) return '—';
  return v < 0.05 ? '<0.1%' : v.toFixed(1) + '%';
}

function getFilteredSortedEfficiency(d) {
  const isSg = effState.source === 'sg';
  const all = isSg ? (d.singularity_gate || []) : (d.efficiency || []);
  const maxStr = String(effState.maxCost ?? '').trim();
  const maxVal = maxStr === '' ? NaN : parseFloat(maxStr);
  const hasMax = maxStr !== '' && !isNaN(maxVal) && maxVal >= 0;

  const maxSolvedStr = String(effState.maxSolved ?? '').trim();
  const maxSolvedVal = maxSolvedStr === '' ? NaN : parseFloat(maxSolvedStr);
  const hasMaxSolved = maxSolvedStr !== '' && !isNaN(maxSolvedVal) && maxSolvedVal >= 0;

  const rows = all.filter(r => {
    if (r.vendor && !filterState.vendors.has(r.vendor)) return false;
    if (filterState.excludedBaseModels.has(r.model)) return false;
    if (effState.excludedEfforts.has(r.effort)) return false;
    if (effState.scope === 'tracked' && !r.tracked) return false;
    if (hasMax) {
      if (r.cost_per_task == null) return false;
      const cmpVal = r.cost_per_task < 0.01 ? r.cost_per_task : Math.round(r.cost_per_task * 100) / 100;
      if (cmpVal > maxVal + 1e-9) return false;
    }
    if (hasMaxSolved) {
      if (r.cost_per_solved == null) return false;
      const cmpSolved = r.cost_per_solved < 0.01 ? r.cost_per_solved : Math.round(r.cost_per_solved * 100) / 100;
      if (cmpSolved > maxSolvedVal + 1e-9) return false;
    }
    return true;
  });

  const dir = effState.sortDir === 'asc' ? 1 : -1;
  const key = effState.sortKey;
  rows.sort((a, b) => {
    if (key === 'model') {
      return (a.model.localeCompare(b.model) * dir) || ((a.effort_rank ?? 0) - (b.effort_rank ?? 0));
    }
    if (key === 'effort') {
      return (((a.effort_rank ?? 0) - (b.effort_rank ?? 0)) * dir) || a.model.localeCompare(b.model);
    }
    const va = a[key];
    const vb = b[key];
    if (va == null && vb == null) return a.model.localeCompare(b.model);
    if (va == null) return 1;
    if (vb == null) return -1;
    if (va !== vb) return (va - vb) * dir;
    return a.model.localeCompare(b.model) || ((a.effort_rank ?? 0) - (b.effort_rank ?? 0));
  });
  return rows;
}

function renderEfficiencyShell(d) {
  const isSg = effState.source === 'sg';
  const cols = isSg ? [
    { key: 'model', label: 'Model' },
    { key: 'effort', label: 'Effort' },
    { key: 'score', label: 'Score', title: 'Mean score over 46 post-cutoff scientific discovery tasks (± SE)' },
    { key: 'cost_per_task', label: 'API $/Task', title: 'Average API USD cost per answered task' },
    { key: 'sub_pct_100', label: 'Sub %/100', title: '% of one week\'s limit on a $200 plan per 100 tasks' },
    { key: 'cost_per_solved', label: '$/Solved', title: 'Expected API USD per solved task = API $/Task ÷ (Score / 100)' },
  ] : [
    { key: 'model', label: 'Model' },
    { key: 'effort', label: 'Effort' },
    { key: 'cost_per_task', label: 'Cost / Task' },
    { key: 'intelligence_index', label: 'AA II' },
    { key: 'cost_per_solved', label: '$/Solved', title: 'Expected USD per solved task = Cost/Task ÷ (AA II / 100)' },
  ];
  const ths = cols.map(c =>
    `<th class="sortable" data-eff-sort="${esc(c.key)}"${c.title ? ` title="${esc(c.title)}"` : ''}>${esc(c.label)}<span class="sort-arrow"></span></th>`
  ).join('');

  const effMap = new Map();
  const srcRows = isSg ? (d.singularity_gate || []) : (d.efficiency || []);
  for (const r of srcRows) {
    if (!effMap.has(r.effort)) {
      effMap.set(r.effort, { effort: r.effort, label: r.effort_label, rank: r.effort_rank ?? 0 });
    }
  }
  const effOptions = [...effMap.values()].sort((a, b) => a.rank - b.rank || a.label.localeCompare(b.label));
  const effChips = effOptions.map(e =>
    `<button type="button" class="filter-chip" data-eff-effort="${esc(e.effort)}">${esc(e.label)}</button>`
  ).join('');

  const scopeAllLabel = isSg ? 'All SG models' : 'All AA efforts';
  const noteHtml = isSg
    ? `Post-cutoff scientific discovery tasks from <a href="https://singularitygate.org/" target="_blank" rel="noopener noreferrer">The Singularity Gate</a> (46 tasks, lab agentic harness, web off). Sub %/100 is weekly usage on a $200 plan per 100 tasks; $/Solved divides API $/Task by (Score ÷ 100). Kept outside the 4-priority composite because only a subset of tracked model×effort configs are published.`
    : `Actual USD cost per Artificial Analysis Intelligence Index task (<code>intelligenceIndexCostPerTask</code>) across all published reasoning efforts for tracked model families. $/Solved divides Cost/Task by (AA Intelligence Index ÷ 100).`;

  return `
    <div class="dbg-card">
      <div class="eff-controls">
        <div class="eff-row">
          <div class="eff-input-wrap">
            <span class="filter-label" style="min-width:auto;">Source:</span>
            <div class="filter-chips" style="flex:0 1 auto;">
              <button type="button" class="filter-chip" data-eff-source="aa">Artificial Analysis (AA II)</button>
              <button type="button" class="filter-chip" data-eff-source="sg">Singularity Gate (Discovery)</button>
            </div>
          </div>
          <div class="filter-chips" style="flex:0 1 auto;">
            <button type="button" class="filter-chip" data-eff-scope="all">${scopeAllLabel}</button>
            <button type="button" class="filter-chip" data-eff-scope="tracked">Tracked only</button>
          </div>
        </div>
        <div class="eff-row">
          <div class="eff-input-wrap">
            <span class="filter-label" style="min-width:auto;">Max Cost/Task:</span>
            <div class="eff-input-group">
              <span class="eff-prefix">$</span>
              <input id="eff-max-cost" class="eff-input" type="number" step="0.1" min="0" placeholder="No limit" value="${esc(effState.maxCost)}">
              <button id="eff-clear-btn" class="eff-clear-btn" type="button" data-action="eff-clear-cost" title="Clear limit" style="display:${effState.maxCost !== '' ? 'inline' : 'none'};">✕</button>
            </div>
            <div class="filter-chips" style="flex:0 1 auto;">
              <button type="button" class="filter-chip" data-eff-preset="">All</button>
              <button type="button" class="filter-chip" data-eff-preset="0.5">≤ $0.50</button>
              <button type="button" class="filter-chip" data-eff-preset="1.5">≤ $1.50</button>
              <button type="button" class="filter-chip" data-eff-preset="5">≤ $5.00</button>
            </div>
          </div>
        </div>
        <div class="eff-row">
          <div class="eff-input-wrap">
            <span class="filter-label" style="min-width:auto;" title="Expected USD per solved task">Max $/Solved:</span>
            <div class="eff-input-group">
              <span class="eff-prefix">$</span>
              <input id="eff-max-solved" class="eff-input" type="number" step="0.5" min="0" placeholder="No limit" value="${esc(effState.maxSolved)}">
              <button id="eff-solved-clear-btn" class="eff-clear-btn" type="button" data-action="eff-clear-solved" title="Clear limit" style="display:${effState.maxSolved !== '' ? 'inline' : 'none'};">✕</button>
            </div>
            <div class="filter-chips" style="flex:0 1 auto;">
              <button type="button" class="filter-chip" data-eff-solved-preset="">All</button>
              <button type="button" class="filter-chip" data-eff-solved-preset="2">≤ $2</button>
              <button type="button" class="filter-chip" data-eff-solved-preset="5">≤ $5</button>
              <button type="button" class="filter-chip" data-eff-solved-preset="10">≤ $10</button>
            </div>
          </div>
        </div>
        ${effChips ? `
          <div class="eff-row">
            <div class="eff-input-wrap" style="flex:1;">
              <span class="filter-label" style="min-width:auto;">Effort:</span>
              <div class="filter-chips" style="flex:1;">${effChips}</div>
            </div>
            <button id="eff-reset-efforts" type="button" class="filter-reset-link" data-action="eff-reset-efforts" style="display:${effState.excludedEfforts.size > 0 ? 'inline' : 'none'};">All efforts</button>
          </div>
        ` : ''}
      </div>
    </div>
    <div class="dbg-card">
      <div class="eff-meta-row">
        <span id="eff-count"></span>
        <span><span class="eff-tracked-dot" style="margin:0 4px 0 0;"></span>Used in main ranking · Click headers to sort</span>
      </div>
      <div class="eff-table-wrap">
        <table class="eff-table">
          <thead><tr>${ths}</tr></thead>
          <tbody id="eff-table-body"></tbody>
        </table>
      </div>
    </div>
    <p class="cl-note">${noteHtml}</p>
  `;
}

function updateEfficiencyTable() {
  if (!currentData) return;
  const tbody = document.getElementById('eff-table-body');
  if (!tbody) return;
  const isSg = effState.source === 'sg';
  const allRows = isSg ? (currentData.singularity_gate || []) : (currentData.efficiency || []);
  const rows = getFilteredSortedEfficiency(currentData);
  const colSpan = isSg ? 6 : 5;

  if (rows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="${colSpan}" style="text-align:center;color:var(--text-muted);padding:20px 0;">No models match this cost limit, effort, or company filter.</td></tr>`;
  } else if (isSg) {
    tbody.innerHTML = rows.map(r => `
      <tr>
        <td>${esc(r.model)}${r.tracked ? '<span class="eff-tracked-dot" title="Exact config in main dashboard scoring"></span>' : ''}</td>
        <td><span class="tier-chip">${esc(r.effort_label)}</span></td>
        <td><b>${r.score != null ? r.score.toFixed(1) + '%' : '—'}</b>${r.se != null ? ` <span style="color:var(--text-dim);font-size:11px;">±${r.se.toFixed(1)}</span>` : ''}</td>
        <td>${fmtUsdTask(r.cost_per_task)}</td>
        <td>${fmtSubPct(r.sub_pct_100)}</td>
        <td>${r.cost_per_solved != null ? fmtUsdTask(r.cost_per_solved) : '—'}</td>
      </tr>
    `).join('');
  } else {
    tbody.innerHTML = rows.map(r => `
      <tr>
        <td>${esc(r.model)}${r.tracked ? '<span class="eff-tracked-dot" title="Used in main dashboard scoring"></span>' : ''}</td>
        <td><span class="tier-chip">${esc(r.effort_label)}</span></td>
        <td><b>${fmtUsdTask(r.cost_per_task)}</b></td>
        <td>${r.intelligence_index != null ? r.intelligence_index.toFixed(1) : '—'}</td>
        <td>${r.cost_per_solved != null ? fmtUsdTask(r.cost_per_solved) : '—'}</td>
      </tr>
    `).join('');
  }

  const countEl = document.getElementById('eff-count');
  if (countEl) {
    countEl.textContent = isSg
      ? `Showing ${rows.length} of ${allRows.length} Singularity Gate model × effort configs`
      : `Showing ${rows.length} of ${allRows.length} AA model × effort configs`;
  }

  const clearBtn = document.getElementById('eff-clear-btn');
  if (clearBtn) clearBtn.style.display = String(effState.maxCost ?? '').trim() !== '' ? 'inline' : 'none';

  const clearSolvedBtn = document.getElementById('eff-solved-clear-btn');
  if (clearSolvedBtn) clearSolvedBtn.style.display = String(effState.maxSolved ?? '').trim() !== '' ? 'inline' : 'none';

  document.querySelectorAll('[data-eff-source]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.effSource === effState.source);
  });

  document.querySelectorAll('[data-eff-preset]').forEach(btn => {
    const val = btn.dataset.effPreset;
    const match = val === ''
      ? String(effState.maxCost ?? '').trim() === ''
      : parseFloat(effState.maxCost) === parseFloat(val);
    btn.classList.toggle('active', match);
  });

  document.querySelectorAll('[data-eff-solved-preset]').forEach(btn => {
    const val = btn.dataset.effSolvedPreset;
    const match = val === ''
      ? String(effState.maxSolved ?? '').trim() === ''
      : parseFloat(effState.maxSolved) === parseFloat(val);
    btn.classList.toggle('active', match);
  });

  document.querySelectorAll('[data-eff-scope]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.effScope === effState.scope);
  });

  document.querySelectorAll('[data-eff-effort]').forEach(btn => {
    const eff = btn.dataset.effEffort;
    const active = !effState.excludedEfforts.has(eff);
    const baseLabel = btn.dataset.effLabel || btn.textContent.replace(/\s*✓$/, '');
    btn.dataset.effLabel = baseLabel;
    btn.classList.toggle('active', active);
    btn.classList.toggle('inactive', !active);
    btn.textContent = baseLabel + (active ? ' ✓' : '');
  });

  const resetEffBtn = document.getElementById('eff-reset-efforts');
  if (resetEffBtn) resetEffBtn.style.display = effState.excludedEfforts.size > 0 ? 'inline' : 'none';

  document.querySelectorAll('[data-eff-sort]').forEach(th => {
    const active = th.dataset.effSort === effState.sortKey;
    th.classList.toggle('sort-active', active);
    const arrow = th.querySelector('.sort-arrow');
    if (arrow) arrow.textContent = active ? (effState.sortDir === 'asc' ? '▲' : '▼') : '';
  });
}

function setEffSource(src) {
  if (src !== 'aa' && src !== 'sg') return;
  if (effState.source === src) return;
  effState.source = src;
  effState.excludedEfforts.clear();
  effState.sortKey = src === 'sg' ? 'score' : 'cost_per_task';
  effState.sortDir = src === 'sg' ? 'desc' : 'asc';
  const pane = document.getElementById('pane-efficiency');
  if (pane && currentData) {
    pane.innerHTML = renderEfficiencyShell(currentData);
    updateEfficiencyTable();
  }
}

function handleEffMaxCost(val) {
  effState.maxCost = val;
  updateEfficiencyTable();
}

function setEffMaxPreset(val) {
  effState.maxCost = val;
  const input = document.getElementById('eff-max-cost');
  if (input) input.value = val;
  updateEfficiencyTable();
}

function handleEffMaxSolved(val) {
  effState.maxSolved = val;
  updateEfficiencyTable();
}

function setEffMaxSolvedPreset(val) {
  effState.maxSolved = val;
  const input = document.getElementById('eff-max-solved');
  if (input) input.value = val;
  updateEfficiencyTable();
}

function setEffScope(scope) {
  effState.scope = scope;
  updateEfficiencyTable();
}

function toggleEffEffort(eff) {
  if (effState.excludedEfforts.has(eff)) {
    effState.excludedEfforts.delete(eff);
  } else {
    effState.excludedEfforts.add(eff);
  }
  updateEfficiencyTable();
}

function resetEffEfforts() {
  effState.excludedEfforts.clear();
  updateEfficiencyTable();
}

function toggleEffSort(key) {
  if (effState.sortKey === key) {
    effState.sortDir = effState.sortDir === 'asc' ? 'desc' : 'asc';
  } else {
    effState.sortKey = key;
    effState.sortDir = (key === 'intelligence_index' || key === 'score') ? 'desc' : 'asc';
  }
  updateEfficiencyTable();
}

function render(d) {
  renderWeightPanel();

  const activeModels = d.models.filter(isModelActive).sort(compareModels);

  const filterContainer = document.getElementById('filter-bar-container');
  if (filterContainer) {
    filterContainer.innerHTML = renderFilterBar(d, activeModels);
  }

  const dedupByBase = (list) => {
    if (!filterState.bestPerModel) return list;
    const seen = new Set();
    return list.filter(m => {
      const bn = getBaseName(m);
      if (seen.has(bn)) return false;
      seen.add(bn);
      return true;
    });
  };

  const w = d.weights;
  const wPct = (k) => Math.round(w[k] * 100);

  const displayModels = dedupByBase(activeModels);
  const isFiltered = activeModels.length < d.models.length || filterState.bestPerModel;
  const overallModel = displayModels.length > 0 ? displayModels[0] : null;
  const others = displayModels.length > 1 ? displayModels.slice(1) : [];

  const ranked = (priority) => {
    const sorted = [...activeModels].sort((a, b) => {
      const sa = dimScore(a, priority);
      const sb = dimScore(b, priority);
      if (sa == null && sb == null) return compareModels(a, b);
      if (sa == null) return 1;
      if (sb == null) return -1;
      if (sb !== sa) return sb - sa;
      return compareModels(a, b);
    });
    return dedupByBase(sorted);
  };
  const rank = (model, priority) => {
    return competitionRank(ranked(priority), m => dimScore(m, priority), dimScore(model, priority));
  };

  const wMap = { accuracy: 'acc', long_context: 'ctx', agent: 'agent', cost: 'cost' };
  const wSummary = Object.keys(w).map(k => `${wPct(k)} ${wMap[k] || k}`).join(' · ');

  let winnerHtml = '';
  if (!overallModel) {
    winnerHtml = `
      <p class="section-label">Best overall · ${wSummary}</p>
      <div class="winner-card" style="text-align:center;padding:36px 16px;">
        <p style="font-size:16px;font-weight:600;margin:0 0 6px;">No models match selected filters</p>
        <p style="font-size:12.5px;color:var(--text-muted);margin:0 0 16px;">Select at least one company, effort, or model above, or reset filters.</p>
        <button type="button" class="refresh-btn" data-action="reset-filters" style="padding:6px 14px;font-size:12.5px;">Reset all filters</button>
      </div>
    `;
  } else {
    const pp = overallModel.per_priority;
    const dims = Object.keys(w).map(k => `${k === 'long_context' ? 'long context' : k} ${pp[k] ?? '—'}`).join(', ');
    const runnerStr = others.slice(0, 4).map(m => `${m.name} ${m.composite_unrounded != null ? m.composite_unrounded.toFixed(2) : (m.composite_overall ?? '—')}`).join('; ');
    const filterNote = isFiltered ? `Filtered view (${displayModels.length} shown of ${d.models.length} configs). ` : '';
    const rationale = `${filterNote}Scores: ${dims} → ${overallModel.composite_unrounded != null ? overallModel.composite_unrounded.toFixed(2) : overallModel.composite_overall}. Next: ${runnerStr || 'none'}.`;

    winnerHtml = `
      <p class="section-label">Best overall · ${esc(wSummary)}${isFiltered ? ` (${displayModels.length} shown)` : ''}</p>
      <div class="winner-card">
        <div class="winner-head">
          <div>
            <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;">
              <span class="badge">${overallModel.composite_overall == null ? 'Unranked' : (isFiltered ? 'Filtered #1' : 'Recommended')}</span>
              <button type="button" class="hide-btn" style="font-size:11px;border:0.5px solid var(--border);border-radius:var(--radius-sm);padding:2px 7px;" title="Exclude ${esc(overallModel.name)}" data-action="toggle-model" data-model-id="${esc(overallModel.id)}">✕ Exclude</button>
            </div>
            <p class="winner-name">${esc(overallModel.name)}</p>
            <p class="winner-vendor">${esc(overallModel.vendor)} · ${overallModel.target_effort ? `${esc(overallModel.target_effort)} effort · ` : ''}${isNaN(daysSince(overallModel.released)) ? '' : `released ${daysSince(overallModel.released)}d ago`}</p>
          </div>
          <div class="composite">
            <p class="composite-label">Composite</p>
            <p class="composite-value">${overallModel.composite_overall ?? '—'}<span class="denom">/100</span></p>
          </div>
        </div>
        <div class="winner-grid">
          ${Object.keys(w).map(k => {
            const dimLabels = { accuracy: 'Accuracy', long_context: 'Long context', agent: 'Agent', cost: 'Cost' };
            return `
              <div>
                <p class="label">${esc(dimLabels[k] || k)} · ${wPct(k)}%</p>
                <p class="val">${overallModel.per_priority[k] ?? '—'} <span class="rank">${overallModel.per_priority[k] != null ? `· #${rank(overallModel, k)}` : ''}</span></p>
              </div>
            `;
          }).join('')}
        </div>
        <p class="rationale">${esc(rationale)}</p>
        ${others.length > 0 ? `
          <div class="runners" style="display:flex;flex-direction:column;gap:6px;margin-top:16px;padding-top:14px;border-top:0.5px solid var(--border);">
            <div style="font-size:10.5px;color:var(--text-dim);text-transform:uppercase;letter-spacing:0.5px;font-weight:600;margin-bottom:2px;">Top 5 Leaders (Click ✕ to exclude):</div>
            ${others.slice(0, 4).map((m, i) => {
              const ordinals = ['2nd', '3rd', '4th', '5th'];
              return `
                <div class="runner-item">
                  <div style="display:flex;align-items:center;gap:8px;min-width:0;overflow:hidden;">
                    <span style="font-weight:600;color:var(--text-muted);font-size:11.5px;min-width:24px;">${ordinals[i] || (i + 2) + 'th'}</span>
                    <span style="font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(m.name)}</span>
                    <span class="tier-chip" style="font-size:10px;padding:1px 5px;">${esc(m.target_effort || 'medium')}</span>
                  </div>
                  <div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">
                    <span style="font-weight:600;font-variant-numeric:tabular-nums;">${m.composite_overall ?? '—'}</span>
                    <button type="button" class="hide-btn" title="Exclude ${esc(m.name)}" data-action="toggle-model" data-model-id="${esc(m.id)}">✕</button>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        ` : ''}
      </div>
    `;
  }

  const html = `
    ${winnerHtml}

    <p class="section-label">Best per priority${isFiltered ? ` (${displayModels.length} shown)` : ''}</p>
    <div class="priority-grid">
      ${Object.keys(w).map(k => {
        const labels = {
          agent: 'Autonomous agent',
          accuracy: 'Accuracy & low hallucination',
          long_context: 'Long instructions & context',
          cost: 'Cost efficiency ($ / solved task)'
        };
        const rankedList = ranked(k);
        if (!rankedList.length || !rankedList.some(m => m.per_priority[k] != null)) {
          return `<div class="pri-card"><p class="pri-tag">${labels[k] || k}</p><p class="pri-summary">No active models for this priority with current filters.</p></div>`;
        }
        return `<div class="pri-card"><p class="pri-tag">${labels[k] || k}</p><table class="pri-rank">${rankedList.map(m => {
          const score = m.per_priority[k];
          const rNum = competitionRank(rankedList, x => dimScore(x, k), dimScore(m, k));
          const det = (m.score_detail || {})[k] || {};
          const st = det.status;
          const dCov = det.coverage || {
            measured: (det.inputs || []).filter(x => !x.inherited).length,
            total: (det.inputs || []).length,
            provisional: (det.inputs || []).filter(x => x.inherited).length,
          };
          const provBadge = st === 'provisional' ? `<span class="est-chip" title="${dCov.measured} of ${dCov.total} benchmarks measured (${dCov.provisional} prov.)">prov. (${dCov.measured}/${dCov.total})</span>` : '';
          const effBadge = m.target_effort ? `<span class="tier-chip" style="font-size:10px;padding:1px 5px;margin-left:4px;">${esc(m.target_effort)}</span>` : '';
          return `<tr><td>${rNum !== '—' ? rNum + '.' : '—'} ${esc(m.name)}${effBadge}${provBadge}</td><td>${score != null ? score : '—'}</td></tr>`;
        }).join('')}</table></div>`;
      }).join('')}
      ${(d.reference_benchmarks || []).length ? `
        <p class="section-label" style="margin-top:8px;">Reference benchmarks (not in composite)</p>
        <div class="bench-grid">
          ${d.reference_benchmarks.map(b => {
            const benchHref = safeHttpsUrl(b.url);
            return `
            <div class="bench-card">
              <div class="bench-head">
                <p class="bench-name">${esc(b.name)}</p>
                ${benchHref ? `<a class="bench-link" href="${esc(benchHref)}" target="_blank" rel="noopener noreferrer">open ↗</a>` : ''}
              </div>
              <p class="bench-desc">${esc(b.description)}${b.as_of ? ` · ${esc(b.scope || 'whole board')} · fetched ${esc(fmt(b.as_of))}` : ''}${b.stale ? ' <span class="calibrating-chip">stale</span>' : ''}</p>
              <table class="bench-table">
                ${(b.top5 || b.top3 || []).map((row,i) => `<tr><td>${i+1}. ${esc(row.model)}</td><td>${esc(row.value)}</td></tr>`).join('')}
              </table>
            </div>
          `;
          }).join('')}
        </div>
      ` : ''}
    </div>

    <div class="tabs">
      <button class="tab-btn ${activeTab === 'models' ? 'active' : ''}" data-tab="models">Latest releases</button>
      <button class="tab-btn ${activeTab === 'efficiency' ? 'active' : ''}" data-tab="efficiency">Efficiency</button>
      <button class="tab-btn ${activeTab === 'details' ? 'active' : ''}" data-tab="details">Benchmark details</button>
      <button class="tab-btn ${activeTab === 'debug' ? 'active' : ''}" data-tab="debug">Score breakdown</button>
    </div>

    <div id="pane-models" class="tab-pane ${activeTab === 'models' ? 'active' : ''}">
      ${[...new Set(d.models.map(m => m.vendor))].map(vendor => {
        const vendorModels = d.models.filter(m => m.vendor === vendor);
        if (!vendorModels.length) return '';
        const groups = [];
        const byBase = new Map();
        for (const m of vendorModels) {
          const bn = getBaseName(m);
          if (!byBase.has(bn)) {
            const grp = { baseName: bn, entries: [] };
            byBase.set(bn, grp);
            groups.push(grp);
          }
          byBase.get(bn).entries.push(m);
        }
        return `
          <p class="section-label" style="margin-top:16px;">${esc(vendor)}</p>
          <div class="model-grid" style="margin-bottom:8px;">
            ${groups.map(({ baseName, entries }) => {
              const rep = entries[0];
              const baseActive = filterState.vendors.has(vendor) && !filterState.excludedBaseModels.has(baseName);
              const anyProv = entries.some(isProvisional);
              const anyPartial = entries.some(e => Object.values(e.score_detail || {}).some(det => det.status === 'partial' || det.status === 'none'));
              const covs = entries.map(getCoverage);
              const minMeas = Math.min(...covs.map(c => c.measured));
              const maxTot = Math.max(...covs.map(c => c.total));
              const missingBoards = [...new Set(entries.flatMap(e => Object.values(e.score_detail || {}).flatMap(det => det.missing || [])))];
              const covChip = anyProv
                ? `<span class="calibrating-chip" title="Some benchmarks inherited from older versions">Provisional</span>`
                : (anyPartial
                  ? `<span class="est-chip" title="${missingBoards.length ? 'Missing on: ' + esc(missingBoards.join(', ')) : 'Partial benchmark coverage'}">${minMeas}/${maxTot} measured (partial)</span>`
                  : `<span class="cov-chip" title="All ${maxTot} benchmarks directly measured">${maxTot}/${maxTot} measured</span>`);
              const effortChips = entries.length > 1
                ? entries.map(e => `<span class="tier-chip">${esc(EFFORT_DISPLAY[(e.target_effort || '').toLowerCase()] || e.target_effort)}</span>`).join('')
                : (rep.target_effort ? `<span class="tier-chip">${esc(EFFORT_DISPLAY[rep.target_effort.toLowerCase()] || rep.target_effort)}</span>` : '');
              const effortRows = entries.map(e => {
                const effLbl = EFFORT_DISPLAY[(e.target_effort || '').toLowerCase()] || e.target_effort || 'Default';
                const pp = e.per_priority || {};
                const cov = getCoverage(e);
                return `<tr>
                  <td>${esc(effLbl)}</td>
                  <td>${e.composite_overall ?? '—'}</td>
                  <td>${pp.accuracy ?? '—'}</td>
                  <td>${pp.long_context ?? '—'}</td>
                  <td>${pp.agent ?? '—'}</td>
                  <td>${pp.cost ?? '—'}</td>
                  <td>${cov.measured}/${cov.total}</td>
                </tr>`;
              }).join('');
              const provLines = entries.flatMap(e => {
                const effLbl = EFFORT_DISPLAY[(e.target_effort || '').toLowerCase()] || e.target_effort || '';
                const inh = Object.values(e.score_detail || {}).flatMap(det => (det.inputs || []).filter(i => i.inherited).map(i => `${i.name} (from ${i.board_name})`));
                return inh.length ? [`${effLbl}: ${inh.join(', ')}`] : [];
              });
              const releaseNotesHref = safeHttpsUrl(rep.release_notes_url);
              return `
              <div class="model-card ${baseActive ? '' : 'is-filtered-out'}" data-toggle>
                <div class="model-head">
                  <div>
                    <div class="model-name-row">
                      <p class="model-name">${esc(baseName)}</p>
                      ${rep.tier ? `<span class="tier-chip">${esc(rep.tier)}</span>` : ''}
                      ${effortChips}
                      ${covChip}
                      ${!isNaN(daysSince(rep.released)) && daysSince(rep.released) <= 14 ? `<span class="new-chip">${daysSince(rep.released)}d ago</span>` : ''}
                    </div>
                    <p class="model-vendor">${fmt(rep.released)}</p>
                  </div>
                  <div style="display:flex;align-items:center;gap:6px;">
                    <button type="button" class="hide-btn" style="border:0.5px solid var(--border);border-radius:4px;padding:2px 7px;" title="${baseActive ? 'Exclude model from rankings' : 'Include model in rankings'}" data-action="toggle-base-model" data-base="${esc(baseName)}">${baseActive ? '✕ Hide' : '+ Include'}</button>
                    <span class="chev">▼</span>
                  </div>
                </div>
                <div class="model-changelog">
                  <p><span class="changelog-head">vs ${esc(rep.previous)}:</span> ${esc(rep.changelog)}</p>
                  ${releaseNotesHref ? `<a href="${esc(releaseNotesHref)}" target="_blank" rel="noopener noreferrer">Release notes ↗</a>` : ''}
                  <table class="model-release-efforts-table">
                    <thead><tr><th>Effort</th><th>Comp</th><th>Acc</th><th>Ctx</th><th>Agent</th><th>Cost</th><th>Meas</th></tr></thead>
                    <tbody>${effortRows}</tbody>
                  </table>
                  ${provLines.length ? `<p style="margin:8px 0 0;font-size:11.5px;color:var(--text-dim);"><b>Provisional:</b> ${esc(provLines.join(' · '))}</p>` : ''}
                </div>
              </div>
            `;}).join('')}
          </div>
        `;
      }).join('')}
      ${(d.reference_benchmarks || []).length ? `
        <p class="section-label" style="margin-top:8px;">Reference benchmarks (not in composite)</p>
        <div class="bench-grid">
          ${d.reference_benchmarks.map(b => {
            const benchHref = safeHttpsUrl(b.url);
            return `
            <div class="bench-card">
              <div class="bench-head">
                <p class="bench-name">${esc(b.name)}</p>
                ${benchHref ? `<a class="bench-link" href="${esc(benchHref)}" target="_blank" rel="noopener noreferrer">open ↗</a>` : ''}
              </div>
              <p class="bench-desc">${esc(b.description)}${b.as_of ? ` · ${esc(b.scope || 'whole board')} · fetched ${esc(fmt(b.as_of))}` : ''}${b.stale ? ' <span class="calibrating-chip">stale</span>' : ''}</p>
              <table class="bench-table">
                ${(b.top5 || b.top3 || []).map((row,i) => `<tr><td>${i+1}. ${esc(row.model)}</td><td>${esc(row.value)}</td></tr>`).join('')}
              </table>
            </div>
          `;
          }).join('')}
        </div>
      ` : ''}
    </div>

    <div id="pane-details" class="tab-pane ${activeTab === 'details' ? 'active' : ''}">
      ${['agent','accuracy','long_context','cost'].filter(cat => (d.benchmarks[cat] || []).length).map(cat => {
        const labels = {agent:'Autonomous agents', accuracy:'Accuracy & low hallucination', long_context:'Long instructions & context', cost:'Cost'};
        return `
          <p class="section-label" style="margin-top:8px;">${esc(labels[cat])}</p>
          <div class="bench-grid">
            ${d.benchmarks[cat].map(b => {
              const benchHref = safeHttpsUrl(b.url);
              return `
              <div class="bench-card">
                <div class="bench-head">
                  <p class="bench-name">${esc(b.name)}</p>
                  ${benchHref ? `<a class="bench-link" href="${esc(benchHref)}" target="_blank" rel="noopener noreferrer">open ↗</a>` : ''}
                </div>
                <p class="bench-desc">${esc(b.description)}${b.as_of ? ` · ${esc(b.scope || 'whole board')} · fetched ${esc(fmt(b.as_of))}` : ''}${b.stale ? ' <span class="calibrating-chip">stale</span>' : ''}</p>
                <table class="bench-table">
                  ${(b.top5 || b.top3 || []).map((row,i) => `<tr><td>${i+1}. ${esc(row.model)}</td><td>${esc(row.value)}</td></tr>`).join('')}
                </table>
              </div>
            `;
            }).join('')}
          </div>
        `;
      }).join('')}
      ${(d.reference_benchmarks || []).length ? `
        <p class="section-label" style="margin-top:8px;">Reference benchmarks (not in composite)</p>
        <div class="bench-grid">
          ${d.reference_benchmarks.map(b => {
            const benchHref = safeHttpsUrl(b.url);
            return `
            <div class="bench-card">
              <div class="bench-head">
                <p class="bench-name">${esc(b.name)}</p>
                ${benchHref ? `<a class="bench-link" href="${esc(benchHref)}" target="_blank" rel="noopener noreferrer">open ↗</a>` : ''}
              </div>
              <p class="bench-desc">${esc(b.description)}${b.as_of ? ` · ${esc(b.scope || 'whole board')} · fetched ${esc(fmt(b.as_of))}` : ''}${b.stale ? ' <span class="calibrating-chip">stale</span>' : ''}</p>
              <table class="bench-table">
                ${(b.top5 || b.top3 || []).map((row,i) => `<tr><td>${i+1}. ${esc(row.model)}</td><td>${esc(row.value)}</td></tr>`).join('')}
              </table>
            </div>
          `;
          }).join('')}
        </div>
      ` : ''}
    </div>

    <div id="pane-efficiency" class="tab-pane ${activeTab === 'efficiency' ? 'active' : ''}">
      ${renderEfficiencyShell(d)}
    </div>

    <div id="pane-debug" class="tab-pane ${activeTab === 'debug' ? 'active' : ''}">
      ${renderDebugTab(d)}
    </div>

    <p class="footer-note">${d.data_status === 'initial_estimates' ? 'Showing seeded estimates — scraper will replace with live numbers on first run. ' : ''}<a href="https://github.com/zmirburger/ai-leaderboard" target="_blank" rel="noopener">Source on GitHub</a></p>
  `;
  document.getElementById('content').innerHTML = html;
  document.getElementById('content').classList.remove('loading');
  updateEfficiencyTable();

  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      activeTab = btn.dataset.tab;
      document.getElementById('pane-' + activeTab).classList.add('active');
    });
  });
  document.querySelectorAll('[data-toggle]').forEach(card => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('button, a')) return;
      card.classList.toggle('open');
    });
  });
}

// Delegated event listeners (strict CSP: zero inline event handlers)
(function bindDelegatedEvents() {
  const reloadBtn = document.getElementById('reload-btn');
  if (reloadBtn) reloadBtn.addEventListener('click', () => location.reload());

  document.addEventListener('click', (e) => {
    const actionEl = e.target.closest('[data-action]');
    if (actionEl) {
      const action = actionEl.dataset.action;
      switch (action) {
        case 'preset':
          applyPreset(actionEl.dataset.preset);
          return;
        case 'lock-weight':
          toggleWeightLock(actionEl.dataset.weight);
          return;
        case 'reset-weights':
          resetWeights();
          return;
        case 'toggle-vendor':
          toggleVendor(actionEl.dataset.vendor);
          return;
        case 'toggle-effort':
          toggleEffort(actionEl.dataset.effort);
          return;
        case 'toggle-best-per-model':
          toggleBestPerModel();
          return;
        case 'toggle-base-model':
          toggleBaseModelExclude(actionEl.dataset.base, e);
          return;
        case 'toggle-model':
          toggleModelExclude(actionEl.dataset.modelId, e);
          return;
        case 'reset-filters':
          resetAllFilters();
          return;
        case 'set-all-base':
          setAllBaseModels(actionEl.dataset.include === 'true');
          return;
        case 'eff-clear-cost':
          setEffMaxPreset('');
          return;
        case 'eff-clear-solved':
          setEffMaxSolvedPreset('');
          return;
        case 'eff-reset-efforts':
          resetEffEfforts();
          return;
      }
    }

    const sortTh = e.target.closest('[data-eff-sort]');
    if (sortTh) {
      toggleEffSort(sortTh.dataset.effSort);
      return;
    }
    const effBtn = e.target.closest('[data-eff-effort]');
    if (effBtn) {
      toggleEffEffort(effBtn.dataset.effEffort);
      return;
    }
    const presetBtn = e.target.closest('[data-eff-preset]');
    if (presetBtn) {
      setEffMaxPreset(presetBtn.dataset.effPreset);
      return;
    }
    const solvedPresetBtn = e.target.closest('[data-eff-solved-preset]');
    if (solvedPresetBtn) {
      setEffMaxSolvedPreset(solvedPresetBtn.dataset.effSolvedPreset);
      return;
    }
    const scopeBtn = e.target.closest('[data-eff-scope]');
    if (scopeBtn) {
      setEffScope(scopeBtn.dataset.effScope);
      return;
    }
    const sourceBtn = e.target.closest('[data-eff-source]');
    if (sourceBtn) {
      setEffSource(sourceBtn.dataset.effSource);
      return;
    }
  });

  document.addEventListener('input', (e) => {
    const t = e.target;
    if (!t) return;
    if (t.dataset && t.dataset.action === 'weight-slider') {
      handleSliderChange(t.dataset.weight, +t.value);
      return;
    }
    if (t.id === 'eff-max-cost') {
      handleEffMaxCost(t.value);
      return;
    }
    if (t.id === 'eff-max-solved') {
      handleEffMaxSolved(t.value);
      return;
    }
  });

  // <details> toggle does not bubble, so listen in capture phase
  document.addEventListener('toggle', (e) => {
    if (e.target && e.target.matches && e.target.matches('[data-filter-details]')) {
      modelDetailsOpen = e.target.open;
    }
  }, true);
})();

load();
