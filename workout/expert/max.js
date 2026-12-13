import { escapeHtml as _esc } from '../../utils/escape-html.js';
import { dateFromKey as _dateFromKey } from '../../utils/date-key.js';
import { requestAppRender } from '../../app/render-events.js';
import { showToast } from '../../ui/toast.js';
// ================================================================
// workout/expert/max.js — 맥스 모드 보강 추천 카드 + 미니 위자드
// ----------------------------------------------------------------
// 맥스(Max) 모드:
//   - 체육관·장비 등록 없이 동작 (프로 모드와 차별점)
//   - 직전·직직전 같은 부위 세션의 약점 subPattern을 자동 감지
//   - 바벨/덤벨 위주 보강 종목을 칩으로 제안 (강제 X — 클릭 시 추가)
//
// 외부 의존:
//   - calc.js : buildMuscleComparison, suggestMaxBoosts
//   - config.js : MOVEMENTS, MAX_PREFERRED_CATEGORIES
//   - data.js : getCache, getExList, getExpertPreset, saveExpertPreset, saveExercise,
//               deleteExercise, getMuscleParts, dateKey, TODAY, saveDay
//   - state.js : S (현재 운동 상태)
// ================================================================

import {
  buildMuscleComparison,
  suggestMaxBoosts,
  SUBPATTERN_TO_MAJOR,
} from '../../calc.js';
import { MOVEMENTS, MAX_PREFERRED_CATEGORIES } from '../../config.js';
import { normalizeEquipmentCategory } from '../../data/data-pure.js';
import {
  getSeasonDecisionCache as getCache, getExList, getExpertPreset, saveExpertPreset, saveExercise, deleteExercise,
  getMuscleParts, dateKey, TODAY,
  getGyms, saveGym, getActiveEquipmentForGym, getMaxCycle, saveMaxCycle,
  getMaxCycleHistory, appendMaxCycleHistory,
  saveDay,
} from '../../data.js';
import { S } from '../state.js';
import { confirmAction } from '../../utils/confirm-modal.js';
import { generateId } from '../../utils/id.js';
import {
  createDefaultMaxCycle,
  renderMaxCycleDashboard,
  buildRenderedMaxCycleSnapshot,
  renderMaxCycleBoard,
  renderMaxCycleSettle,
  renderMaxPlanEditor,
  normalizeMaxCycleTracks,
  buildMaxPlanMovementOptionSeeds,
  dedupeMaxBenchmarkOptions,
  overlayCurrentWorkoutDay,
  isMaxTrackEnabled,
  isMaxVolumeOnlyMajor,
  buildMaxCycleSettleResult,
  buildMaxCycleHistoryEntry,
  buildNextMaxCycleFromSettle,
  buildBenchmarkActuals,
  maxBenchmarkProgram,
} from './max-cycle.js';
import {
  WENDLER_SCHEMES,
  isWendlerAllowedMajor,
  normalizeWendlerConfig,
  suggestWendlerTm,
} from './max-wendler.js';
import { W863_ORIGINAL_VERSION } from '../w863-original.js';
import {
  CAT_LABEL,
  MAX_DEFAULTS,
  MAX_FRAMEWORKS,
  MAX_MAIN_LIFTS,
  MAX_DEFAULT_TARGET_SETS,
  WEAK_PARTS,
  WEAK_LABEL,
  MAJOR_PARTS,
  MAJOR_LABEL,
} from './max-config.js';
import {
  detectMaxMajorsLoose,
} from './max-same-day-advice.js';
import {
  buildMaxPrescription,
  detectMaxFixedMovements,
  roundToStep as _roundToStep,
  setE1rm as _setE1rm,
  targetRirLabel as _targetRirLabel,
  workSetsOnly as _workSetsOnly,
} from './max-prescription.js';

export { buildMaxPrescription, detectMaxFixedMovements } from './max-prescription.js';

function _toast(msg, type='info') {
  if (typeof showToast === 'function') showToast(msg, 2200, type);
}

function _getMaxCycleSafe() {
  const cycle = (typeof getMaxCycle === 'function' ? getMaxCycle() : null)
    || getExpertPreset()?.maxCycle
    || null;
  return normalizeMaxCycleTracks(cycle);
}

async function _saveMaxCycleSafe(cycle) {
  await saveMaxCycle(cycle);
  return true;
}

let _weakTimerInterval = null;
let _expertTopAreaRenderScheduled = false;

function _scheduleExpertTopAreaRender() {
  if (_expertTopAreaRenderScheduled) return;
  _expertTopAreaRenderScheduled = true;
  const run = () => {
    _expertTopAreaRenderScheduled = false;
    try {
      document.dispatchEvent(new CustomEvent('expert:render-top'));
    } catch (err) {
      console.warn('[max.renderExpertTopArea]:', err);
    }
  };
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(run);
    return;
  }
  setTimeout(run, 0);
}

function _ensureMaxMeta() {
  const todayKey = _todayKey();
  if (S.workout.maxMeta?.dateKey && S.workout.maxMeta.dateKey !== todayKey) {
    S.workout.maxMeta = null;
  }
  if (!S.workout.maxMeta || typeof S.workout.maxMeta !== 'object') {
    S.workout.maxMeta = {
      mode: 'max',
      dateKey: todayKey,
      sessionType: 'high_volume',
      selectedMajors: [],
      selectedWeakParts: [],
      rejectedRecommendations: [],
      weakBlock: { durationSec: 0, activeStartedAt: null },
      weakSummary: { sets: 0, volume: 0, byPart: {} },
    };
  }
  if (!S.workout.maxMeta.dateKey) S.workout.maxMeta.dateKey = todayKey;
  if (!Array.isArray(S.workout.maxMeta.selectedMajors)) S.workout.maxMeta.selectedMajors = [];
  if (!Array.isArray(S.workout.maxMeta.selectedWeakParts)) S.workout.maxMeta.selectedWeakParts = [];
  if (!Array.isArray(S.workout.maxMeta.rejectedRecommendations)) S.workout.maxMeta.rejectedRecommendations = [];
  if (!S.workout.maxMeta.weakBlock) S.workout.maxMeta.weakBlock = { durationSec: 0, activeStartedAt: null };
  if (!S.workout.maxMeta.sessionType) S.workout.maxMeta.sessionType = 'high_volume';
  return S.workout.maxMeta;
}

function _normalizeMaxMajor(id) {
  if (!id) return null;
  if (id === 'chest_all') return 'chest';
  if (id === 'back_all') return 'back';
  return SUBPATTERN_TO_MAJOR[id] || (id === 'core' ? 'abs' : id);
}

function _filterWeakPartsByMajors(parts = [], majors = []) {
  const majorSet = new Set((majors || []).map(_normalizeMaxMajor).filter(Boolean));
  if (!majorSet.size) return (parts || []).filter(Boolean);
  return (parts || []).filter(part => {
    const major = _normalizeMaxMajor(part);
    return major && majorSet.has(major);
  });
}

function _splitWeakPartsByMajors(parts = [], majors = []) {
  const unique = [...new Set((parts || []).filter(Boolean))];
  const majorSet = new Set((majors || []).map(_normalizeMaxMajor).filter(Boolean));
  if (!majorSet.size) return { inScope: unique, outOfScope: [] };
  const inScope = [];
  const outOfScope = [];
  for (const part of unique) {
    const major = _normalizeMaxMajor(part);
    if (major && majorSet.has(major)) inScope.push(part);
    else outOfScope.push(part);
  }
  return { inScope, outOfScope };
}

function _maxRecommendationLabel(kind) {
  return ({
    main_progression: '주력 진행',
    volume_gap: '볼륨 채우기',
    balance_gap: '균형 보강',
    habit_keep: '루틴 유지',
    starter: '시작 추천',
    weak_focus: '약점 전담',
  })[kind] || '추천';
}

function _movementMajor(movement) {
  if (!movement) return null;
  return _normalizeMaxMajor(movement.primary || movement.subPattern);
}

function _movementSubPattern(movement) {
  return movement?.subPattern || movement?.primary || null;
}

function _buildRecommendationId(kind, movementId, subPattern = '') {
  return ['max', kind, movementId || 'unknown', subPattern || ''].filter(Boolean).join(':');
}

function _weakElapsed(meta = _ensureMaxMeta()) {
  const base = Math.max(0, Number(meta.weakBlock?.durationSec) || 0);
  const started = Number(meta.weakBlock?.activeStartedAt) || 0;
  return started ? base + Math.max(0, Math.floor((Date.now() - started) / 1000)) : base;
}

function _fmtWeakTime(sec) {
  const m = Math.floor((Number(sec) || 0) / 60);
  const s = Math.floor((Number(sec) || 0) % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function _syncWeakTimerText() {
  const el = document.getElementById('wt-max-weak-time');
  if (el) el.textContent = _fmtWeakTime(_weakElapsed());
}

function _ensureWeakTimerTick() {
  if (_weakTimerInterval) clearInterval(_weakTimerInterval);
  const meta = _ensureMaxMeta();
  if (meta.weakBlock.activeStartedAt) {
    _weakTimerInterval = setInterval(_syncWeakTimerText, 1000);
  } else {
    _weakTimerInterval = null;
  }
  _syncWeakTimerText();
}

// 오늘 세션의 dateKey (S.shared.date 기준 — 과거 날짜 편집도 지원)
function _todayKey() {
  const d = S?.shared?.date;
  if (d && typeof d.y === 'number') return dateKey(d.y, d.m, d.d);
  return dateKey(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate());
}

function _todayDateInputValue() {
  return _todayKey();
}

function _defaultMaxPlan(todayKey = _todayKey()) {
  return {
    version: 1,
    framework: 'dual_track_progression_v2',
    startDate: _weekStartKey(todayKey),
    weeks: 6,
    sessionsPerWeek: 5,
    deloadWeek: 6,
    targetSetsByMajor: { ...MAX_DEFAULT_TARGET_SETS },
    lifts: {
      bench: { tm: 0 },
      squat: { tm: 0 },
      deadlift: { tm: 0 },
      ohp: { tm: 0 },
    },
    updatedAt: Date.now(),
  };
}

function _getMaxPlan(todayKey = _todayKey()) {
  const raw = getExpertPreset()?.maxPlan;
  const base = _defaultMaxPlan(todayKey);
  if (!raw || typeof raw !== 'object') return base;
  return {
    ...base,
    ...raw,
    targetSetsByMajor: { ...base.targetSetsByMajor, ...(raw.targetSetsByMajor || {}) },
    lifts: { ...base.lifts, ...(raw.lifts || {}) },
  };
}

function _frameworkMeta(framework) {
  return MAX_FRAMEWORKS[framework] || MAX_FRAMEWORKS.adaptive_volume;
}

function _renderMaxSetup() {
  const meta = _ensureMaxMeta();
  const selectedMajors = new Set(meta.selectedMajors);
  const selected = new Set(meta.selectedWeakParts);
  const isActive = !!meta.weakBlock.activeStartedAt;
  const sessionType = meta.sessionType === 'heavy_volume' ? 'heavy_volume' : 'high_volume';
  const weakOptions = _filterWeakPartsByMajors(WEAK_PARTS.map(p => p.id), [...selectedMajors]);
  const weakOptionSet = new Set(weakOptions);
  const selectedOutOfScope = _splitWeakPartsByMajors(meta.selectedWeakParts, [...selectedMajors]).outOfScope;
  const majorChips = MAJOR_PARTS.map(p => `
    <button type="button" class="wt-max-major-chip${selectedMajors.has(p.id) ? ' is-on' : ''}"
            data-action="set-major-part" data-major-part="${_esc(p.id)}">
      <span>${_esc(p.label)}</span><small>${_esc(p.coach)}</small>
    </button>
  `).join('');
  const weakChips = WEAK_PARTS.filter(p => weakOptionSet.has(p.id)).map(p => `
    <button type="button" class="wt-max-weak-chip${selected.has(p.id) ? ' is-on' : ''}"
            data-action="toggle-weak-part" data-weak-part="${_esc(p.id)}">
      <span>${_esc(p.label)}</span><small>${_esc(p.coach)}</small>
    </button>
  `).join('');
  return `
    <div class="wt-exc wt-max-card wt-max-control-card">
      <div class="wt-exc-head">
        <div class="wt-exc-title">⚡ 맥스 세션 컨트롤</div>
        <div class="wt-exc-meta">주 5-6회 · 90분 기준</div>
      </div>
      <div class="wt-max-body">
        <div class="wt-max-major-head">
          <div class="wt-max-major-title">오늘 큰 부위</div>
          <div class="wt-max-major-sub">테스트 모드는 목표/빈도 대신 오늘 훈련할 큰 부위를 먼저 고릅니다. 등+이두, 가슴+삼두, 하체+둔부처럼 여러 부위를 함께 선택할 수 있습니다.</div>
        </div>
        <div class="wt-max-major-grid">${majorChips}</div>
        <div class="wt-max-session-type" role="group" aria-label="오늘 세션 타입">
          <button type="button" class="wt-max-type-btn${sessionType === 'high_volume' ? ' is-on' : ''}" data-action="set-session-type" data-session-type="high_volume">
            고볼륨 Day <small>중량 낮아도 세트/반복 확보</small>
          </button>
          <button type="button" class="wt-max-type-btn${sessionType === 'heavy_volume' ? ' is-on' : ''}" data-action="set-session-type" data-session-type="heavy_volume">
            중상볼륨 Day <small>중량 유지 + 품질 세트</small>
          </button>
        </div>
        <div class="wt-max-weak-head">
          <div>
            <div class="wt-max-weak-title">약점 부위 전담 코치</div>
            <div class="wt-max-weak-sub">오늘 균형 추천과 별도로 끝까지 챙길 세부 부위를 고르세요.</div>
          </div>
          <button type="button" class="wt-max-timer-btn${isActive ? ' is-running' : ''}" data-action="toggle-weak-timer">
            ${isActive ? '약점 블록 종료' : '약점 블록 시작'} · <span id="wt-max-weak-time">${_fmtWeakTime(_weakElapsed(meta))}</span>
          </button>
        </div>
        <div class="wt-max-weak-grid">${weakChips}</div>
        ${selectedOutOfScope.length ? `
          <div class="wt-max-outscope-note">
            선택 밖 약점 ${selectedOutOfScope.map(p => _esc(WEAK_LABEL[p] || p)).join(', ')}은 오늘 큰 부위 추천 아래 보조 섹션으로 분리돼요.
          </div>
        ` : ''}
      </div>
    </div>
  `;
}

function _suggestWeakTargetBoosts(selectedParts, takenExerciseIds = []) {
  const selected = Array.isArray(selectedParts) ? selectedParts.filter(Boolean) : [];
  if (!selected.length) return [];
  const takenSet = new Set(takenExerciseIds || []);
  const exList = getExList();
  const movToExId = new Map(exList.filter(e => e?.movementId).map(e => [e.movementId, e.id]));
  return selected.map(sp => {
    const exercises = MOVEMENTS
      .filter(m => m.subPattern === sp)
      .map(m => {
        const isPreferred = MAX_PREFERRED_CATEGORIES.includes(m.equipment_category);
        let score = 0;
        if (isPreferred) score += 5;
        if (m.sizeClass === 'large') score += 2;
        if (movToExId.has(m.id)) score += 2;
        if (takenSet.has(movToExId.get(m.id))) score -= 100;
        if (sp === 'core' && ['cable_crunch', 'ab_wheel', 'hanging_leg_raise'].includes(m.id)) score += 4;
        return {
          movementId: m.id,
          nameKo: m.nameKo,
          equipment_category: m.equipment_category,
          sizeClass: m.sizeClass,
          isPreferred,
          score,
        };
      })
      .filter(x => x.score > -50)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);
    return { subPattern: sp, subPatternLabel: WEAK_LABEL[sp] || sp, exercises };
  }).filter(g => g.exercises.length);
}

function _suggestMajorStarters(selectedMajors, takenExerciseIds = []) {
  const majors = Array.isArray(selectedMajors) ? selectedMajors.filter(Boolean) : [];
  if (!majors.length) return [];
  const takenSet = new Set(takenExerciseIds || []);
  const exList = getExList();
  const movToExId = new Map(exList.filter(e => e?.movementId).map(e => [e.movementId, e.id]));
  const takenMovIds = new Set(exList.filter(e => takenSet.has(e.id) && e.movementId).map(e => e.movementId));
  return majors.map(major => {
    const exercises = MOVEMENTS
      .filter(m => m.primary === major)
      .map(m => {
        const isPreferred = MAX_PREFERRED_CATEGORIES.includes(m.equipment_category);
        let score = 0;
        if (m.sizeClass === 'large') score += 5;
        if (isPreferred) score += 4;
        if (movToExId.has(m.id)) score += 3;
        if (takenMovIds.has(m.id)) score -= 100;
        if (major === 'abs' && ['cable_crunch', 'hanging_leg_raise', 'ab_wheel'].includes(m.id)) score += 5;
        return {
          movementId: m.id,
          nameKo: m.nameKo,
          equipment_category: m.equipment_category,
          sizeClass: m.sizeClass,
          isPreferred,
          score,
        };
      })
      .filter(x => x.score > -50)
      .sort((a, b) => b.score - a.score)
      .slice(0, 4);
    return { subPattern: major, subPatternLabel: MAJOR_LABEL[major] || major, exercises };
  }).filter(g => g.exercises.length);
}

function _renderGroups(groups, { titlePrefix = '⚠', weakTarget = false } = {}) {
  return groups.map(g => {
    const chipsHtml = g.exercises.map(ex => {
      const star = ex.isPreferred ? '<span class="wt-max-chip-star">★</span>' : '';
      const catLabel = CAT_LABEL[ex.equipment_category] || ex.equipment_category;
      return `
        <button type="button" class="wt-max-chip${ex.isPreferred ? ' is-preferred' : ''}"
                data-action="apply-max"
                data-movement-id="${_esc(ex.movementId)}"
                ${weakTarget ? `data-weak-part="${_esc(g.subPattern)}"` : ''}
                aria-label="${_esc(ex.nameKo)} 추가">
          ${star}
          <span class="wt-max-chip-name">${_esc(ex.nameKo)}</span>
          <span class="wt-max-chip-cat">${_esc(catLabel)}</span>
        </button>
      `;
    }).join('');
    return `
      <div class="wt-max-group${weakTarget ? ' wt-max-group--coach' : ''}">
        <div class="wt-max-weak-label">${titlePrefix} ${_esc(g.subPatternLabel)}${weakTarget ? ' 전담' : ' 비중 낮음'}</div>
        <div class="wt-max-chips">${chipsHtml}</div>
      </div>
    `;
  }).join('');
}

// 부위 감지 looser — getSessionMajorMuscles는 work set(done=true 또는 kg+reps>0)
// 1개 이상 요구하지만, Max 카드는 사용자가 종목을 추가하기만 해도 약점 분석을
// 시작해야 자연스럽다. 빈 세트/미완료 세트도 majors 후보로 인정.
//   우선순위: ex.muscleIds[0] 의 sub→major → ex.movementId 의 primary → ex.muscleId
function _prescriptionSummary(prescription) {
  if (!prescription) return '';
  const kg = Number(prescription.startKg) > 0 ? ` · 시작 ${prescription.startKg}kg` : '';
  return `${prescription.label}${kg} · ${prescription.actionLabel || '진행'}`;
}

function _storedPrescription(prescription) {
  if (!prescription) return null;
  return {
    label: prescription.label,
    targetSets: prescription.targetSets,
    repsLow: prescription.repsLow,
    repsHigh: prescription.repsHigh,
    targetRpe: prescription.targetRpe,
    startKg: prescription.startKg,
    action: prescription.action,
    actionLabel: prescription.actionLabel,
    deltaKg: prescription.deltaKg,
    reason: prescription.reason,
    transparency: prescription.transparency || null,
    evidence: prescription.evidence || [],
    lastDateKey: prescription.lastDateKey,
    lastSet: prescription.lastSet,
    exerciseId: prescription.exerciseId || null,
    movementId: prescription.movementId || null,
    benchmarkId: prescription.benchmarkId || null,
    benchmarkTrack: prescription.benchmarkTrack || null,
    weakTarget: prescription.weakTarget,
    sets: prescription.sets || null,
    trackAlternatives: prescription.trackAlternatives || null,
  };
}

function _todayOverrideKg(cycle, benchmark, track, todayKey) {
  const override = cycle?.todayOverrides?.[todayKey]?.[`${benchmark?.id}:${track}`]
    || cycle?.todayOverrides?.[todayKey]?.[benchmark?.id];
  const kg = Number(override?.kg);
  return Number.isFinite(kg) && kg > 0 ? kg : null;
}

function _benchmarkPrescription(prescription, movement, { weakTarget = false } = {}) {
  const cycle = _getMaxCycleSafe();
  if (!cycle?.benchmarks?.length || !movement?.id) return null;
  const todayKey = _todayKey();
  const snapshot = buildRenderedMaxCycleSnapshot({
    cycle,
    cache: getCache(),
    exList: getExList(),
    todayKey,
  });
  const requestedExerciseId = prescription?.exerciseId || null;
  const benchmark = snapshot?.benchmarks?.find(b => requestedExerciseId && b.exerciseId === requestedExerciseId)
    || snapshot?.benchmarks?.find(b => b.movementId === movement.id);
  if (!benchmark) return null;
  const track = benchmark.activeTrack === 'H' || benchmark.activeTrack === 'M'
    ? benchmark.activeTrack
    : (snapshot.track === 'H' ? 'H' : 'M');
  const targetSets = Number(prescription?.targetSets) || (weakTarget ? 5 : 4);
  const plan = _getMaxPlan();
  const makeTrack = (t) => {
    const planned = benchmark.plannedByTrack?.[t] || benchmark.planned;
    const trackSpec = benchmark.tracks?.[t] || {};
    const kg = _todayOverrideKg(cycle, benchmark, t, todayKey) || Number(planned?.plannedKg) || Number(prescription?.startKg) || 0;
    const isLowerWendler = t === 'H' && (benchmark.primaryMajor === 'lower' || benchmark.primaryMajor === 'glute');
    if (isLowerWendler) {
      const liftKey = MAX_MAIN_LIFTS[movement?.id] || (benchmark.primaryMajor === 'lower' ? 'squat' : null);
      const tm = Number(plan.lifts?.[liftKey]?.tm) || Number(benchmark.latest?.e1rm) * 0.9 || Number(trackSpec.targetKg) || Number(planned?.targetKg) || kg;
      const sets = _wendlerWeekSets(tm, snapshot.weekIndex).map(s => ({ ...s, rpe: 8 }));
      return {
        label: `W${snapshot.weekIndex} 하체 5/3/1 · ${sets.map((s, i) => `${s.kg}kg x ${s.reps}${i === sets.length - 1 && snapshot.weekIndex !== 4 ? '+' : ''}`).join(' / ')}`,
        targetSets: sets.length,
        repsLow: Math.min(...sets.map(s => s.reps)),
        repsHigh: Math.max(...sets.map(s => s.reps)),
        targetRpe: 8,
        startKg: sets[0]?.kg || kg,
        action: 'load',
        actionLabel: '강도',
        sets,
        track: t,
        benchmarkTrack: t,
        exerciseId: benchmark.exerciseId || prescription?.exerciseId || null,
        movementId: benchmark.movementId || movement.id || null,
        reason: '하체 강도 트랙은 Training Max 기반 5/3/1로 보수적으로 처방합니다.',
      };
    }
    const repsA = Number(trackSpec.startReps) || Number(planned?.startReps) || (t === 'H' ? 8 : 12);
    const repsB = Number(trackSpec.targetReps) || Number(planned?.targetReps) || (t === 'H' ? 6 : 12);
    const repsLow = Math.min(repsA, repsB);
    const repsHigh = Math.max(repsA, repsB);
    const targetReps = Number(trackSpec.targetReps) || repsB || repsHigh;
    const trackLabel = t === 'H' ? '강도' : '볼륨';
    return {
      label: `W${snapshot.weekIndex} ${trackLabel} · ${targetSets}세트 x ${repsLow}-${repsHigh}회 · ${_targetRirLabel(t === 'H' ? 9 : 8)}`,
      targetSets,
      repsLow,
      repsHigh,
      targetRpe: t === 'H' ? 9 : 8,
      startKg: kg,
      action: t === 'H' ? 'load' : 'volume',
      actionLabel: trackLabel,
      sets: Array.from({ length: targetSets }, () => ({ kg: kg || 0, reps: targetReps, setType: 'main', done: false, rpe: t === 'H' ? 9 : 8 })),
      track: t,
      benchmarkTrack: t,
      exerciseId: benchmark.exerciseId || prescription?.exerciseId || null,
      movementId: benchmark.movementId || movement.id || null,
      reason: `6주 성장판의 ${benchmark.label} ${trackLabel} 트랙 계획값을 우선 적용했습니다.`,
    };
  };
  const active = makeTrack(track);
  const trackAlternatives = { M: makeTrack('M'), H: makeTrack('H') };
  const planned = benchmark.plannedByTrack?.[track] || benchmark.planned;
  const kg = Number(active.startKg) || Number(planned?.plannedKg) || 0;
  const trackLabel = track === 'H' ? '강도' : '볼륨';
  const recent = benchmark.latest || benchmark.baselineLatest || null;
  const latest = recent ? `${recent.kg}kg x ${recent.reps}회` : '실측 없음';
  const latestLabel = benchmark.latest ? '최근 실측' : (benchmark.baselineLatest ? '기준 기록' : '최근 실측');
  return {
    ...prescription,
    ...active,
    deltaKg: benchmark.delta,
    reason: active.reason,
    transparency: {
      type: 'benchmark_cycle',
      label: track === 'H' && (benchmark.primaryMajor === 'lower' || benchmark.primaryMajor === 'glute') ? '하체 강도 기준' : '벤치마크 기준',
      detail: `오늘 계획 ${kg}kg · 목표 ${planned?.targetKg || benchmark.targetKg}kg · ${latestLabel} ${latest}`,
    },
    evidence: [
      ...(prescription?.evidence || []),
      { label: '성장판', value: `W${snapshot.weekIndex}/${snapshot.weeks} · ${trackLabel} 트랙` },
      { label: '계획 중량', value: `${kg}kg` },
      { label: latestLabel, value: latest },
    ],
    exerciseId: benchmark.exerciseId || prescription?.exerciseId || null,
    movementId: benchmark.movementId || movement.id || null,
    benchmarkId: benchmark.id,
    benchmarkTrack: track,
    trackAlternatives,
  };
}

function _applyPrescriptionOverride(prescription, override = null) {
  if (!prescription || !override) return prescription;
  const targetSets = Math.max(1, Math.min(10, Number(override.targetSets) || Number(prescription.targetSets) || 4));
  const kg = Math.max(0, Number(override.startKg) || 0);
  const reps = Math.max(1, Math.min(50, Number(override.reps) || Number(prescription.repsHigh) || 10));
  const rpe = override.targetRpe === '' || override.targetRpe == null ? null : Math.max(1, Math.min(10, Number(override.targetRpe) || Number(prescription.targetRpe) || 8));
  return {
    ...prescription,
    label: `조정 · ${targetSets}세트 x ${reps}회${rpe ? ` · ${_targetRirLabel(rpe)}` : ''}`,
    targetSets,
    repsLow: reps,
    repsHigh: reps,
    targetRpe: rpe,
    startKg: kg,
    action: 'custom',
    actionLabel: '조정',
    reason: '추천 처방을 사용자가 직접 조정해 추가했습니다.',
    transparency: {
      type: 'user_adjusted',
      label: '사용자 조정',
      detail: `추가 전 ${kg}kg x ${reps}회 x ${targetSets}세트로 수정했습니다.`,
    },
    evidence: [
      ...(prescription.evidence || []),
      { label: '조정값', value: `${kg}kg x ${reps}회 x ${targetSets}세트${rpe ? ` · ${_targetRirLabel(rpe)}` : ''}` },
    ],
    sets: Array.from({ length: targetSets }, () => ({ kg, reps, setType: 'main', done: false, rpe })),
  };
}

function _renderFixedMovements(fixedMovements, takenIds, meta) {
  if (!Array.isArray(fixedMovements) || fixedMovements.length === 0) return '';
  const exList = getExList();
  const takenSet = new Set(takenIds || []);
  const movToExId = new Map(exList.filter(e => e?.movementId).map(e => [e.movementId, e.id]));
  const cards = fixedMovements.slice(0, 4).map(mov => {
    const exId = movToExId.get(mov.id) || null;
    const alreadyTaken = exId && takenSet.has(exId);
    const prescription = buildMaxPrescription({
      cache: getCache(),
      exList,
      movement: mov,
      exerciseId: exId,
      todayKey: _todayKey(),
      sessionType: meta.sessionType,
      weakTarget: false,
    });
    const catLabel = CAT_LABEL[mov.equipment_category] || mov.equipment_category || '종목';
    return `
      <div class="wt-max-fixed-card">
        <div>
          <div class="wt-max-fixed-name">${_esc(mov.nameKo || mov.id)}</div>
          <div class="wt-max-fixed-meta">최근 ${mov.lookback || 0}회 중 ${mov.count}회 수행 · ${_esc(catLabel)}</div>
          <div class="wt-max-fixed-prescription">${_esc(_prescriptionSummary(prescription))}</div>
        </div>
        ${alreadyTaken ? `
          <span class="wt-max-fixed-done">오늘 포함됨</span>
        ` : `
          <button type="button" class="wt-max-fixed-add" data-action="apply-max" data-movement-id="${_esc(mov.id)}">처방 추가</button>
        `}
      </div>
    `;
  }).join('');
  return `
    <div class="wt-max-section-label">고정 종목 진행전략</div>
    <div class="wt-max-fixed-list">${cards}</div>
  `;
}

function _recommendationReason({ kind, movement, prescription, group, fixedCount = 0, fixedLookback = 0 } = {}) {
  const major = MAJOR_LABEL[_movementMajor(movement)] || _movementMajor(movement) || '선택 부위';
  const plan = _getMaxPlan();
  const framework = _frameworkMeta(plan.framework);
  if (kind === 'habit_keep') {
    return {
      headline: `최근 ${fixedLookback || 0}회 중 ${fixedCount || 0}회 수행한 ${major} 루틴`,
      rule: `${framework.label}: 자주 수행한 종목은 점진 과부하 기준으로 유지합니다.`,
    };
  }
  if (kind === 'weak_focus') {
    return {
      headline: `${group?.subPatternLabel || '선택 약점'}을 오늘 끝까지 챙기는 전담 추천`,
      rule: `${framework.label}: 사용자가 직접 고른 약점은 자동 균형 추천과 분리해 표시합니다.`,
    };
  }
  if (kind === 'balance_gap') {
    return {
      headline: `${group?.subPatternLabel || '세부 부위'} 비중이 최근 같은 부위보다 낮아요`,
      rule: `${framework.label}: 최근 같은 큰 부위 세션과 비교해 덜 채운 세부 패턴을 보완합니다.`,
    };
  }
  return {
    headline: `${major} 선택에 맞춘 시작 종목`,
    rule: `${framework.label}: 오늘 큰 부위 선택을 최상위 기준으로 후보를 제한했습니다.`,
  };
}

function _renderRecommendationCard({
  kind = 'starter',
  movement = null,
  group = null,
  prescription = null,
  alreadyTaken = false,
  weakPart = null,
  fixedCount = 0,
  fixedLookback = 0,
  outOfScope = false,
} = {}) {
  if (!movement?.id) return '';
  const catLabel = CAT_LABEL[movement.equipment_category] || movement.equipment_category || '종목';
  const label = _maxRecommendationLabel(kind);
  const reason = _recommendationReason({ kind, movement, prescription, group, fixedCount, fixedLookback });
  const summary = _prescriptionSummary(prescription) || '처방은 추가 시 최근 기록 기준으로 계산돼요.';
  const primaryMajor = _movementMajor(movement);
  const subPattern = weakPart || _movementSubPattern(movement);
  const evidence = [
    ...(prescription?.evidence || []),
    { label: '적용 규칙', value: reason.rule },
  ];
  const transparency = prescription?.transparency;
  const detailHtml = [...evidence, transparency ? { label: transparency.label, value: transparency.detail } : null]
    .filter(Boolean)
    .map(item => `<li><b>${_esc(item.label)}</b><span>${_esc(item.value)}</span></li>`)
    .join('');
  return `
    <article class="wt-max-rec-card wt-max-rec-card--${_esc(kind)}${outOfScope ? ' is-outscope' : ''}"
             data-rec-id="${_esc(_buildRecommendationId(kind, movement.id, subPattern))}"
             data-primary-major="${_esc(primaryMajor || '')}">
      <div class="wt-max-rec-main">
        <div class="wt-max-rec-top">
          <span class="wt-max-rec-kind">${_esc(label)}</span>
          <span class="wt-max-rec-cat">${_esc(catLabel)}</span>
        </div>
        <div class="wt-max-rec-name">${_esc(movement.nameKo || movement.id)}</div>
        <div class="wt-max-rec-prescription">${_esc(summary)}</div>
        <div class="wt-max-rec-reason">${_esc(reason.headline)}</div>
      </div>
      <details class="wt-max-rec-why">
        <summary>근거</summary>
        <ul>${detailHtml}</ul>
      </details>
      <div class="wt-max-rec-actions">
        ${alreadyTaken ? `
          <span class="wt-max-rec-done">오늘 포함됨</span>
        ` : `
          <button type="button" class="wt-max-rec-accept"
                  data-action="apply-max"
                  data-movement-id="${_esc(movement.id)}"
                  data-rec-kind="${_esc(kind)}"
                  data-rec-reason="${_esc(reason.headline)}"
                  ${weakPart ? `data-weak-part="${_esc(weakPart)}"` : ''}>추가</button>
          <button type="button" class="wt-max-rec-secondary"
                  data-action="adjust-max"
                  data-movement-id="${_esc(movement.id)}"
                  data-rec-kind="${_esc(kind)}"
                  data-rec-reason="${_esc(reason.headline)}"
                  ${weakPart ? `data-weak-part="${_esc(weakPart)}"` : ''}>조정</button>
          <button type="button" class="wt-max-rec-secondary"
                  data-action="reject-max"
                  data-movement-id="${_esc(movement.id)}"
                  data-rec-id="${_esc(_buildRecommendationId(kind, movement.id, subPattern))}">숨김</button>
        `}
      </div>
    </article>
  `;
}

let _maxAdjustDraft = null;

function _buildPrescriptionForMovement(movement, weakPart = null) {
  const exList = getExList();
  const movToExId = new Map(exList.filter(e => e?.movementId).map(e => [e.movementId, e.id]));
  const meta = _ensureMaxMeta();
  const exId = movToExId.get(movement.id) || null;
  return _applyFrameworkPrescription(buildMaxPrescription({
    cache: getCache(),
    exList,
    movement,
    exerciseId: exId,
    todayKey: _todayKey(),
    sessionType: meta.sessionType,
    weakTarget: !!weakPart,
  }), movement, { weakTarget: !!weakPart });
}

function _bindMaxModalActions(modal, handlers = {}) {
  if (!modal || modal.dataset.maxModalActionsBound === '1') return;
  modal.dataset.maxModalActionsBound = '1';
  modal.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : event.target?.parentElement;
    if (target === modal && typeof handlers.backdrop === 'function') {
      event.preventDefault();
      handlers.backdrop(modal, event);
      return;
    }

    const control = target?.closest?.('[data-max-modal-action]');
    if (!control || !modal.contains(control)) return;
    const action = control.getAttribute('data-max-modal-action');
    const handler = handlers[action];
    if (typeof handler !== 'function') return;

    event.preventDefault();
    event.stopPropagation();
    Promise.resolve(handler(control, event)).catch(err => console.warn(`[max-modal:${action}]:`, err));
  });
}

function _ensureMaxAdjustModal() {
  let el = document.getElementById('max-rec-adjust-modal');
  if (el) return el;
  const container = document.getElementById('modals-container') || document.body;
  const wrapper = document.createElement('div');
  wrapper.innerHTML = `
    <div class="modal-overlay" id="max-rec-adjust-modal">
      <div class="wt-max-adjust-sheet">
        <div class="wt-max-adjust-head">
          <div>
            <div class="wt-max-adjust-title">추천 조정</div>
            <div class="wt-max-adjust-sub" id="max-rec-adjust-sub"></div>
          </div>
          <button type="button" class="wt-max-adjust-close" data-max-modal-action="close-rec-adjust">×</button>
        </div>
        <div class="wt-max-adjust-grid">
          <label><span>무게</span><input id="max-rec-adjust-kg" type="number" min="0" max="500" step="0.5"></label>
          <label><span>횟수</span><input id="max-rec-adjust-reps" type="number" min="1" max="50" step="1"></label>
          <label><span>세트</span><input id="max-rec-adjust-sets" type="number" min="1" max="10" step="1"></label>
          <label><span>목표 RIR</span><input id="max-rec-adjust-rpe" type="number" min="0" max="9" step="0.5"></label>
        </div>
        <div class="wt-max-adjust-note" id="max-rec-adjust-note"></div>
        <div class="wt-max-adjust-actions">
          <button type="button" class="wt-max-rec-secondary" data-max-modal-action="close-rec-adjust">취소</button>
          <button type="button" class="wt-max-rec-accept" data-max-modal-action="apply-rec-adjust">조정해서 추가</button>
        </div>
      </div>
    </div>
  `;
  container.appendChild(wrapper.firstElementChild);
  el = document.getElementById('max-rec-adjust-modal');
  _bindMaxModalActions(el, {
    backdrop: () => closeMaxRecAdjustModal(),
    'close-rec-adjust': () => closeMaxRecAdjustModal(),
    'apply-rec-adjust': () => applyMaxAdjustedRecommendation(),
  });
  return el;
}

export function openMaxRecAdjustModal(movementId, weakPart = null, recMeta = {}) {
  const movement = MOVEMENTS.find(m => m.id === movementId);
  if (!movement) return;
  const prescription = _buildPrescriptionForMovement(movement, weakPart);
  _maxAdjustDraft = { movementId, weakPart, recMeta: { ...recMeta, modified: true }, prescription };
  const el = _ensureMaxAdjustModal();
  document.getElementById('max-rec-adjust-sub').textContent = `${movement.nameKo || movement.id} · ${prescription?.reason || '추천값을 조정해 추가합니다.'}`;
  document.getElementById('max-rec-adjust-kg').value = Number(prescription?.startKg) || 0;
  document.getElementById('max-rec-adjust-reps').value = Number(prescription?.repsHigh) || 10;
  document.getElementById('max-rec-adjust-sets').value = Number(prescription?.targetSets) || 4;
  document.getElementById('max-rec-adjust-rpe').value = prescription?.targetRpe ? Math.max(0, 10 - Number(prescription.targetRpe)) : '';
  document.getElementById('max-rec-adjust-note').textContent = prescription?.transparency?.detail || '추가 버튼은 추천값 그대로, 조정은 이 값으로 세션에 넣습니다.';
  el.classList.add('open');
}

export function closeMaxRecAdjustModal(event) {
  if (event && event.target?.id !== 'max-rec-adjust-modal') return;
  document.getElementById('max-rec-adjust-modal')?.classList.remove('open');
}

export async function applyMaxAdjustedRecommendation() {
  if (!_maxAdjustDraft?.movementId) return;
  const override = {
    startKg: Number(document.getElementById('max-rec-adjust-kg')?.value) || 0,
    reps: Number(document.getElementById('max-rec-adjust-reps')?.value) || 10,
    targetSets: Number(document.getElementById('max-rec-adjust-sets')?.value) || 4,
    targetRpe: (() => {
      const rir = document.getElementById('max-rec-adjust-rpe')?.value;
      if (rir === '' || rir == null) return null;
      return Math.max(1, Math.min(10, 10 - Number(rir)));
    })(),
  };
  closeMaxRecAdjustModal();
  await applyMaxSuggestion(_maxAdjustDraft.movementId, _maxAdjustDraft.weakPart, {
    ..._maxAdjustDraft.recMeta,
    override,
  });
}

function _wendlerWeekSets(tm, weekIndex) {
  const week = ((Number(weekIndex) || 1) - 1) % 4 + 1;
  const pct = {
    1: [0.65, 0.75, 0.85],
    2: [0.70, 0.80, 0.90],
    3: [0.75, 0.85, 0.95],
    4: [0.40, 0.50, 0.60],
  }[week];
  const reps = week === 1 ? [5, 5, 5] : (week === 2 ? [3, 3, 3] : (week === 3 ? [5, 3, 1] : [5, 5, 5]));
  return pct.map((p, i) => ({
    kg: _roundToStep(tm * p, 2.5),
    reps: reps[i],
    setType: 'main',
    done: false,
    rpe: 8,
  }));
}

function _applyFrameworkPrescription(prescription, movement, { weakTarget = false } = {}) {
  const plan = _getMaxPlan();
  const framework = plan.framework || 'adaptive_volume';
  const cyclePrescription = _benchmarkPrescription(prescription, movement, { weakTarget });
  if (cyclePrescription && framework === 'dual_track_progression_v2') return cyclePrescription;
  const liftKey = MAX_MAIN_LIFTS[movement?.id];
  if ((framework === 'wendler531' || framework === 'hybrid') && liftKey && Number(plan.lifts?.[liftKey]?.tm) > 0) {
    const sets = _wendlerWeekSets(Number(plan.lifts[liftKey].tm), _buildMaxPlanSnapshot({ majors: new Set([movement.primary]) }).weekIndex);
    const top = sets[sets.length - 1];
    return {
      ...prescription,
      label: `5/3/1 · ${sets.map(s => `${s.kg}kg x ${s.reps}${s === top && plan.deloadWeek !== 4 ? '+' : ''}`).join(' / ')}`,
      targetSets: sets.length,
      repsLow: Math.min(...sets.map(s => s.reps)),
      repsHigh: Math.max(...sets.map(s => s.reps)),
      targetRpe: 8,
      startKg: sets[0]?.kg || 0,
      action: 'load',
      actionLabel: '강도',
      reason: `Training Max ${plan.lifts[liftKey].tm}kg 기준 ${_frameworkMeta(framework).label} 주차 처방입니다.`,
      transparency: {
        type: 'framework',
        label: '프레임워크 처방',
        detail: '5/3/1은 실제 1RM이 아니라 Training Max를 기준으로 보수적으로 계산합니다.',
      },
      evidence: [
        ...(prescription?.evidence || []),
        { label: 'Training Max', value: `${plan.lifts[liftKey].tm}kg` },
        { label: '프레임워크', value: _frameworkMeta(framework).copy },
      ],
      sets,
    };
  }
  if (framework === 'rp_lite' && prescription) {
    return {
      ...prescription,
      action: weakTarget ? 'volume' : prescription.action,
      actionLabel: weakTarget ? '볼륨' : prescription.actionLabel,
      reason: weakTarget
        ? 'RP Lite 기준으로 오늘 선택한 약점 세부 부위의 유효 세트를 우선 누적합니다.'
        : `${prescription.reason} RP Lite 기준으로 주간 목표 세트와 함께 조정합니다.`,
      evidence: [
        ...(prescription.evidence || []),
        { label: '프레임워크', value: _frameworkMeta(framework).copy },
      ],
    };
  }
  if (framework === 'hybrid' && prescription) {
    return {
      ...prescription,
      evidence: [
        ...(prescription.evidence || []),
        { label: '프레임워크', value: _frameworkMeta(framework).copy },
      ],
    };
  }
  return prescription;
}

function _renderMaxExerciseChips(exercises = [], { weakPart = null, kind = 'starter', group = null, meta = _ensureMaxMeta() } = {}) {
  const exList = getExList();
  const movToExId = new Map(exList.filter(e => e?.movementId).map(e => [e.movementId, e.id]));
  const takenSet = new Set((S?.workout?.exercises || []).map(e => e.exerciseId).filter(Boolean));
  return (exercises || []).map(ex => {
    const movement = MOVEMENTS.find(m => m.id === ex.movementId) || ex;
    const recId = _buildRecommendationId(kind, movement.id, weakPart || movement.subPattern);
    if (Array.isArray(meta.rejectedRecommendations) && meta.rejectedRecommendations.includes(recId)) return '';
    const exId = movToExId.get(movement.id) || null;
    const prescription = _applyFrameworkPrescription(buildMaxPrescription({
      cache: getCache(),
      exList,
      movement,
      exerciseId: exId,
      todayKey: _todayKey(),
      sessionType: meta.sessionType,
      weakTarget: !!weakPart,
    }), movement, { weakTarget: !!weakPart });
    return _renderRecommendationCard({
      kind,
      movement,
      group,
      prescription,
      weakPart,
      alreadyTaken: !!(exId && takenSet.has(exId)),
    });
  }).join('');
}

function _renderFixedCardsForMajor(fixedMovements, takenIds, meta) {
  if (!Array.isArray(fixedMovements) || fixedMovements.length === 0) return '';
  const exList = getExList();
  const takenSet = new Set(takenIds || []);
  const movToExId = new Map(exList.filter(e => e?.movementId).map(e => [e.movementId, e.id]));
  return fixedMovements.map(mov => {
    const recId = _buildRecommendationId('habit_keep', mov.id, mov.subPattern);
    if (Array.isArray(meta.rejectedRecommendations) && meta.rejectedRecommendations.includes(recId)) return '';
    const exId = movToExId.get(mov.id) || null;
    const alreadyTaken = exId && takenSet.has(exId);
    const prescription = _applyFrameworkPrescription(buildMaxPrescription({
      cache: getCache(),
      exList,
      movement: mov,
      exerciseId: exId,
      todayKey: _todayKey(),
      sessionType: meta.sessionType,
      weakTarget: false,
    }), mov, { weakTarget: false });
    return _renderRecommendationCard({
      kind: 'habit_keep',
      movement: mov,
      prescription,
      alreadyTaken,
      fixedCount: mov.count,
      fixedLookback: mov.lookback,
    });
  }).join('');
}

function _curateBalanceGroups(groups = []) {
  const byMajor = new Map();
  for (const g of groups || []) {
    const major = _normalizeMaxMajor(SUBPATTERN_TO_MAJOR[g.subPattern] || g.subPattern);
    if (!major) continue;
    if (!byMajor.has(major)) byMajor.set(major, []);
    byMajor.get(major).push(g);
  }
  return [...byMajor.entries()].map(([major, list]) => {
    if (list.length === 1) return list[0];
    const seen = new Set();
    const exercises = [];
    for (const g of list) {
      for (const ex of g.exercises || []) {
        const key = ex.movementId || ex.nameKo;
        if (!key || seen.has(key)) continue;
        seen.add(key);
        exercises.push(ex);
      }
    }
    return {
      subPattern: `${major}_all`,
      subPatternLabel: `${MAJOR_LABEL[major] || major} 전반`,
      mergedSubPatterns: list.map(g => g.subPattern),
      exercises: exercises.slice(0, 4),
    };
  }).filter(g => (g.exercises || []).length);
}

function _addMajorBucket(buckets, major, item) {
  if (!major) return;
  if (!buckets.has(major)) buckets.set(major, []);
  buckets.get(major).push(item);
}

function _uniqueMovementGroup(group, seen) {
  if (!group) return null;
  const exercises = [];
  for (const ex of group.exercises || []) {
    const id = ex.movementId || ex.id || ex.nameKo;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    exercises.push(ex);
  }
  return exercises.length ? { ...group, exercises } : null;
}

function _uniqueMovements(list, seen) {
  const out = [];
  for (const mov of list || []) {
    const id = mov.id || mov.movementId || mov.nameKo;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(mov);
  }
  return out;
}

function _renderMajorRecommendationBoard({
  majors = [],
  starterGroups = [],
  fixedMovements = [],
  weakCoachGroups = [],
  balanceGroups = [],
  outOfScopeWeakGroups = [],
  takenIds = [],
  meta = _ensureMaxMeta(),
} = {}) {
  const buckets = new Map();
  const seenMovements = new Set();
  const majorOrder = [...new Set([...(majors || []), ...(meta.selectedMajors || [])])].filter(Boolean);
  const selectedMajorSet = new Set(majorOrder.map(_normalizeMaxMajor).filter(Boolean));

  const fixedByMajor = new Map();
  for (const mov of fixedMovements || []) {
    const major = mov.primary;
    if (!major) continue;
    if (!fixedByMajor.has(major)) fixedByMajor.set(major, []);
    fixedByMajor.get(major).push(mov);
  }
  for (const [major, fixed] of fixedByMajor.entries()) {
    const uniqueFixed = _uniqueMovements(fixed, seenMovements);
    if (uniqueFixed.length) _addMajorBucket(buckets, major, { type: 'fixed', title: '고정종목 전략', fixed: uniqueFixed });
  }
  for (const g of starterGroups || []) {
    const major = SUBPATTERN_TO_MAJOR[g.subPattern] || g.subPattern;
    if (selectedMajorSet.size && !selectedMajorSet.has(_normalizeMaxMajor(major))) continue;
    const group = _uniqueMovementGroup(g, seenMovements);
    if (group) _addMajorBucket(buckets, major, { type: 'starter', title: '오늘 스타터', group });
  }
  for (const g of weakCoachGroups || []) {
    const major = SUBPATTERN_TO_MAJOR[g.subPattern] || g.subPattern;
    if (selectedMajorSet.size && !selectedMajorSet.has(_normalizeMaxMajor(major))) continue;
    const group = _uniqueMovementGroup(g, seenMovements);
    if (group) _addMajorBucket(buckets, major, { type: 'weak', title: `약점 전담 · ${g.subPatternLabel}`, group });
  }
  for (const g of _curateBalanceGroups(balanceGroups)) {
    const major = SUBPATTERN_TO_MAJOR[g.subPattern] || g.subPattern;
    if (selectedMajorSet.size && !selectedMajorSet.has(_normalizeMaxMajor(major))) continue;
    const group = _uniqueMovementGroup(g, seenMovements);
    if (group) _addMajorBucket(buckets, major, { type: 'balance', title: `균형보강 · ${g.subPatternLabel}`, group });
  }

  const orderedMajors = [...new Set([...majorOrder, ...buckets.keys()])].filter(m => buckets.has(m));
  const outOfScopeHtml = (outOfScopeWeakGroups || []).length ? `
    <details class="wt-max-outscope">
      <summary>선택 밖 약점 추천 ${outOfScopeWeakGroups.length}개</summary>
      <div class="wt-max-rec-grid">
        ${outOfScopeWeakGroups.map(g => _renderMaxExerciseChips(g.exercises, {
          weakPart: g.subPattern,
          kind: 'weak_focus',
          group: g,
          meta,
        })).join('')}
      </div>
    </details>
  ` : '';
  if (!orderedMajors.length) return outOfScopeHtml;

  return `
    <div class="wt-max-by-major">
      ${orderedMajors.map(major => `
        <section class="wt-max-major-section">
          <div class="wt-max-major-section-head">
            <span>${_esc(MAJOR_LABEL[major] || major)}</span>
            <small>${buckets.get(major).length}개 전략</small>
          </div>
          <div class="wt-max-source-list">
            ${buckets.get(major).map(item => `
              <div class="wt-max-source-card wt-max-source-card--${_esc(item.type)}">
                <div class="wt-max-source-title">${_esc(item.title)}</div>
                ${item.type === 'fixed'
                  ? `<div class="wt-max-fixed-list">${_renderFixedCardsForMajor(item.fixed, takenIds, meta)}</div>`
                  : `<div class="wt-max-rec-grid">${_renderMaxExerciseChips(item.group.exercises, {
                    weakPart: item.type === 'weak' ? item.group.subPattern : null,
                    kind: item.type === 'weak' ? 'weak_focus' : (item.type === 'balance' ? 'balance_gap' : 'starter'),
                    group: item.group,
                    meta,
                  })}</div>`}
              </div>
            `).join('')}
          </div>
        </section>
      `).join('')}
      ${outOfScopeHtml}
    </div>
  `;
}

function _formatMaxMajorCombo(majors = []) {
  const labels = [...new Set((majors || []).map(_normalizeMaxMajor).filter(Boolean))]
    .map(id => MAJOR_LABEL[id] || id);
  return labels.length ? labels.join(' + ') : '아직 선택 전';
}

function _renderMaxEntryMajorRows(selectedSet) {
  return MAJOR_PARTS.map(part => {
    const selected = selectedSet.has(part.id);
    return `
      <button type="button"
              class="wt-v4-major-chip${selected ? ' is-selected' : ''}"
              data-action="toggle-major-part"
              data-major-part="${_esc(part.id)}"
              aria-pressed="${selected ? 'true' : 'false'}"
              aria-label="${_esc(`${part.label} ${selected ? '선택 해제' : '선택'}`)}">
        <b>${_esc(part.label)}</b>
        <small>${_esc(part.coach)}</small>
      </button>
    `;
  }).join('');
}

function _renderMaxEntryBenchmarkPreview({ cycle = null, cache = {}, exList = [], todayKey = _todayKey(), isDraft = false } = {}) {
  const snapshot = cycle ? buildRenderedMaxCycleSnapshot({ cycle, cache, exList, todayKey }) : null;
  const rows = (snapshot?.benchmarks || []).slice(0, 5);
  if (!rows.length) {
    return `
      <section class="card wt-v4-accordion is-collapsed">
        <button type="button" class="card-head wt-v4-accordion-toggle" data-action="toggle-v4-accordion" aria-expanded="false">
          <div><b>오늘 열릴 벤치마크</b><span>선택한 부위의 벤치마크가 아직 없습니다.</span></div>
          <div class="badge warn wt-v4-accordion-label">펼치기</div>
        </button>
        <div class="wt-v4-accordion-body">
          <div class="coach">
            <b>시작 전 코치</b>
            <p>계획 조정에서 벤치마크를 1개만 연결하면, 오늘부터 이 카드 안에서 계획값과 이전 성공값을 바로 볼 수 있습니다.</p>
          </div>
        </div>
      </section>
    `;
  }
  const benchmarkRows = rows.map(b => {
    const track = b.activeTrack || snapshot.track || 'M';
    const planned = b.planned || {};
    const plannedKg = planned.plannedKg ?? planned.startKg ?? '-';
    const reps = planned.targetReps || (track === 'H' ? 6 : 12);
    const setCount = track === 'H' ? 3 : 4;
    const latest = b.latest ? `이전 ${b.latest.kg}kg x ${b.latest.reps} · ${_formatShortDate(b.latest.dateKey)}` : '이전 성공값 없음';
    const state = b.onPlan === false ? '조정' : '준비';
    return `
      <div class="bench">
        <div>
          <b>${_esc(b.label)}</b>
          <span>계획 ${_esc(plannedKg)}kg x ${_esc(reps)} · ${setCount}세트 · ${track === 'H' ? '강도' : '볼륨'} 트랙</span>
          <span>${_esc(latest)}</span>
        </div>
        <strong class="${b.onPlan === false ? 'warn' : ''}">${state}</strong>
      </div>
    `;
  }).join('');
  return `
    <section class="card wt-v4-accordion is-collapsed">
      <button type="button" class="card-head wt-v4-accordion-toggle" data-action="toggle-v4-accordion" aria-expanded="false">
        <div><b>오늘 열릴 벤치마크</b><span>모달을 열지 않고 이 카드 안에서 오늘 계획값을 확인합니다.</span></div>
        <div class="badge wt-v4-accordion-label">${rows.length}개 · 펼치기</div>
      </button>
      <div class="wt-v4-accordion-body">
        <div class="bench-list">${benchmarkRows}</div>
        <div class="coach">
          <b>오늘 시작 전 코치</b>
          <p>${isDraft ? '성장판 초안입니다. 시작하면 현재 선택 조합과 벤치마크가 저장됩니다.' : '벤치마크를 먼저 수행하고, 마지막 10분은 부족한 세부 부위 보강으로 이어가세요.'}</p>
        </div>
      </div>
    </section>
  `;
}

function _renderMaxTodayMajorGate({ selectedMajors = [], cycle = null, cache = {}, exList = [], todayKey = _todayKey(), isDraft = false } = {}) {
  const selectedSet = new Set((selectedMajors || []).map(_normalizeMaxMajor).filter(Boolean));
  const combo = _formatMaxMajorCombo([...selectedSet]);
  return `
    <section class="wt-v4-board wt-v4-major-gate wt-v4-entry" id="wt-max-cycle-card">
      <div class="topbar">
        <button type="button" class="icon" data-action="switch-normal-view" aria-label="일반 모드로">‹</button>
        <button type="button" class="title" data-action="open-max-plan-editor">
          <strong>테스트모드 시작</strong>
          <span>6주 성장판</span>
        </button>
        <button type="button" class="icon" data-action="open-max-plan-editor" aria-label="계획 조정">⋯</button>
      </div>

      <div class="section-label">오늘 선택한 부위 조합</div>
      <section class="card">
        <div class="card-head">
          <div>
            <b>${_esc(combo)}</b>
            <span>부위를 눌러 오늘 조합을 바꿉니다.</span>
          </div>
          <div class="badge ${selectedSet.size ? '' : 'muted'}">${selectedSet.size ? `${selectedSet.size}개 포함` : '선택 전'}</div>
        </div>
        <div class="wt-v4-major-list">${_renderMaxEntryMajorRows(selectedSet)}</div>
      </section>

      ${selectedSet.size
        ? _renderMaxEntryBenchmarkPreview({ cycle, cache, exList, todayKey, isDraft })
        : `<div class="wt-v4-last-ten">
            <div class="wt-v4-last-dot"></div>
            <div>
              <b>벤치마크는 선택한 부위만 표시</b>
              <span>선택 전에는 기본 가슴/등/하체 목록을 임의로 보여주지 않습니다.</span>
            </div>
          </div>`}

      <div class="next-actions">
        <button type="button" class="ghost" data-action="open-max-plan-editor">계획 조정</button>
        <button type="button" class="primary" data-action="confirm-max-majors" ${selectedSet.size ? '' : 'disabled'}>
          ${selectedSet.size ? '선택 조합으로 시작' : '부위를 선택하세요'}
        </button>
      </div>
    </section>
  `;
}

function _cycleForTodayMajors(cycle, majors, todayKey) {
  const majorSet = new Set([...(majors || [])].map(_normalizeMaxMajor).filter(Boolean));
  if (!majorSet.size) return null;
  const filtered = (cycle?.benchmarks || []).filter(b => majorSet.has(_normalizeMaxMajor(b.primaryMajor)));
  if (filtered.length) return { ...cycle, benchmarks: filtered };
  return createDefaultMaxCycle({
    todayKey,
    majors: [...majorSet],
    movements: MOVEMENTS,
    currentGymId: S?.workout?.currentGymId || getExpertPreset()?.currentGymId || null,
    allowFallback: false,
  });
}

// ── 메인: 맥스 모드 카드 렌더 ─────────────────────────────────────
// renderExpertTopArea 에서 mode==='max' && _expertViewShown 분기 시 호출.
// host element를 받아 innerHTML 을 구성. 세그먼트 + 카드를 한 번에 채움.
export function renderMaxCard(host) {
  if (!host) return;

  // 오늘 세션의 majors 자동 감지 — Max는 looser 감지(빈 세트도 인정)
  const todayKey = _todayKey();
  const cache = getCache();
  const exList = getExList();
  const meta = _ensureMaxMeta();
  const selectedMajors = Array.isArray(meta.selectedMajors)
    ? meta.selectedMajors.map(_normalizeMaxMajor).filter(Boolean)
    : [];
  const comparisonCache = overlayCurrentWorkoutDay(cache, todayKey, S?.workout?.exercises || []);
  const majors = new Set(selectedMajors);
  if (meta.majorGateOpen || majors.size === 0) {
    const savedCycleForGate = _getMaxCycleSafe();
    const cycleDraftForGate = majors.size
      ? (savedCycleForGate || createDefaultMaxCycle({
        todayKey,
        majors: [...majors],
        movements: MOVEMENTS,
        currentGymId: S?.workout?.currentGymId || getExpertPreset()?.currentGymId || null,
        allowFallback: false,
      }))
      : null;
    const todayCycleForGate = majors.size && cycleDraftForGate
      ? _cycleForTodayMajors(cycleDraftForGate, majors, todayKey)
      : null;
    host.innerHTML = _renderMaxTodayMajorGate({
      selectedMajors,
      cycle: todayCycleForGate,
      cache: comparisonCache,
      exList,
      todayKey,
      isDraft: !savedCycleForGate,
    });
    _bindMaxHost(host);
    _ensureWeakTimerTick();
    return;
  }
  const savedCycle = _getMaxCycleSafe();
  const cycleDraft = savedCycle || createDefaultMaxCycle({
    todayKey,
    majors: [...majors],
    movements: MOVEMENTS,
    currentGymId: S?.workout?.currentGymId || getExpertPreset()?.currentGymId || null,
    allowFallback: false,
  });
  const todayCycle = _cycleForTodayMajors(cycleDraft, majors, todayKey);
  const cycleHtml = renderMaxCycleDashboard({
    cycle: todayCycle,
    cache: comparisonCache,
    exList,
    todayKey,
    isDraft: !savedCycle,
    majors: [...majors],
    history: getMaxCycleHistory(),
  });
  host.innerHTML = cycleHtml;
  _bindMaxHost(host);
  _ensureWeakTimerTick();
  return;
}

function _toggleV4Accordion(btn) {
  const card = btn?.closest?.('.wt-v4-accordion');
  if (!card) return;
  const label = btn.querySelector('.wt-v4-accordion-label');
  if (label && !label.dataset.collapsedLabel) {
    label.dataset.collapsedLabel = (label.textContent || '').trim() || '펼치기';
  }
  const expanded = !card.classList.toggle('is-collapsed');
  btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  if (label) label.textContent = expanded ? '접기' : (label.dataset.collapsedLabel || '펼치기');
}

function _bindMaxHost(host) {
  if (!host) return;
  // 칩 onclick 이벤트 위임 (innerHTML 갱신 후에도 살아있도록 host 단위로 1회만 바인딩)
  if (!host.dataset.maxBound) {
    host.dataset.maxBound = '1';
    host.addEventListener('click', (e) => {
      const accordionBtn = e.target.closest('[data-action="toggle-v4-accordion"]');
      if (accordionBtn) {
        _toggleV4Accordion(accordionBtn);
        return;
      }
      const btn = e.target.closest('[data-action="apply-max"]');
      if (btn) {
        const movId = btn.getAttribute('data-movement-id');
        const weakPart = btn.getAttribute('data-weak-part') || null;
        const recMeta = {
          kind: btn.getAttribute('data-rec-kind') || 'starter',
          reason: btn.getAttribute('data-rec-reason') || '',
        };
        if (movId) applyMaxSuggestion(movId, weakPart, recMeta).catch(err => console.warn('[applyMaxSuggestion]:', err));
        return;
      }
      const adjustBtn = e.target.closest('[data-action="adjust-max"]');
      if (adjustBtn) {
        const movId = adjustBtn.getAttribute('data-movement-id');
        const weakPart = adjustBtn.getAttribute('data-weak-part') || null;
        const recMeta = {
          kind: adjustBtn.getAttribute('data-rec-kind') || 'starter',
          reason: adjustBtn.getAttribute('data-rec-reason') || '',
        };
        if (movId) openMaxRecAdjustModal(movId, weakPart, recMeta);
        return;
      }
      const rejectBtn = e.target.closest('[data-action="reject-max"]');
      if (rejectBtn) {
        rejectMaxSuggestion(rejectBtn.getAttribute('data-rec-id'), rejectBtn.getAttribute('data-movement-id'));
        return;
      }
      if (e.target.closest('[data-action="open-blueprint"]')) {
        openMaxBlueprintModal();
        return;
      }
      if (e.target.closest('[data-action="start-max-cycle"]')) {
        startMaxCycle().catch(err => console.warn('[startMaxCycle]:', err));
        return;
      }
      if (e.target.closest('[data-action="switch-normal-view"]')) {
        import('../expert.js')
          .then(module => module.wtExcSwitchToNormalView())
          .catch(err => console.warn('[switchNormalView]:', err));
        return;
      }
      if (e.target.closest('[data-action="clear-max-major"]')) {
        clearMaxMajorPart();
        return;
      }
      if (e.target.closest('[data-action="confirm-max-majors"]')) {
        confirmMaxMajorParts();
        return;
      }
      if (e.target.closest('[data-action="start-max-session"]')) {
        import('../exercises.js')
          .then(module => module.wtOpenExercisePicker())
          .catch(err => {
            console.warn('[startMaxSession.openPicker]:', err);
            _toast('종목 추가 버튼을 눌러 오늘 운동을 선택하세요.', 'info');
          });
        return;
      }
      const liftToggle = e.target.closest('[data-action="toggle-max-lift"]');
      if (liftToggle) {
        liftToggle.closest('.wt-v4-lift')?.classList.toggle('is-expanded');
        liftToggle.textContent = liftToggle.closest('.wt-v4-lift')?.classList.contains('is-expanded') ? '접기' : '상세';
        return;
      }
      const trackBtn = e.target.closest('[data-action="set-max-track"]');
      if (trackBtn) {
        setMaxCycleTrack(trackBtn.getAttribute('data-track')).catch(err => console.warn('[setMaxCycleTrack]:', err));
        return;
      }
      const rowTrackBtn = e.target.closest('[data-action="set-max-benchmark-track"]');
      if (rowTrackBtn) {
        setMaxBenchmarkTrack(rowTrackBtn.getAttribute('data-benchmark-id'), rowTrackBtn.getAttribute('data-track'))
          .catch(err => console.warn('[setMaxBenchmarkTrack]:', err));
        return;
      }
      const weightAdjustBtn = e.target.closest('[data-action="adjust-max-weight"]');
      if (weightAdjustBtn) {
        adjustMaxBenchmarkWeight(
          weightAdjustBtn.getAttribute('data-benchmark-id'),
          Number(weightAdjustBtn.getAttribute('data-delta')) || 0,
        ).catch(err => console.warn('[adjustMaxBenchmarkWeight]:', err));
        return;
      }
      const adjustOpen = e.target.closest('[data-action="open-max-adjust"]');
      if (adjustOpen) {
        openMaxAdjustSheet(adjustOpen.getAttribute('data-benchmark-id'));
        return;
      }
      const benchmarkEditorOpen = e.target.closest('[data-action="open-max-benchmark-editor"]');
      if (benchmarkEditorOpen) {
        const benchmarkId = benchmarkEditorOpen.getAttribute('data-benchmark-id');
        openMaxPlanEditorSheet({
          focusBenchmarkId: benchmarkId,
          focusAddBenchmark: !benchmarkId,
        });
        return;
      }
      if (e.target.closest('[data-action="open-max-cycle-board"]')) {
        openMaxCycleBoardSheet();
        return;
      }
      if (e.target.closest('[data-action="open-max-plan-editor"]')) {
        openMaxPlanEditorSheet();
        return;
      }
      if (e.target.closest('[data-action="close-max-sheet"]')) {
        closeMaxV4Sheet();
        return;
      }
      if (e.target.closest('[data-action="settle-max-cycle"]')) {
        openMaxSettleSheet();
        return;
      }
      if (e.target.closest('[data-action="open-equipment-pool"]')) {
        openMaxEquipmentPoolModal().catch(err => console.warn('[openMaxEquipmentPoolModal]:', err));
        return;
      }
      const weakBtn = e.target.closest('[data-action="toggle-weak-part"]');
      if (weakBtn) {
        toggleMaxWeakPart(weakBtn.getAttribute('data-weak-part'));
        return;
      }
      const typeBtn = e.target.closest('[data-action="set-session-type"]');
      if (typeBtn) {
        setMaxSessionType(typeBtn.getAttribute('data-session-type'));
        return;
      }
      const majorBtn = e.target.closest('[data-action="set-major-part"]');
      if (majorBtn) {
        setMaxMajorPart(majorBtn.getAttribute('data-major-part'));
        return;
      }
      const toggleMajorBtn = e.target.closest('[data-action="toggle-major-part"]');
      if (toggleMajorBtn) {
        toggleMaxMajorPart(toggleMajorBtn.getAttribute('data-major-part'));
        return;
      }
      if (e.target.closest('[data-action="toggle-weak-timer"]')) {
        toggleMaxWeakBlockTimer();
      }
    });
  }
}

function _formatShortDate(key) {
  // YYYY-MM-DD → M/D
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(key);
  if (!m) return key;
  return `${parseInt(m[1],10)}/${parseInt(m[2],10)}`;
}

function _keyFromDate(d) {
  return dateKey(d.getFullYear(), d.getMonth(), d.getDate());
}

function _weekStartKey(key) {
  const d = _dateFromKey(key);
  if (!d) return key;
  const day = d.getDay();
  const mondayOffset = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + mondayOffset);
  return _keyFromDate(d);
}

function _countMajorWorkSets(day, major, exList = getExList()) {
  const exById = new Map((exList || []).map(e => [e.id, e]));
  let count = 0;
  for (const entry of day?.exercises || []) {
    const ex = exById.get(entry.exerciseId);
    const mov = MOVEMENTS.find(m => m.id === (entry.movementId || ex?.movementId));
    const entryMajor = _normalizeMaxMajor(mov?.primary || entry.muscleId || ex?.muscleId);
    if (entryMajor !== major) continue;
    count += _workSetsOnly(entry.sets || []).length;
  }
  return count;
}

function _buildMainLiftProgress(cache = getCache(), exList = getExList()) {
  const exById = new Map((exList || []).map(e => [e.id, e]));
  const liftMovements = {
    bench: 'barbell_bench',
    squat: 'back_squat',
    deadlift: 'deadlift',
    ohp: 'ohp',
  };
  return Object.entries(liftMovements).map(([lift, movementId]) => {
    const points = [];
    for (const [key, day] of Object.entries(cache || {})) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) continue;
      let best = 0;
      for (const entry of day?.exercises || []) {
        const ex = exById.get(entry.exerciseId);
        const entryMovementId = entry.movementId || ex?.movementId;
        if (entryMovementId !== movementId) continue;
        for (const set of _workSetsOnly(entry.sets || [])) {
          best = Math.max(best, _setE1rm(set));
        }
      }
      if (best > 0) points.push({ dateKey: key, e1rm: Math.round(best * 10) / 10 });
    }
    points.sort((a, b) => a.dateKey.localeCompare(b.dateKey));
    const recent = points.slice(-6);
    const first = recent[0]?.e1rm || 0;
    const last = recent[recent.length - 1]?.e1rm || 0;
    return { lift, movementId, points: recent, delta: Math.round((last - first) * 10) / 10 };
  }).filter(row => row.points.length >= 2);
}

function _buildMaxPlanSnapshot({ cache = getCache(), todayKey = _todayKey(), majors = new Set(), exList = getExList() } = {}) {
  const activeMajors = [...majors].map(_normalizeMaxMajor).filter(Boolean);
  const plan = _getMaxPlan(todayKey);
  const weekStart = _weekStartKey(todayKey);
  const datedKeys = Object.keys(cache || {}).filter(k => /^\d{4}-\d{2}-\d{2}$/.test(k)).sort();
  const firstKey = datedKeys.find(key => (cache[key]?.exercises || []).length) || weekStart;
  const cycleStart = plan.startDate || _weekStartKey(firstKey);
  const weeks = Math.max(4, Math.min(12, Number(plan.weeks) || 8));
  const weekIndex = Math.max(1, Math.min(weeks, Math.floor(((_dateFromKey(todayKey)?.getTime() || 0) - (_dateFromKey(cycleStart)?.getTime() || 0)) / 604800000) + 1));
  const rows = activeMajors.map(major => {
    const recentKeys = Object.keys(cache || {})
      .filter(k => /^\d{4}-\d{2}-\d{2}$/.test(k) && k < todayKey)
      .sort((a, b) => b.localeCompare(a))
      .slice(0, 28);
    const recentSets = recentKeys.reduce((sum, key) => sum + _countMajorWorkSets(cache[key], major, exList), 0);
    const recentWeeklyAvg = Math.round((recentSets / 4) * 10) / 10;
    const savedTarget = Number(plan.targetSetsByMajor?.[major]) || 0;
    const target = savedTarget || Math.max(6, Math.min(18, Math.round((recentWeeklyAvg || 8) + 2)));
    const actual = Object.entries(cache || {})
      .filter(([key]) => /^\d{4}-\d{2}-\d{2}$/.test(key) && key >= weekStart && key <= todayKey)
      .reduce((sum, [, day]) => sum + _countMajorWorkSets(day, major, exList), 0);
    const pct = target > 0 ? Math.min(160, Math.round((actual / target) * 100)) : 0;
    return { major, label: MAJOR_LABEL[major] || major, target, actual, pct };
  });
  return {
    framework: plan.framework || 'adaptive_volume',
    label: _frameworkMeta(plan.framework).label,
    weekIndex,
    weeks,
    sessionsPerWeek: Number(plan.sessionsPerWeek) || 5,
    deloadWeek: Number(plan.deloadWeek) || weeks,
    lifts: plan.lifts || {},
    liftProgress: _buildMainLiftProgress(cache, exList),
    rows,
  };
}

function _renderMaxPlanCard(snapshot) {
  if (!snapshot?.rows?.length) return '';
  const totalTarget = snapshot.rows.reduce((sum, r) => sum + r.target, 0);
  const totalActual = snapshot.rows.reduce((sum, r) => sum + r.actual, 0);
  const headline = `Week ${snapshot.weekIndex}/${snapshot.weeks} · 계획 ${totalTarget}세트 중 ${totalActual}세트 완료`;
  return `
    <div class="wt-exc wt-max-card wt-max-plan-card">
      <div class="wt-exc-head">
        <div class="wt-exc-title">8주 청사진</div>
        <button type="button" class="wt-max-plan-edit" data-action="open-blueprint">설정</button>
      </div>
      <div class="wt-max-plan-body">
        <div class="wt-max-plan-headline">${_esc(headline)}</div>
        <div class="wt-max-plan-bars">
          ${snapshot.rows.map(row => `
            <div class="wt-max-plan-row">
              <div class="wt-max-plan-row-top">
                <span>${_esc(row.label)}</span>
                <small>${row.actual}/${row.target}세트</small>
              </div>
              <div class="wt-max-plan-track" aria-label="${_esc(row.label)} 계획 대비 ${row.pct}%">
                <span style="width:${Math.min(100, row.pct)}%"></span>
              </div>
            </div>
          `).join('')}
        </div>
        ${_renderMaxLiftPlan(snapshot)}
        ${_renderMaxLiftProgress(snapshot)}
        <div class="wt-max-plan-note">${_esc(_frameworkMeta(snapshot.framework).copy)} · 다음 디로드 ${snapshot.deloadWeek}주차</div>
      </div>
    </div>
  `;
}

function _renderMaxLiftPlan(snapshot) {
  if (!['wendler531', 'hybrid'].includes(snapshot.framework)) return '';
  const liftRows = [
    ['bench', '벤치'],
    ['squat', '스쿼트'],
    ['deadlift', '데드'],
    ['ohp', 'OHP'],
  ].filter(([key]) => Number(snapshot.lifts?.[key]?.tm) > 0);
  if (!liftRows.length) return `
    <div class="wt-max-lift-empty">5/3/1 처방을 쓰려면 청사진 설정에서 Training Max를 입력하세요.</div>
  `;
  return `
    <div class="wt-max-lift-plan">
      ${liftRows.map(([key, label]) => {
        const tm = Number(snapshot.lifts[key].tm) || 0;
        const sets = _wendlerWeekSets(tm, snapshot.weekIndex);
        return `
          <div class="wt-max-lift-row">
            <span>${_esc(label)}</span>
            <small>TM ${tm}kg · ${sets.map(s => `${s.kg}x${s.reps}`).join(' / ')}</small>
          </div>
        `;
      }).join('')}
    </div>
  `;
}

function _renderMaxLiftProgress(snapshot) {
  const labels = { bench: '벤치', squat: '스쿼트', deadlift: '데드', ohp: 'OHP' };
  if (!snapshot?.liftProgress?.length) return '';
  return `
    <div class="wt-max-progress-panel">
      <div class="wt-max-progress-title">수행능력 추이</div>
      ${snapshot.liftProgress.map(row => {
        const max = Math.max(...row.points.map(p => p.e1rm));
        const min = Math.min(...row.points.map(p => p.e1rm));
        const span = Math.max(1, max - min);
        return `
          <div class="wt-max-progress-row">
            <div class="wt-max-progress-row-top">
              <span>${_esc(labels[row.lift] || row.lift)}</span>
              <small>${row.delta >= 0 ? '+' : ''}${row.delta}kg</small>
            </div>
            <div class="wt-max-progress-dots">
              ${row.points.map(p => `<i style="height:${Math.max(10, Math.round(((p.e1rm - min) / span) * 28) + 8)}px" title="${_esc(p.dateKey)} ${p.e1rm}kg"></i>`).join('')}
            </div>
          </div>
        `;
      }).join('')}
    </div>
  `;
}

export async function startMaxCycle() {
  const todayKey = _todayKey();
  const meta = _ensureMaxMeta();
  const selectedMajors = Array.isArray(meta.selectedMajors)
    ? meta.selectedMajors.map(_normalizeMaxMajor).filter(Boolean)
    : [];
  const day = getCache()[todayKey] || { exercises: S?.workout?.exercises || [] };
  const detectedMajors = detectMaxMajorsLoose(day, getExList(), MOVEMENTS, S?.workout?.exercises || []);
  const majors = selectedMajors.length ? selectedMajors : [...detectedMajors];
  if (!majors.length) {
    _toast('오늘 할 큰 부위를 먼저 선택하세요', 'warning');
    _scheduleExpertTopAreaRender();
    return;
  }
  const cycle = createDefaultMaxCycle({
    todayKey,
    majors,
    movements: _movementsForPlanEditor(),
    currentGymId: S?.workout?.currentGymId || getExpertPreset()?.currentGymId || null,
    allowFallback: false,
  });
  cycle.status = 'active';
  await _saveMaxCycleSafe(cycle);
  _toast('6주 성장판을 시작했어요', 'success');
  _scheduleExpertTopAreaRender();
}

function _cycleOrDraft() {
  const todayKey = _todayKey();
  const meta = _ensureMaxMeta();
  const selectedMajors = Array.isArray(meta.selectedMajors)
    ? meta.selectedMajors.map(_normalizeMaxMajor).filter(Boolean)
    : [];
  return _getMaxCycleSafe() || createDefaultMaxCycle({
    todayKey,
    majors: selectedMajors,
    movements: _movementsForPlanEditor(),
    currentGymId: S?.workout?.currentGymId || getExpertPreset()?.currentGymId || null,
    allowFallback: false,
  });
}

function _exercisePrimaryMajor(ex, movement = null) {
  const muscleIds = Array.isArray(ex?.muscleIds) && ex.muscleIds.length
    ? ex.muscleIds
    : (ex?.muscleId ? [ex.muscleId] : []);
  return _normalizeMaxMajor(muscleIds[0])
    || _normalizeMaxMajor(movement?.primary || movement?.subPattern)
    || 'chest';
}

function _exerciseSourceLabel(ex, movement = null, gymId = null) {
  const category = _canonicalEquipmentCategory(movement?.equipment_category, ex?.category);
  const tags = Array.isArray(ex?.gymTags) ? ex.gymTags : [];
  const sharedByCategory = ['barbell', 'dumbbell', 'bodyweight'].includes(category);
  if (sharedByCategory || tags.includes('*') || (!ex?.gymId && !ex?.primaryGymId)) {
    return `공통 · ${CAT_LABEL[category] || category || '기본'}`;
  }
  const gymRef = ex?.gymId || ex?.primaryGymId || tags.find(tag => tag && tag !== '*') || gymId || null;
  const gym = (getGyms() || []).find(g => g.id === gymRef) || null;
  return `${gym?.name || '헬스장 전용'} · ${CAT_LABEL[category] || category || '기구'}`;
}

function _exerciseOptionValue(option) {
  if (!option) return '';
  if (option.exerciseId) return option.exerciseId;
  if (option.movementId) return `movement:${option.movementId}`;
  return option.id || '';
}

function _benchmarkGrowthKg(major, step = 2.5) {
  const s = Number(step) > 0 ? Number(step) : 2.5;
  const base = major === 'lower' || major === 'glute' ? 5 : 2.5;
  return Math.max(s, base);
}

function _recentBenchmarkSets({ exerciseId = null, movementId = null, todayKey = _todayKey(), limitSessions = 8 } = {}) {
  const cache = getCache();
  const keys = Object.keys(cache || {})
    .filter(key => /^\d{4}-\d{2}-\d{2}$/.test(key) && (!todayKey || key < todayKey))
    .sort((a, b) => b.localeCompare(a));
  const exact = [];
  const legacy = [];
  const exactDates = new Set();
  const legacyDates = new Set();
  for (const key of keys) {
    const day = cache?.[key] || {};
    let exactHit = false;
    let legacyHit = false;
    for (const entry of day.exercises || []) {
      const isExact = !!exerciseId && entry.exerciseId === exerciseId;
      const isLegacyMovement = !exerciseId && !!movementId && entry.movementId === movementId;
      const isOrphanMovement = !!exerciseId && !!movementId && !entry.exerciseId && entry.movementId === movementId;
      if (!isExact && !isLegacyMovement && !isOrphanMovement) continue;
      for (const set of _workSetsOnly(entry.sets || [])) {
        const kg = Number(set.kg) || 0;
        const reps = Number(set.reps) || 0;
        if (kg <= 0 || reps <= 0) continue;
        const row = { ...set, kg, reps, dateKey: key, e1rm: _setE1rm(set) };
        if (isExact) {
          exact.push(row);
          exactHit = true;
        } else {
          legacy.push(row);
          legacyHit = true;
        }
      }
    }
    if (exactHit) exactDates.add(key);
    if (legacyHit) legacyDates.add(key);
    if (exactDates.size >= limitSessions) break;
  }
  if (exact.length) return { sets: exact, source: 'exact', sessions: exactDates.size };
  return { sets: legacy, source: legacy.length ? 'legacy' : 'empty', sessions: legacyDates.size };
}

function _inverseEpleyKg(e1rm, reps, step = 2.5, effort = 1) {
  const max = Number(e1rm) || 0;
  const r = Math.max(1, Number(reps) || 1);
  if (max <= 0) return 0;
  return _roundToStep((max / (1 + r / 30)) * effort, step);
}

function _benchmarkDefaultsForExercise(ex, movement = null, primary = null) {
  const major = _normalizeMaxMajor(primary || movement?.primary || ex?.muscleId) || 'chest';
  const step = Math.max(0.5, Number(ex?.incrementKg) || Number(movement?.stepKg) || 2.5);
  const growth = _benchmarkGrowthKg(major, step);
  const recent = _recentBenchmarkSets({
    exerciseId: ex?.id || null,
    movementId: ex?.movementId || movement?.id || null,
  });
  const sets = recent.sets || [];
  const best = [...sets].sort((a, b) => b.e1rm - a.e1rm || b.kg - a.kg)[0] || null;
  const volumeExact = sets
    .filter(s => Number(s.reps) >= 12)
    .sort((a, b) => b.kg - a.kg || b.e1rm - a.e1rm)[0] || null;
  const volumeNear = sets
    .filter(s => Number(s.reps) >= 10)
    .sort((a, b) => b.e1rm - a.e1rm || b.kg - a.kg)[0] || null;
  const heavyExact = sets
    .filter(s => Number(s.reps) >= 3 && Number(s.reps) <= 8)
    .sort((a, b) => b.e1rm - a.e1rm || b.kg - a.kg)[0] || null;

  const fallbackStart = major === 'lower' ? 100 : (major === 'back' ? 60 : (major === 'shoulder' ? 25 : 40));
  const volumeStart = volumeExact
    ? _roundToStep(volumeExact.kg, step)
    : (volumeNear
      ? _inverseEpleyKg(volumeNear.e1rm, 12, step, 0.98)
      : (best ? _inverseEpleyKg(best.e1rm, 12, step, 0.96) : fallbackStart));
  let intensityStart = heavyExact
    ? _roundToStep(heavyExact.kg, step)
    : (best ? _inverseEpleyKg(best.e1rm, 6, step, 0.95) : _roundToStep(volumeStart + step * 2, step));
  if (intensityStart <= volumeStart && volumeStart > 0) intensityStart = _roundToStep(volumeStart + step, step);

  const mStart = Math.max(0, _roundToStep(volumeStart, step));
  const hStart = Math.max(0, _roundToStep(intensityStart, step));
  const sourceLabel = recent.source === 'exact'
    ? `최근 ${recent.sessions}회 기록 기반`
    : (recent.source === 'legacy' ? '동작 기록 기반' : '기록 부족 · 기본값');
  return {
    startKg: mStart,
    targetKg: _roundToStep(mStart + growth, step),
    incrementKg: step,
    source: recent.source,
    sourceLabel,
    sessions: recent.sessions,
    tracks: {
      M: {
        startKg: mStart,
        targetKg: _roundToStep(mStart + growth, step),
        incrementKg: step,
        startReps: 12,
        targetReps: 12,
        enabled: true,
      },
      H: {
        startKg: hStart,
        targetKg: _roundToStep(hStart + growth, step),
        incrementKg: step,
        startReps: 8,
        targetReps: 6,
        enabled: true,
      },
    },
  };
}

function _currentMaxPlanGymId() {
  return document.getElementById('max-plan-gym-id')?.value
    || S?.workout?.currentGymId
    || getExpertPreset()?.currentGymId
    || null;
}

function _activeEquipmentForPlanGym(gymId) {
  try {
    return typeof getActiveEquipmentForGym === 'function'
      ? getActiveEquipmentForGym(gymId)
      : [];
  } catch (err) {
    console.warn('[maxPlan.equipment.active]:', err);
    return [];
  }
}

function _equipmentStepKg(item = {}, movement = null) {
  const variations = item?.variations || {};
  return Number(variations.stepKg)
    || Number(variations.weightStack?.step)
    || Number(variations.weights?.step)
    || Number(movement?.stepKg)
    || 2.5;
}

function _equipmentSourceLabel(item = null, gymId = null) {
  if (!item) return '';
  const category = _canonicalEquipmentCategory(item.category);
  if (item.scope === 'gym') {
    const ownerGymId = item.ownerGymId || item.gymId || gymId || null;
    const gym = (getGyms() || []).find(g => g.id === ownerGymId) || null;
    return `${gym?.name || '헬스장 전용'} · ${item.name || CAT_LABEL[category] || category || '기구'}`;
  }
  return `활성 공통 · ${item.name || CAT_LABEL[category] || category || '기구'}`;
}

function _equipmentCategoryOptions(selected = 'machine') {
  return ['machine', 'cable', 'smith', 'barbell', 'dumbbell', 'bodyweight']
    .map(category => `<option value="${_esc(category)}" ${category === selected ? 'selected' : ''}>${_esc(CAT_LABEL[category] || category)}</option>`)
    .join('');
}

const PLAN_EQUIPMENT_CATEGORIES = new Set(['barbell', 'dumbbell', 'bodyweight', 'cable', 'smith', 'machine']);

function _canonicalEquipmentCategory(...values) {
  let fallback = '';
  for (const value of values) {
    const normalized = normalizeEquipmentCategory(value);
    if (!normalized) continue;
    if (!fallback) fallback = normalized;
    if (PLAN_EQUIPMENT_CATEGORIES.has(normalized)) return normalized;
  }
  return fallback;
}

function _movementsForPlanEditor() {
  const gymId = _currentMaxPlanGymId();
  const exList = getExList();
  const activeEquipment = _activeEquipmentForPlanGym(gymId);
  const seeds = buildMaxPlanMovementOptionSeeds({
    exList,
    movements: MOVEMENTS,
    activeEquipment,
    currentGymId: gymId,
  });
  const options = [];
  for (const seed of seeds) {
    const ex = seed.exercise || {};
    const mov = seed.movement || MOVEMENTS.find(m => m.id === ex.movementId) || null;
    if (!mov?.id) continue;
    const primary = _exercisePrimaryMajor(ex, mov);
    const category = _canonicalEquipmentCategory(mov?.equipment_category, seed.equipment?.category, ex.category);
    const sourceExercise = seed.kind === 'movement'
      ? {
        id: null,
        movementId: mov.id,
        name: mov.nameKo,
        category,
        incrementKg: _equipmentStepKg(seed.equipment, mov),
      }
      : ex;
    const benchmarkDefaults = _benchmarkDefaultsForExercise(sourceExercise, mov, primary);
    const sourceLabel = seed.equipment
      ? _equipmentSourceLabel(seed.equipment, gymId)
      : _exerciseSourceLabel(ex, mov, gymId);
    options.push({
      ...(mov || {}),
      id: ex.id || `movement:${mov.id}`,
      exerciseId: ex.id || null,
      movementId: ex.movementId || mov.id,
      nameKo: ex.name || mov.nameKo || mov.id,
      originalNameKo: mov?.nameKo || '',
      primary,
      subPattern: (Array.isArray(ex.muscleIds) && ex.muscleIds[0]) || mov?.subPattern || ex.muscleId || null,
      equipment_category: category || mov?.equipment_category || 'custom',
      category: category || null,
      movementEquipmentCategory: _canonicalEquipmentCategory(mov?.equipment_category),
      stepKg: Number(ex.incrementKg) > 0 ? Number(ex.incrementKg) : _equipmentStepKg(seed.equipment, mov),
      gymId: ex.gymId || null,
      primaryGymId: ex.primaryGymId || null,
      gymTags: Array.isArray(ex.gymTags) ? ex.gymTags : (seed.equipment?.scope === 'gym' && gymId ? [gymId] : ['*']),
      equipmentPoolId: seed.equipment?.id || null,
      benchmarkDefaults,
      optionLabel: `${MAJOR_LABEL[primary] || primary || '기타'} · ${ex.name || mov.nameKo || mov.id} · ${sourceLabel}`,
    });
  }
  return dedupeMaxBenchmarkOptions(options, { currentGymId: gymId })
    .sort((a, b) => String(a.optionLabel).localeCompare(String(b.optionLabel)));
}

function _findCycleBenchmark(cycle, benchmarkId) {
  return (cycle?.benchmarks || []).find(b => b.id === benchmarkId) || null;
}

export async function setMaxCycleTrack(track) {
  const requestedTrack = track === 'H' ? 'H' : 'M';
  const current = normalizeMaxCycleTracks(_cycleOrDraft()) || {};
  const hasAnyIntensity = (current.benchmarks || []).some(b => isMaxTrackEnabled(b, 'H'));
  const nextTrack = requestedTrack === 'H' && !hasAnyIntensity ? 'M' : requestedTrack;
  const cycle = { ...current, status: 'active', todayTrack: nextTrack };
  await _saveMaxCycleSafe(cycle);
  _scheduleExpertTopAreaRender();
}

export async function setMaxBenchmarkTrack(benchmarkId, track) {
  const requestedTrack = track === 'H' ? 'H' : 'M';
  const cycle = normalizeMaxCycleTracks(_cycleOrDraft()) || {};
  const benchmark = _findCycleBenchmark(cycle, benchmarkId);
  const nextTrack = requestedTrack === 'H' && !isMaxTrackEnabled(benchmark, 'H') ? 'M' : requestedTrack;
  const todayKey = _todayKey();
  const next = {
    ...cycle,
    status: 'active',
    todayTracks: {
      ...(cycle.todayTracks || {}),
      [todayKey]: {
        ...(cycle.todayTracks?.[todayKey] || {}),
        [benchmarkId]: nextTrack,
      },
    },
  };
  await _saveMaxCycleSafe(next);
  _scheduleExpertTopAreaRender();
}

export async function adjustMaxBenchmarkWeight(benchmarkId, deltaKg) {
  const cycle = _cycleOrDraft();
  const todayKey = _todayKey();
  const snapshot = buildRenderedMaxCycleSnapshot({
    cycle,
    cache: getCache(),
    exList: getExList(),
    todayKey,
  });
  const row = (snapshot?.benchmarks || []).find(b => b.id === benchmarkId);
  if (!row) return;
  const activeTrack = row.activeTrack || snapshot.track || 'M';
  const key = `${benchmarkId}:${activeTrack}`;
  const current = Number(cycle.todayOverrides?.[todayKey]?.[key]?.kg)
    || Number(cycle.todayOverrides?.[todayKey]?.[benchmarkId]?.kg)
    || row.planned.plannedKg;
  const step = Number(row.planned?.incrementKg) > 0 ? Number(row.planned.incrementKg) : 2.5;
  const delta = Number(deltaKg) || 0;
  const nextKg = Math.max(0, Math.round((current + delta) / step) * step);
  const next = {
    ...cycle,
    status: 'active',
    todayOverrides: {
      ...(cycle.todayOverrides || {}),
      [todayKey]: {
        ...(cycle.todayOverrides?.[todayKey] || {}),
        [key]: {
          kg: Math.round(nextKg * 10) / 10,
          track: activeTrack,
          scope: cycle.todayOverrides?.[todayKey]?.[key]?.scope || 'today',
          updatedAt: Date.now(),
        },
      },
    },
  };
  await _saveMaxCycleSafe(next);
  _scheduleExpertTopAreaRender();
}

export async function setMaxBenchmarkWeight(benchmarkId, kg) {
  const cycle = _cycleOrDraft();
  const todayKey = _todayKey();
  const snapshot = buildRenderedMaxCycleSnapshot({
    cycle,
    cache: getCache(),
    exList: getExList(),
    todayKey,
  });
  const row = (snapshot?.benchmarks || []).find(b => b.id === benchmarkId);
  if (!row) return;
  const raw = Number(kg);
  if (!Number.isFinite(raw) || raw <= 0) {
    _toast('무게를 숫자로 입력하세요', 'warning');
    return;
  }
  const step = Number(row.planned?.incrementKg) > 0 ? Number(row.planned.incrementKg) : 2.5;
  const nextKg = Math.max(0, Math.round(raw / step) * step);
  const activeTrack = row.activeTrack || snapshot.track || 'M';
  const key = `${benchmarkId}:${activeTrack}`;
  const next = {
    ...cycle,
    status: 'active',
    todayOverrides: {
      ...(cycle.todayOverrides || {}),
      [todayKey]: {
        ...(cycle.todayOverrides?.[todayKey] || {}),
        [key]: {
          kg: Math.round(nextKg * 10) / 10,
          track: activeTrack,
          scope: cycle.todayOverrides?.[todayKey]?.[key]?.scope || 'today',
          updatedAt: Date.now(),
        },
      },
    },
  };
  await _saveMaxCycleSafe(next);
  _toast(`${Math.round(nextKg * 10) / 10}kg으로 조정했어요`, 'success');
  _scheduleExpertTopAreaRender();
}

function _maxV4SheetActionRoot(el = document.getElementById('max-v4-sheet')) {
  return el?.querySelector('.wt-v4-sheet') || el;
}

function _maxPlanWeeks() {
  return Math.max(1, Math.min(12, Number(document.getElementById('max-plan-weeks-value')?.value) || 6));
}

function _maxPlanTrackInput(row, track, field) {
  if (!row) return null;
  return row.querySelector(`[data-bench-track="${track}"][data-bench-field="${field}"]`);
}

function _maxPlanTrackNumber(row, track, field, fallback = 0) {
  const value = Number(_maxPlanTrackInput(row, track, field)?.value);
  return Number.isFinite(value) ? value : fallback;
}

function _maxPlanTrackIncrement(row, track) {
  return Math.max(0.5, _maxPlanTrackNumber(row, track, 'incrementKg', 2.5) || 2.5);
}

function _maxPlanKgLabel(v) {
  const n = Math.round((Number(v) || 0) * 10) / 10;
  return Number.isInteger(n) ? String(n) : String(n);
}

function _syncMaxPlanIncrementLabels(row, track = null) {
  if (!row) return;
  const tracks = track ? [track] : ['M', 'H'];
  const weeks = _maxPlanWeeks();
  const selectedWeek = Math.max(1, Math.min(weeks, Number(row.dataset.selectedWeek) || Number(row.querySelector('.wt-v4-plan-stair-hitgrid button.is-selected')?.getAttribute('data-week')) || 1));
  for (const t of tracks) {
    const inc = _maxPlanTrackIncrement(row, t);
    row.querySelectorAll(`[data-action="apply-max-plan-increment"][data-track="${t}"]`).forEach(btn => {
      btn.textContent = selectedWeek >= weeks
        ? `W${selectedWeek} 기준 +${_maxPlanKgLabel(inc)}kg`
        : `W${selectedWeek + 1} 이후 +${_maxPlanKgLabel(inc)}kg`;
      btn.setAttribute('data-week', String(selectedWeek));
    });
  }
}

function _selectMaxPlanStep(btn) {
  const row = btn?.closest('.wt-v4-bench-edit');
  if (!row) return;
  const track = btn.getAttribute('data-track') === 'H' ? 'H' : 'M';
  const week = Math.max(1, Number(btn.getAttribute('data-week')) || 1);
  row.dataset.selectedTrack = track;
  row.dataset.selectedWeek = String(week);
  row.querySelectorAll('.wt-v4-plan-stair-hitgrid button').forEach(item => {
    item.classList.toggle('is-selected', item.getAttribute('data-track') === track && Number(item.getAttribute('data-week')) === week);
  });
  row.querySelectorAll('.wt-v4-plan-stair-lane').forEach(item => {
    item.classList.toggle('is-selected', item.getAttribute('data-track') === track);
  });
  row.querySelectorAll('.wt-v4-track-edit-row').forEach(item => {
    item.classList.toggle('is-selected-track', item.getAttribute('data-track') === track);
  });
  const title = row.querySelector('.wt-v4-plan-stair-editor-title');
  if (title) title.textContent = `선택 계단 · W${week} ${track === 'H' ? '강도' : '볼륨'}`;
  const sub = row.querySelector('.wt-v4-plan-stair-editor-sub');
  if (sub) sub.textContent = '시작/목표/증량폭을 조정한 뒤 저장하면 계획선에 반영됩니다.';
  _syncMaxPlanIncrementLabels(row);
}

function _applyMaxPlanIncrement(btn) {
  const row = btn?.closest('.wt-v4-bench-edit');
  if (!row) return;
  const track = btn.getAttribute('data-track') === 'H' ? 'H' : 'M';
  const weeks = _maxPlanWeeks();
  const selectedWeek = Math.max(1, Math.min(weeks, Number(row.dataset.selectedWeek) || Number(btn.getAttribute('data-week')) || 1));
  const startKg = _maxPlanTrackNumber(row, track, 'startKg', 0);
  const targetInput = _maxPlanTrackInput(row, track, 'targetKg');
  const targetKg = _maxPlanTrackNumber(row, track, 'targetKg', startKg);
  const incrementKg = _maxPlanTrackIncrement(row, track);
  const ratio = weeks > 1 ? (selectedWeek - 1) / (weeks - 1) : 0;
  const selectedKg = _roundToStep(startKg + (targetKg - startKg) * ratio, incrementKg);
  const nextTarget = _roundToStep(selectedKg + incrementKg * Math.max(0, weeks - selectedWeek), incrementKg);
  if (targetInput) targetInput.value = String(Math.round(nextTarget * 10) / 10);
  row.dataset.selectedWeek = String(selectedWeek);
  row.dataset.selectedTrack = track;
  _selectMaxPlanStep(row.querySelector(`.wt-v4-plan-stair-hitgrid button[data-track="${track}"][data-week="${selectedWeek}"]`) || btn);
  const sub = row.querySelector('.wt-v4-plan-stair-editor-sub');
  if (sub) {
    sub.textContent = `W${selectedWeek} 기준 ${_maxPlanKgLabel(selectedKg)}kg부터 +${_maxPlanKgLabel(incrementKg)}kg씩 적용했습니다. 저장 후 그래프가 갱신됩니다.`;
  }
  _syncMaxPlanIncrementLabels(row, track);
}

function _primeMaxPlanDefaultSelection(root = document) {
  setTimeout(() => {
    root.querySelectorAll?.('#max-v4-sheet .wt-v4-bench-edit')?.forEach(row => {
      const week = Math.max(1, Number(row.getAttribute('data-current-week')) || Number(row.dataset.selectedWeek) || 1);
      const track = row.getAttribute('data-default-track') === 'H' ? 'H' : 'M';
      const btn = row.querySelector(`.wt-v4-plan-stair-hitgrid button[data-track="${track}"][data-week="${week}"]`);
      if (btn) _selectMaxPlanStep(btn);
    });
  }, 0);
}

function _handleMaxV4SheetClick(e) {
  const handledTarget = e.target.closest('[data-action], [data-plan-weeks], [data-adjust-sheet]');
  if (!handledTarget) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  const close = e.target.closest('[data-action="close-max-sheet"]');
  if (close) {
    closeMaxV4Sheet();
    return;
  }
  const savePlan = e.target.closest('[data-action="save-max-plan-editor"]');
  if (savePlan) {
    e.preventDefault();
    saveMaxPlanEditorSheet().catch(err => console.warn('[saveMaxPlanEditorSheet]:', err));
    return;
  }
  const weekBtn = e.target.closest('[data-plan-weeks]');
  if (weekBtn) {
    const value = Number(weekBtn.getAttribute('data-plan-weeks')) || 6;
    const hidden = document.getElementById('max-plan-weeks-value');
    if (hidden) hidden.value = String(value);
    document.getElementById('max-v4-sheet')?.querySelectorAll('[data-plan-weeks]').forEach(btn => btn.classList.toggle('on', btn === weekBtn));
    const activeMajor = _activeMaxPlanMajor();
    const current = _draftMaxPlanEditorCycle(normalizeMaxCycleTracks(_cycleOrDraft()) || {});
    _renderMaxPlanEditorDraft(current, { activeMajorId: activeMajor });
    return;
  }
  const majorTab = e.target.closest('[data-action="select-max-plan-major"]');
  if (majorTab) {
    const major = majorTab.getAttribute('data-major') || '';
    const sheet = document.getElementById('max-v4-sheet');
    sheet?.querySelectorAll('[data-action="select-max-plan-major"]').forEach(btn => btn.classList.toggle('on', btn === majorTab));
    sheet?.querySelectorAll('.wt-v4-plan-major-panel').forEach(panel => {
      panel.classList.toggle('is-active', panel.getAttribute('data-major') === major);
    });
    return;
  }
  const planStep = e.target.closest('[data-action="select-max-plan-step"]');
  if (planStep) {
    _selectMaxPlanStep(planStep);
    return;
  }
  const programBtn = e.target.closest('[data-action="set-max-benchmark-program"]');
  if (programBtn) {
    setMaxPlanBenchmarkProgram(programBtn);
    return;
  }
  const schemeBtn = e.target.closest('[data-action="set-wendler-scheme"]');
  if (schemeBtn) {
    setMaxPlanWendlerScheme(schemeBtn);
    return;
  }
  const suggestTmBtn = e.target.closest('[data-action="suggest-wendler-tm"]');
  if (suggestTmBtn) {
    suggestMaxPlanWendlerTm(suggestTmBtn);
    return;
  }
  const settleDecision = e.target.closest('[data-action="set-settle-decision"]');
  if (settleDecision) {
    const decisions = _readSettleDecisionsFromSheet();
    const id = settleDecision.getAttribute('data-benchmark-id');
    const decision = settleDecision.getAttribute('data-decision') === 'grow' ? 'grow' : 'hold';
    if (id) decisions[id] = decision;
    _renderMaxSettleSheet(decisions);
    return;
  }
  const confirmSettle = e.target.closest('[data-action="confirm-max-settle"]');
  if (confirmSettle) {
    settleMaxCycle({ decisions: _readSettleDecisionsFromSheet(), skipConfirm: true })
      .then(() => closeMaxV4Sheet())
      .catch(err => console.warn('[confirmMaxSettle]:', err));
    return;
  }
  const applyIncrement = e.target.closest('[data-action="apply-max-plan-increment"]');
  if (applyIncrement) {
    _applyMaxPlanIncrement(applyIncrement);
    return;
  }
  const createGym = e.target.closest('[data-action="create-max-gym"]');
  if (createGym) {
    createMaxGymFromPlanSheet().catch(err => console.warn('[createMaxGymFromPlanSheet]:', err));
    return;
  }
  const addBenchmark = e.target.closest('[data-action="add-max-benchmark"]');
  if (addBenchmark) {
    addMaxBenchmarkEditorRow();
    return;
  }
  const deleteBenchmark = e.target.closest('[data-action="delete-max-benchmark"]');
  if (deleteBenchmark) {
    deleteBenchmark.closest('.wt-v4-bench-edit')?.remove();
    return;
  }
  const pool = e.target.closest('[data-action="open-equipment-pool"]');
  if (pool) {
    openMaxEquipmentPoolModal().catch(err => console.warn('[openMaxEquipmentPoolModal]:', err));
    return;
  }
  const cleanse = e.target.closest('[data-action="open-max-data-cleanse"]');
  if (cleanse) {
    openMaxDataCleanseModal();
    return;
  }
  const adj = e.target.closest('[data-adjust-sheet]');
  if (adj) {
    adjustMaxBenchmarkWeight(adj.getAttribute('data-benchmark-id'), Number(adj.getAttribute('data-delta')) || 0)
      .then(() => openMaxAdjustSheet(adj.getAttribute('data-benchmark-id')))
      .catch(err => console.warn('[sheet.adjust]:', err));
    return;
  }
  const saveAdjust = e.target.closest('[data-action="save-max-adjust-kg"]');
  if (saveAdjust) {
    const benchmarkId = saveAdjust.getAttribute('data-benchmark-id');
    const input = document.getElementById('max-adjust-kg-input');
    setMaxBenchmarkWeight(benchmarkId, input?.value)
      .then(() => closeMaxV4Sheet())
      .catch(err => console.warn('[saveMaxAdjustKg]:', err));
    return;
  }
  const addEquipment = e.target.closest('[data-action="add-max-equipment"]');
  if (addEquipment) {
    addMaxEquipmentFromPoolModal().catch(err => console.warn('[addMaxEquipmentFromPoolModal]:', err));
    return;
  }
  const togglePool = e.target.closest('[data-action="toggle-max-pool"]');
  if (togglePool) {
    toggleMaxPoolItem(togglePool.getAttribute('data-pool-id'), togglePool.checked)
      .catch(err => console.warn('[toggleMaxPoolItem]:', err));
    return;
  }
  const deleteEquipment = e.target.closest('[data-action="delete-max-equipment"]');
  if (deleteEquipment) {
    deleteMaxEquipmentFromPool(deleteEquipment.getAttribute('data-pool-id'))
      .catch(err => console.warn('[deleteMaxEquipmentFromPool]:', err));
    return;
  }
  const saveCleanse = e.target.closest('[data-action="save-max-data-cleanse"]');
  if (saveCleanse) {
    saveMaxDataCleanseModal().catch(err => console.warn('[saveMaxDataCleanseModal]:', err));
  }
}

function _handleMaxV4SheetChange(e) {
  const startDateInput = e.target.closest('#max-plan-start-date');
  if (startDateInput) {
    const activeMajor = _activeMaxPlanMajor();
    const current = _draftMaxPlanEditorCycle(normalizeMaxCycleTracks(_cycleOrDraft()) || {});
    _renderMaxPlanEditorDraft(current, { activeMajorId: activeMajor });
    return;
  }
  const gymSelect = e.target.closest('#max-plan-gym-id');
  if (gymSelect) {
    const gymId = gymSelect.value || null;
    if (S?.workout) S.workout.currentGymId = gymId;
    saveExpertPreset({ currentGymId: gymId, mode: 'max', enabled: true })
      .catch(err => console.warn('[maxPlan.gym.change]:', err));
    return;
  }
  const benchmarkSelect = e.target.closest('#max-v4-sheet select[data-bench-field="exerciseId"]');
  if (benchmarkSelect) {
    const row = benchmarkSelect.closest('.wt-v4-bench-edit');
    const benchmarkId = row?.getAttribute('data-benchmark-id') || null;
    applyMaxBenchmarkDefaultsToEditorRow(row, benchmarkSelect.value);
    _syncMaxPlanIncrementLabels(row);
    const current = _draftMaxPlanEditorCycle(normalizeMaxCycleTracks(_cycleOrDraft()) || {});
    const nextBenchmark = (current.benchmarks || []).find(b => b.id === benchmarkId);
    _renderMaxPlanEditorDraft(current, {
      focusBenchmarkId: benchmarkId,
      activeMajorId: nextBenchmark?.primaryMajor || _activeMaxPlanMajor(),
    });
    return;
  }
  const trackIncrement = e.target.closest('#max-v4-sheet [data-bench-field="incrementKg"]');
  if (trackIncrement) {
    const row = trackIncrement.closest('.wt-v4-bench-edit');
    _syncMaxPlanIncrementLabels(row, trackIncrement.getAttribute('data-bench-track'));
  }
}

function _ensureMaxV4SheetActionBinding(el) {
  const root = _maxV4SheetActionRoot(el);
  if (!root) return;
  root.removeEventListener('click', _handleMaxV4SheetClick, true);
  root.removeEventListener('change', _handleMaxV4SheetChange);
  root.dataset.maxV4ActionBound = '1';
  root.dataset.maxV4ActionVersion = '20260514-plan-stair-actions';
  root.addEventListener('click', _handleMaxV4SheetClick, true);
  root.addEventListener('change', _handleMaxV4SheetChange);
}

function _ensureMaxV4Sheet() {
  let el = document.getElementById('max-v4-sheet');
  if (el) {
    _ensureMaxV4SheetActionBinding(el);
    return el;
  }
  const container = document.getElementById('modals-container') || document.body;
  const wrapper = document.createElement('div');
  wrapper.innerHTML = `
    <div class="modal-overlay wt-v4-modal" id="max-v4-sheet">
      <div class="wt-v4-sheet">
        <div class="wt-v4-handle"></div>
        <div id="max-v4-sheet-body"></div>
      </div>
    </div>
  `;
  container.appendChild(wrapper.firstElementChild);
  const sheet = document.getElementById('max-v4-sheet');
  _ensureMaxV4SheetActionBinding(sheet);
  sheet?.addEventListener('click', (event) => {
    if (event.target === sheet) closeMaxV4Sheet();
  });
  return sheet;
}

export function closeMaxV4Sheet() {
  document.getElementById('max-v4-sheet')?.classList.remove('open');
}

export function openMaxCycleBoardSheet() {
  const cycle = _cycleOrDraft();
  const el = _ensureMaxV4Sheet();
  const body = document.getElementById('max-v4-sheet-body');
  if (body) body.innerHTML = renderMaxCycleBoard({
    cycle,
    cache: getCache(),
    exList: getExList(),
    todayKey: _todayKey(),
  });
  el.classList.add('open');
}

export function openMaxPlanEditorSheet({ focusBenchmarkId = null, focusAddBenchmark = false } = {}) {
  const cycle = _cycleOrDraft();
  const el = _ensureMaxV4Sheet();
  const body = document.getElementById('max-v4-sheet-body');
  if (body) body.innerHTML = renderMaxPlanEditor({
    cycle,
    gyms: getGyms(),
    currentGymId: S?.workout?.currentGymId || getExpertPreset()?.currentGymId || null,
    movements: _movementsForPlanEditor(),
    cache: getCache(),
    exList: getExList(),
    focusBenchmarkId,
    focusAddBenchmark,
    todayKey: _todayKey(),
  });
  _primeMaxPlanDefaultSelection(document);
  el.classList.add('open');
  if (focusBenchmarkId) {
    const row = Array.from(el.querySelectorAll('.wt-v4-bench-edit'))
      .find(item => item.getAttribute('data-benchmark-id') === focusBenchmarkId);
    if (row) {
      row.scrollIntoView({ block: 'center', behavior: 'smooth' });
      row.querySelector('select, input, button')?.focus?.({ preventScroll: true });
    }
  } else if (focusAddBenchmark) {
    const addBtn = el.querySelector('.wt-v4-bench-add');
    if (addBtn) {
      addBtn.scrollIntoView({ block: 'center', behavior: 'smooth' });
      addBtn.focus?.({ preventScroll: true });
    }
  }
}

function _selectedMovement(movementId) {
  return MOVEMENTS.find(m => m.id === movementId) || null;
}

function _selectedExerciseOption(value) {
  const raw = String(value || '');
  if (!raw) return null;
  return _movementsForPlanEditor().find(option => (
    _exerciseOptionValue(option) === raw
    || option.exerciseId === raw
    || option.id === raw
  )) || null;
}

function _movementIdFromOptionValue(value, option = null, original = {}) {
  const raw = String(value || '');
  if (option?.movementId) return option.movementId;
  if (raw.startsWith('movement:')) return raw.slice('movement:'.length) || null;
  return original?.movementId || null;
}

function _benchmarkFromExerciseOption(optionOrValue) {
  const rawValue = typeof optionOrValue === 'string' ? optionOrValue : _exerciseOptionValue(optionOrValue);
  const option = typeof optionOrValue === 'string' ? _selectedExerciseOption(optionOrValue) : optionOrValue;
  const movementId = _movementIdFromOptionValue(rawValue, option);
  const mov = _selectedMovement(movementId) || (option?.movementId ? null : MOVEMENTS[0]) || null;
  const exerciseId = option?.exerciseId || (!String(rawValue || '').startsWith('movement:') ? (rawValue || null) : null);
  const major = _normalizeMaxMajor(option?.primary || mov?.primary) || 'chest';
  const label = option?.nameKo || option?.name || mov?.nameKo || mov?.id || '벤치마크';
  const defaults = option?.benchmarkDefaults || null;
  const step = Math.max(0.5, Number(defaults?.incrementKg) || Number(option?.stepKg) || Number(mov?.stepKg) || 2.5);
  const growth = _benchmarkGrowthKg(major, step);
  const startKg = Number(defaults?.startKg) > 0
    ? Number(defaults.startKg)
    : (major === 'lower' ? 100 : (major === 'back' ? 60 : (major === 'shoulder' ? 25 : 40)));
  const targetKg = Number(defaults?.targetKg) > 0 ? Number(defaults.targetKg) : startKg + growth;
  const defaultTracks = {
    M: { startKg, targetKg, incrementKg: step, startReps: 12, targetReps: 12, enabled: true },
    H: { startKg: startKg + step * 2, targetKg: startKg + step * 2 + growth, incrementKg: step, startReps: 8, targetReps: 6, enabled: true },
  };
  const tracks = defaults?.tracks && !Array.isArray(defaults.tracks)
    ? { M: { ...defaultTracks.M, ...(defaults.tracks.M || {}) }, H: { ...defaultTracks.H, ...(defaults.tracks.H || {}) } }
    : defaultTracks;
  if (isMaxVolumeOnlyMajor(major)) {
    tracks.M = { ...tracks.M, enabled: true };
    tracks.H = { ...tracks.H, enabled: false };
  }
  return {
    id: `bm_${major}_${exerciseId || movementId || Date.now()}_${Date.now()}`,
    exerciseId,
    movementId: movementId || mov?.id || null,
    label,
    primaryMajor: major,
    startKg,
    targetKg,
    incrementKg: step,
    equipmentPoolId: option?.equipmentPoolId || null,
    benchmarkSource: defaults?.source || null,
    benchmarkSourceLabel: defaults?.sourceLabel || null,
    ...(isMaxVolumeOnlyMajor(major) ? { defaultTrack: 'M' } : {}),
    tracks,
  };
}

function applyMaxBenchmarkDefaultsToEditorRow(row, optionValue) {
  if (!row) return;
  const option = _selectedExerciseOption(optionValue);
  const defaults = option?.benchmarkDefaults;
  if (!defaults?.tracks) return;
  for (const track of ['M', 'H']) {
    const spec = defaults.tracks[track] || {};
    const q = `[data-bench-track="${track}"]`;
    const start = row.querySelector(`${q}[data-bench-field="startKg"]`);
    const target = row.querySelector(`${q}[data-bench-field="targetKg"]`);
    const increment = row.querySelector(`${q}[data-bench-field="incrementKg"]`);
    const reps = row.querySelector(`${q}[data-bench-field="targetReps"]`);
    const enabled = row.querySelector(`${q}[data-bench-field="enabled"]`);
    if (start) start.value = Number(spec.startKg) || 0;
    if (target) target.value = Number(spec.targetKg) || Number(spec.startKg) || 0;
    if (increment) increment.value = Math.max(0.5, Number(spec.incrementKg) || Number(defaults.incrementKg) || Number(option?.stepKg) || 2.5);
    if (reps) reps.value = Number(spec.targetReps) || (track === 'H' ? 6 : 12);
    if (enabled) enabled.checked = spec.enabled !== false;
  }
  const note = row.querySelector('[data-bench-default-note]');
  if (note) note.textContent = defaults.sourceLabel || '최근 기록 기반';
}

function _activeMaxPlanMajor() {
  const raw = document
    .querySelector('#max-v4-sheet [data-action="select-max-plan-major"].on')
    ?.getAttribute('data-major');
  return _normalizeMaxMajor(raw) || raw || null;
}

function _renderMaxPlanEditorDraft(current, { focusBenchmarkId = null, focusAddBenchmark = false, activeMajorId = null } = {}) {
  const body = document.getElementById('max-v4-sheet-body');
  if (!body) return;
  body.innerHTML = renderMaxPlanEditor({
    cycle: current,
    gyms: getGyms(),
    currentGymId: current.primaryGymId || S?.workout?.currentGymId || getExpertPreset()?.currentGymId || null,
    movements: _movementsForPlanEditor(),
    cache: getCache(),
    exList: getExList(),
    focusBenchmarkId,
    focusAddBenchmark,
    activeMajorId,
    todayKey: _todayKey(),
  });
  _primeMaxPlanDefaultSelection(document);
}

function _readMaxPlanEditorBenchmarks(current = normalizeMaxCycleTracks(_cycleOrDraft())) {
  const rows = Array.from(document.querySelectorAll('#max-v4-sheet .wt-v4-bench-edit'));
  if (!rows.length) return Array.isArray(current?.benchmarks) ? current.benchmarks : [];
  return rows.map(row => {
    const id = row.getAttribute('data-benchmark-id');
    const original = (current.benchmarks || []).find(b => b.id === id) || {};
    const selectedValue = row.querySelector('[data-bench-field="exerciseId"]')?.value
      || original.exerciseId
      || (original.movementId ? `movement:${original.movementId}` : '');
    const exerciseOption = _selectedExerciseOption(selectedValue);
    const movementId = _movementIdFromOptionValue(selectedValue, exerciseOption, original);
    const mov = _selectedMovement(movementId);
    const exerciseId = exerciseOption?.exerciseId
      || (!String(selectedValue || '').startsWith('movement:') ? (selectedValue || original.exerciseId || null) : null);
    const primaryMajor = _normalizeMaxMajor(exerciseOption?.primary || mov?.primary || original.primaryMajor) || 'chest';
    const volumeOnly = isMaxVolumeOnlyMajor(primaryMajor);
    const originalM = original.tracks?.M || {};
    const tracks = {};
    for (const track of ['M', 'H']) {
      const base = original.tracks?.[track] || originalM;
      const q = `[data-bench-track="${track}"]`;
      const startKg = Math.max(0, Number(row.querySelector(`${q}[data-bench-field="startKg"]`)?.value) || Number(base.startKg) || 0);
      const targetKg = Math.max(0, Number(row.querySelector(`${q}[data-bench-field="targetKg"]`)?.value) || Number(base.targetKg) || startKg);
      const targetReps = Math.max(1, Number(row.querySelector(`${q}[data-bench-field="targetReps"]`)?.value) || Number(base.targetReps) || (track === 'H' ? 6 : 12));
      const enabledInput = row.querySelector(`${q}[data-bench-field="enabled"]`);
      const enabled = volumeOnly && track === 'H'
        ? false
        : (enabledInput ? enabledInput.checked !== false : (track === 'H' ? base.enabled !== false : true));
      const incrementKg = Math.max(0.5, Number(row.querySelector(`${q}[data-bench-field="incrementKg"]`)?.value) || Number(base.incrementKg) || Number(original.incrementKg) || Number(exerciseOption?.benchmarkDefaults?.incrementKg) || 2.5);
      tracks[track] = { ...base, startKg: Math.round(startKg * 10) / 10, targetKg: Math.round(targetKg * 10) / 10, targetReps, incrementKg, enabled };
    }
    const sourceNote = row.querySelector('[data-bench-default-note]')?.textContent?.trim() || '';
    const requestedProgram = row.getAttribute('data-program') === 'wendler'
      || (!row.hasAttribute('data-program') && original.program === 'wendler');
    const program = requestedProgram && isWendlerAllowedMajor(primaryMajor) ? 'wendler' : 'linear';
    const wendler = program === 'wendler'
      ? _readWendlerConfigFromRow(row, original, { primaryMajor, tracks })
      : (original.wendler && typeof original.wendler === 'object' ? original.wendler : null);
    return {
      ...original,
      id: original.id || `bm_${primaryMajor || 'custom'}_${exerciseId || movementId || Date.now()}`,
      exerciseId,
      movementId,
      label: exerciseOption?.nameKo || exerciseOption?.name || mov?.nameKo || original.label || movementId || '벤치마크',
      primaryMajor,
      equipmentPoolId: exerciseOption?.equipmentPoolId || original.equipmentPoolId || null,
      benchmarkSource: exerciseOption?.benchmarkDefaults?.source || original.benchmarkSource || null,
      benchmarkSourceLabel: sourceNote || exerciseOption?.benchmarkDefaults?.sourceLabel || original.benchmarkSourceLabel || null,
      startKg: tracks.M.startKg,
      targetKg: tracks.M.targetKg,
      incrementKg: tracks.M.incrementKg,
      ...(volumeOnly ? { defaultTrack: 'M' } : {}),
      tracks,
      program,
      ...(wendler ? { wendler } : {}),
    };
  });
}

function _draftMaxPlanEditorCycle(current = normalizeMaxCycleTracks(_cycleOrDraft())) {
  const gymId = document.getElementById('max-plan-gym-id')?.value
    || current?.primaryGymId
    || S?.workout?.currentGymId
    || getExpertPreset()?.currentGymId
    || null;
  const weeks = Math.max(4, Math.min(12, Number(document.getElementById('max-plan-weeks-value')?.value) || Number(current?.weeks) || 6));
  const startDate = document.getElementById('max-plan-start-date')?.value
    || current?.startDate
    || _weekStartKey(_todayKey());
  return {
    ...current,
    startDate,
    weeks,
    primaryGymId: gymId,
    benchmarks: _readMaxPlanEditorBenchmarks(current),
  };
}

function addMaxBenchmarkEditorRow() {
  const current = _draftMaxPlanEditorCycle(normalizeMaxCycleTracks(_cycleOrDraft()) || {});
  const used = new Set(Array.from(document.querySelectorAll('#max-v4-sheet .wt-v4-bench-edit select[data-bench-field="exerciseId"]')).map(el => el.value));
  const candidates = _movementsForPlanEditor();
  const activeMajor = _activeMaxPlanMajor();
  const available = candidates.filter(m => !used.has(_exerciseOptionValue(m)));
  const scoped = activeMajor
    ? available.filter(m => _normalizeMaxMajor(m.primary || m.primaryMajor || m.subPattern) === activeMajor)
    : available;
  const mov = scoped[0] || (!activeMajor ? available[0] : null);
  if (!mov) {
    const label = activeMajor ? (MAJOR_LABEL[activeMajor] || activeMajor) : '';
    _toast(label ? `${label}에 추가 가능한 등록 종목이 없어요. 기구 관리에서 먼저 추가하세요.` : '운동추가 목록에 등록된 종목이 없어요. 기구 관리에서 먼저 추가하세요.', 'warning');
    return;
  }
  const next = { ...current, benchmarks: [...(current.benchmarks || []), _benchmarkFromExerciseOption(mov)] };
  const focusBenchmarkId = next.benchmarks[next.benchmarks.length - 1]?.id || null;
  _renderMaxPlanEditorDraft(next, { focusBenchmarkId, activeMajorId: activeMajor || mov.primary || null });
}

// ── 웬들러 프로그램 전환/모듈 편집 (플랜 시트 드래프트 위에서 동작) ──

function _wendlerBenchmarkContext(benchmark = {}) {
  return {
    primaryMajor: benchmark.primaryMajor,
    movementId: benchmark.movementId,
    exerciseId: benchmark.exerciseId,
    label: benchmark.label,
  };
}

function _latestActualForBenchmark(benchmark) {
  const points = buildBenchmarkActuals({
    cache: getCache(),
    exList: getExList(),
    benchmark,
    todayKey: _todayKey(),
  });
  return points[points.length - 1] || null;
}

function _setPlanBenchmarkPatch(benchmarkId, patchFn) {
  if (!benchmarkId) return;
  const current = _draftMaxPlanEditorCycle(normalizeMaxCycleTracks(_cycleOrDraft()) || {});
  const next = {
    ...current,
    benchmarks: (current.benchmarks || []).map(b => (b.id === benchmarkId ? patchFn(b) : b)),
  };
  const target = (next.benchmarks || []).find(b => b.id === benchmarkId);
  _renderMaxPlanEditorDraft(next, {
    focusBenchmarkId: benchmarkId,
    activeMajorId: target?.primaryMajor || _activeMaxPlanMajor(),
  });
}

function setMaxPlanBenchmarkProgram(btn) {
  const benchmarkId = btn.getAttribute('data-benchmark-id');
  const program = btn.getAttribute('data-program') === 'wendler' ? 'wendler' : 'linear';
  _setPlanBenchmarkPatch(benchmarkId, (b) => {
    if (program === 'linear') return { ...b, program: 'linear' };
    if (!isWendlerAllowedMajor(b.primaryMajor)) {
      _toast('웬들러는 가슴/등/하체/어깨/둔부 벤치마크에만 적용할 수 있어요', 'warning');
      return b;
    }
    const wendler = normalizeWendlerConfig(b.wendler || {}, {
      ..._wendlerBenchmarkContext(b),
      trackSpec: b.tracks?.H?.enabled === false ? b.tracks?.M : (b.tracks?.H || b.tracks?.M),
      latest: _latestActualForBenchmark(b),
    });
    return { ...b, program: 'wendler', wendler };
  });
}

function setMaxPlanWendlerScheme(btn) {
  const benchmarkId = btn.getAttribute('data-benchmark-id');
  const scheme = btn.getAttribute('data-scheme');
  _setPlanBenchmarkPatch(benchmarkId, (b) => {
    if (maxBenchmarkProgram(b) !== 'wendler') return b;
    const cfg = normalizeWendlerConfig(b.wendler || {}, _wendlerBenchmarkContext(b));
    if (scheme === 'custom') return { ...b, wendler: { ...cfg, scheme: 'custom' } };
    const preset = WENDLER_SCHEMES[scheme];
    if (!preset) return b;
    return {
      ...b,
      wendler: normalizeWendlerConfig({
        ...cfg,
        scheme,
        weekMap: preset.weekMap.map(week => ({ sets: week.sets.map(set => ({ ...set })) })),
      }, _wendlerBenchmarkContext(b)),
    };
  });
}

function suggestMaxPlanWendlerTm(btn) {
  const benchmarkId = btn.getAttribute('data-benchmark-id');
  _setPlanBenchmarkPatch(benchmarkId, (b) => {
    if (maxBenchmarkProgram(b) !== 'wendler') return b;
    const cfg = normalizeWendlerConfig(b.wendler || {}, _wendlerBenchmarkContext(b));
    const latest = _latestActualForBenchmark(b);
    const tm = suggestWendlerTm({
      latest,
      trackSpec: b.tracks?.H?.enabled === false ? b.tracks?.M : (b.tracks?.H || b.tracks?.M),
      roundKg: cfg.roundKg,
    });
    if (!(tm > 0)) {
      _toast('TM을 추정할 기록이 없어요. 직접 입력하세요.', 'warning');
      return b;
    }
    _toast(latest ? `최근 ${latest.kg}kg×${latest.reps} 기준 TM ${tm}kg 제안` : `트랙 설정 기준 TM ${tm}kg 제안`, 'info');
    return {
      ...b,
      wendler: cfg.templateVersion === W863_ORIGINAL_VERSION
        ? normalizeWendlerConfig({ ...cfg, oneRmKg: Math.round((tm / 0.9) * 10) / 10 }, _wendlerBenchmarkContext(b))
        : { ...cfg, tmKg: tm },
    };
  });
}

function _readWendlerWeekMapFromRow(row, fallbackWeekMap = []) {
  const inputs = row?.querySelectorAll('[data-wendler-week]');
  const weekMap = (fallbackWeekMap || []).map(week => ({ sets: (week.sets || []).map(set => ({ ...set })) }));
  if (!inputs || !inputs.length) return weekMap;
  inputs.forEach(input => {
    const weekIdx = Number(input.getAttribute('data-wendler-week')) - 1;
    const setIdx = Number(input.getAttribute('data-wendler-set'));
    const prop = input.getAttribute('data-wendler-prop');
    const value = Number(input.value);
    const target = weekMap[weekIdx]?.sets?.[setIdx];
    if (!target || !Number.isFinite(value) || value <= 0) return;
    if (prop === 'pct') target.pct = value;
    if (prop === 'reps') target.reps = Math.round(value);
  });
  return weekMap;
}

function _readWendlerConfigFromRow(row, original, { primaryMajor, tracks } = {}) {
  const baseCfg = normalizeWendlerConfig(original?.wendler || {}, {
    ..._wendlerBenchmarkContext({ ...original, primaryMajor }),
    trackSpec: tracks?.H?.enabled === false ? tracks?.M : (tracks?.H || tracks?.M),
  });
  const num = (field, fallback) => {
    const value = Number(row?.querySelector(`[data-wendler-field="${field}"]`)?.value);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  const suppKindRaw = row?.querySelector('[data-wendler-field="suppKind"]')?.value;
  const suppKind = ['none', 'bbb', 'fsl'].includes(suppKindRaw) ? suppKindRaw : baseCfg.supplemental.kind;
  const profileId = row?.querySelector('[data-wendler-field="profileId"]')?.value || baseCfg.profileId;
  return normalizeWendlerConfig({
    ...baseCfg,
    tmKg: num('tmKg', baseCfg.tmKg),
    oneRmKg: num('oneRmKg', baseCfg.oneRmKg),
    profileId,
    incrementKg: num('incrementKg', baseCfg.incrementKg),
    roundKg: num('roundKg', baseCfg.roundKg),
    weekMap: _readWendlerWeekMapFromRow(row, baseCfg.weekMap),
    supplemental: {
      kind: suppKind,
      pct: num('suppPct', baseCfg.supplemental.pct),
      sets: num('suppSets', baseCfg.supplemental.sets),
      reps: num('suppReps', baseCfg.supplemental.reps),
    },
  }, _wendlerBenchmarkContext({ ...original, primaryMajor }));
}

export async function saveMaxPlanEditorSheet() {
  const current = normalizeMaxCycleTracks(_cycleOrDraft());
  const nextBenchmarks = _readMaxPlanEditorBenchmarks(current);
  const gymId = document.getElementById('max-plan-gym-id')?.value
    || current?.primaryGymId
    || S?.workout?.currentGymId
    || getExpertPreset()?.currentGymId
    || null;
  const requestedWeeks = Math.max(4, Math.min(12, Number(document.getElementById('max-plan-weeks-value')?.value) || Number(current.weeks) || 6));
  const weeks = nextBenchmarks.some(b => b?.wendler?.templateVersion === W863_ORIGINAL_VERSION)
    ? Math.max(7, requestedWeeks)
    : requestedWeeks;
  const startDate = document.getElementById('max-plan-start-date')?.value
    || current.startDate
    || _weekStartKey(_todayKey());
  const next = {
    ...current,
    status: current.status === 'draft' ? 'active' : current.status,
    startDate,
    weeks,
    primaryGymId: gymId,
    benchmarks: nextBenchmarks,
    updatedAt: Date.now(),
  };
  if (S?.workout) S.workout.currentGymId = gymId;
  await saveExpertPreset({ currentGymId: gymId, mode: 'max', enabled: true });
  await _saveMaxCycleSafe(next);
  closeMaxV4Sheet();
  _scheduleExpertTopAreaRender();
  _toast('계획 조정이 저장됐어요', 'success');
}

export async function createMaxGymFromPlanSheet() {
  const input = document.getElementById('max-plan-new-gym-name');
  const name = String(input?.value || '').trim();
  if (!name) {
    _toast('헬스장 이름을 입력하세요', 'warning');
    return;
  }
  const gym = await saveGym({ name });
  if (S?.workout) S.workout.currentGymId = gym.id;
  await saveExpertPreset({ currentGymId: gym.id, mode: 'max', enabled: true });
  _toast(`${gym.name} 추가 완료`, 'success');
  openMaxPlanEditorSheet();
}

export function openMaxAdjustSheet(benchmarkId) {
  const cycle = _cycleOrDraft();
  const todayKey = _todayKey();
  const snapshot = buildRenderedMaxCycleSnapshot({ cycle, cache: getCache(), exList: getExList(), todayKey });
  const row = (snapshot?.benchmarks || []).find(b => b.id === benchmarkId);
  const base = _findCycleBenchmark(cycle, benchmarkId);
  if (!row || !base) return;
  const override = cycle.todayOverrides?.[todayKey]?.[benchmarkId];
  const trackKey = `${benchmarkId}:${snapshot.track || 'M'}`;
  const trackOverride = cycle.todayOverrides?.[todayKey]?.[trackKey] || override;
  const kg = Number(trackOverride?.kg) || row.planned.plannedKg;
  const step = Number(row.planned?.incrementKg) || Number(row.incrementKg) || 2.5;
  const el = _ensureMaxV4Sheet();
  const body = document.getElementById('max-v4-sheet-body');
  if (body) body.innerHTML = `
    <div class="wt-v4-adjust">
      <div class="wt-v4-modal-head">
        <div>
          <strong>${_esc(row.label)}</strong>
        <span>${_esc(MAJOR_LABEL[row.primaryMajor] || row.primaryMajor)} · ${snapshot.track === 'H' ? '강도' : '볼륨'} 계획 ${row.planned.plannedKg}kg</span>
        </div>
        <button type="button" class="wt-v4-icon" data-action="close-max-sheet">×</button>
      </div>
      <div class="wt-v4-adjust-num">${_esc(kg)}<small>kg</small></div>
      <label class="wt-v4-adjust-input">
        <span>직접 입력</span>
        <input id="max-adjust-kg-input"
               type="number"
               min="0"
               max="500"
               step="${_esc(step)}"
               value="${_esc(kg)}"
               inputmode="decimal"
               aria-label="오늘 벤치마크 중량">
        <small>kg</small>
      </label>
      <div class="wt-v4-adjust-steps">
        <button type="button" data-adjust-sheet data-benchmark-id="${_esc(benchmarkId)}" data-delta="-${step * 2}">-${step * 2}<small>kg</small></button>
        <button type="button" data-adjust-sheet data-benchmark-id="${_esc(benchmarkId)}" data-delta="-${step}">-${step}<small>kg</small></button>
        <button type="button" data-adjust-sheet data-benchmark-id="${_esc(benchmarkId)}" data-delta="${step}">+${step}<small>kg</small></button>
        <button type="button" data-adjust-sheet data-benchmark-id="${_esc(benchmarkId)}" data-delta="${step * 2}">+${step * 2}<small>kg</small></button>
      </div>
      <div class="wt-v4-anchor">
        <span>${row.latest ? '지난 성공' : '기준 기록'} ${(row.latest || row.baselineLatest)?.kg || base.startKg}kg</span>
        <b>오늘 ${_esc(kg)}kg</b>
        <span>6주 목표 ${base.targetKg}kg</span>
      </div>
      <div class="wt-v4-scope">
        <button type="button" class="on">이번만</button>
        <button type="button">다음 주부터 반영</button>
      </div>
      <p class="wt-v4-adjust-impact">${_esc(kg > row.planned.plannedKg ? `계획보다 +${Math.round((kg - row.planned.plannedKg) * 10) / 10}kg. 성공하면 다음 주 목표를 앞당깁니다.` : (kg < row.planned.plannedKg ? `계획보다 ${Math.round((kg - row.planned.plannedKg) * 10) / 10}kg. 오늘만 낮추고 다음 주는 원래 계획을 유지합니다.` : '계획값입니다. 오늘 성공하면 다음 주도 예정대로 진행합니다.'))}</p>
      <div class="wt-v4-sheet-actions">
        <button type="button" data-action="close-max-sheet">원래대로</button>
        <button type="button" class="primary" data-action="save-max-adjust-kg" data-benchmark-id="${_esc(benchmarkId)}">확정</button>
      </div>
    </div>
  `;
  el.classList.add('open');
}

function _readSettleDecisionsFromSheet() {
  const decisions = {};
  document.querySelectorAll('#max-v4-sheet [data-settle-benchmark]').forEach(row => {
    const id = row.getAttribute('data-settle-benchmark');
    const decision = row.getAttribute('data-decision');
    if (id && (decision === 'grow' || decision === 'hold')) decisions[id] = decision;
  });
  return decisions;
}

function _renderMaxSettleSheet(decisions = {}) {
  const cycle = _getMaxCycleSafe();
  if (!cycle) {
    _toast('먼저 6주 성장판을 시작하세요', 'warning');
    return;
  }
  const todayKey = _todayKey();
  const snapshot = buildRenderedMaxCycleSnapshot({
    cycle,
    cache: getCache(),
    exList: getExList(),
    todayKey,
  });
  if (!snapshot) {
    _toast('정산할 벤치마크가 없어요', 'warning');
    return;
  }
  const settle = buildMaxCycleSettleResult(cycle, snapshot, { decisions });
  const el = _ensureMaxV4Sheet();
  const body = document.getElementById('max-v4-sheet-body');
  if (body) body.innerHTML = renderMaxCycleSettle(cycle, snapshot, settle);
  el.classList.add('open');
}

export function openMaxSettleSheet() {
  _renderMaxSettleSheet({});
}

export async function settleMaxCycle({ decisions = {}, skipConfirm = false } = {}) {
  const cycle = _getMaxCycleSafe();
  if (!cycle) {
    _toast('먼저 6주 성장판을 시작하세요', 'warning');
    return;
  }
  const todayKey = _todayKey();
  const snapshot = buildRenderedMaxCycleSnapshot({
    cycle,
    cache: getCache(),
    exList: getExList(),
    todayKey,
  });
  if (!snapshot) {
    _toast('정산할 벤치마크가 없어요', 'warning');
    return;
  }
  // 성장은 정산 1회당 설정 증량폭만큼. 미달(onPlan!==true)은 유지가 기본.
  const settle = buildMaxCycleSettleResult(cycle, snapshot, { decisions });
  if (!skipConfirm) {
    const early = snapshot.weekIndex < snapshot.weeks
      ? `아직 W${snapshot.weekIndex}/${snapshot.weeks}입니다. 지금 정산하면 사이클이 조기 종료됩니다.\n`
      : '';
    const ok = await confirmAction({
      title: '사이클 정산',
      message: `${early}성장 확정 ${settle.grown}개 · 유지 ${settle.held}개\n확정하면 다음 사이클이 바로 시작됩니다.`,
      confirmLabel: '정산하고 다음 사이클 시작',
    });
    if (!ok) return;
  }
  const now = Date.now();
  const historyEntry = buildMaxCycleHistoryEntry(cycle, settle, { settledAt: now, todayKey });
  const nextCycle = buildNextMaxCycleFromSettle(cycle, settle, { todayKey, now });
  await appendMaxCycleHistory(historyEntry);
  await _saveMaxCycleSafe(nextCycle);
  _toast(`정산 완료 — 성장 ${settle.grown}개 · 유지 ${settle.held}개. 다음 사이클이 시작됐어요.`, 'success');
  _scheduleExpertTopAreaRender();
}

function _ensureMaxEquipmentPoolModal() {
  let el = document.getElementById('max-equipment-pool-modal');
  if (el) return el;
  const container = document.getElementById('modals-container') || document.body;
  const wrapper = document.createElement('div');
  wrapper.innerHTML = `
    <div class="modal-overlay wt-max-equipment-modal" id="max-equipment-pool-modal">
      <div class="wt-max-blueprint-sheet">
        <div class="wt-max-blueprint-head">
          <div>
            <div class="wt-max-blueprint-title">공통/헬스장별 기구</div>
            <div class="wt-max-blueprint-sub">테스트모드는 선택 헬스장의 활성 기구와 공통 모듈만 추천 후보로 씁니다.</div>
          </div>
          <button type="button" class="wt-max-blueprint-close" data-max-modal-action="close-equipment-pool">×</button>
        </div>
        <div id="max-equipment-pool-body"></div>
      </div>
    </div>
  `;
  container.appendChild(wrapper.firstElementChild);
  el = document.getElementById('max-equipment-pool-modal');
  el.addEventListener('change', (e) => {
    const toggle = e.target.closest('[data-action="toggle-max-pool"]');
    if (toggle) {
      toggleMaxPoolItem(toggle.getAttribute('data-pool-id'), toggle.checked)
        .catch(err => console.warn('[toggleMaxPoolItem]:', err));
    }
  });
  el.addEventListener('click', (e) => {
    const add = e.target.closest('[data-action="add-max-equipment"]');
    if (add) {
      addMaxEquipmentFromPoolModal().catch(err => console.warn('[addMaxEquipmentFromPoolModal]:', err));
      return;
    }
    const save = e.target.closest('[data-action="save-max-equipment"]');
    if (save) {
      updateMaxEquipmentFromPoolModal(save.getAttribute('data-pool-id'), save.closest('[data-equipment-row]'))
        .catch(err => console.warn('[updateMaxEquipmentFromPoolModal]:', err));
      return;
    }
    const del = e.target.closest('[data-action="delete-max-equipment"]');
    if (del) {
      deleteMaxEquipmentFromPool(del.getAttribute('data-pool-id'))
        .catch(err => console.warn('[deleteMaxEquipmentFromPool]:', err));
    }
  });
  _bindMaxModalActions(el, {
    backdrop: () => closeMaxEquipmentPoolModal(),
    'close-equipment-pool': () => closeMaxEquipmentPoolModal(),
  });
  return el;
}

function _currentEquipmentModalGymId() {
  return document.getElementById('max-equipment-pool-modal')?.dataset?.gymId
    || S?.workout?.currentGymId
    || getExpertPreset()?.currentGymId
    || null;
}

export async function openMaxEquipmentPoolModal(options = {}) {
  const el = _ensureMaxEquipmentPoolModal();
  const body = document.getElementById('max-equipment-pool-body');
  const requestedGymId = typeof options === 'string' ? options : (options?.gymId || null);
  const selectedGymId = requestedGymId || document.getElementById('max-plan-gym-id')?.value || null;
  const gymId = selectedGymId || S?.workout?.currentGymId || getExpertPreset()?.currentGymId || null;
  if (gymId) el.dataset.gymId = gymId;
  else delete el.dataset.gymId;
  if (selectedGymId && S?.workout) S.workout.currentGymId = selectedGymId;
  if (selectedGymId) await saveExpertPreset({ currentGymId: selectedGymId, mode: 'max', enabled: true });
  const gym = (getGyms() || []).find(g => g.id === gymId) || null;
  let active = [];
  let globalPool = [];
  let gymItems = [];
  try {
    const pool = await import('../../data/data-equipment-pool.js');
    active = typeof pool.getActiveEquipmentForGym === 'function' ? pool.getActiveEquipmentForGym(gymId) : [];
    globalPool = typeof pool.getGlobalEquipmentPool === 'function' ? pool.getGlobalEquipmentPool() : [];
    gymItems = typeof pool.getGymExclusiveEquipment === 'function' ? pool.getGymExclusiveEquipment(gymId) : [];
  } catch (err) {
    console.warn('[openMaxEquipmentPoolModal.pool]:', err);
  }
  const activeIds = new Set(active.map(item => item.id));
  body.innerHTML = `
    <div class="wt-max-equipment-summary">
      <b>${_esc(gym?.name || '헬스장 미선택')}</b>
      <span>활성 ${active.length}개 · 전용 ${gymItems.length}개</span>
    </div>
    <div class="wt-max-equipment-group">
      <div class="wt-max-equipment-title">공통 모듈</div>
      ${(globalPool.length ? globalPool : []).map(item => `
        <label class="wt-max-equipment-row wt-max-equipment-toggle">
          <span>${_esc(item.name)}</span>
          <small>${_esc(item.category)}</small>
          <input type="checkbox" data-action="toggle-max-pool" data-pool-id="${_esc(item.id)}" ${activeIds.has(item.id) ? 'checked' : ''} ${gym ? '' : 'disabled'}>
        </label>
      `).join('') || '<div class="wt-max-equipment-empty">공통 모듈이 없어요.</div>'}
    </div>
    <div class="wt-max-equipment-group">
      <div class="wt-max-equipment-title">헬스장 전용</div>
      <div class="wt-max-equipment-create">
        <input id="max-equipment-name" type="text" placeholder="기구 이름">
        <select id="max-equipment-category">
          ${_equipmentCategoryOptions('machine')}
        </select>
        <button type="button" data-action="add-max-equipment" ${gym ? '' : 'disabled'}>추가</button>
      </div>
      ${(gymItems.length ? gymItems : []).map(item => `
        <div class="wt-max-equipment-row wt-max-equipment-edit-row" data-equipment-row data-pool-id="${_esc(item.id)}">
          <div class="wt-max-equipment-edit-fields">
            <input type="text" data-equipment-field="name" value="${_esc(item.name)}" aria-label="기구 이름">
            <select data-equipment-field="category" aria-label="기구 카테고리">${_equipmentCategoryOptions(item.category || 'machine')}</select>
          </div>
          <div class="wt-max-equipment-row-actions">
            <button type="button" data-action="save-max-equipment" data-pool-id="${_esc(item.id)}">저장</button>
            <button type="button" class="danger" data-action="delete-max-equipment" data-pool-id="${_esc(item.id)}">삭제</button>
          </div>
        </div>
      `).join('') || '<div class="wt-max-equipment-empty">이 헬스장 전용 기구가 아직 없어요.</div>'}
    </div>
    <div class="wt-max-plan-note">${gym ? '공통 모듈은 이 헬스장에서 쓸 것만 켜고, 전용 기구는 아래에서 추가하세요.' : '먼저 계획 조정에서 헬스장을 선택하거나 새로 추가하세요.'}</div>
  `;
  el.classList.add('open');
}

export async function toggleMaxPoolItem(poolId, enabled) {
  const gymId = _currentEquipmentModalGymId();
  if (!gymId || !poolId) {
    _toast('헬스장을 먼저 선택하세요', 'warning');
    return;
  }
  const pool = await import('../../data/data-equipment-pool.js');
  await pool.toggleGymPool(gymId, poolId, !!enabled);
  _toast(enabled ? '공통 기구를 켰어요' : '공통 기구를 껐어요', 'success');
  openMaxEquipmentPoolModal({ gymId });
}

export async function addMaxEquipmentFromPoolModal() {
  const gymId = _currentEquipmentModalGymId();
  if (!gymId) {
    _toast('헬스장을 먼저 선택하세요', 'warning');
    return;
  }
  const name = String(document.getElementById('max-equipment-name')?.value || '').trim();
  const category = document.getElementById('max-equipment-category')?.value || 'machine';
  if (!name) {
    _toast('기구 이름을 입력하세요', 'warning');
    return;
  }
  const pool = await import('../../data/data-equipment-pool.js');
  await pool.createGymExclusive(gymId, { name, category, movementIds: [] });
  _toast(`${name} 추가 완료`, 'success');
  openMaxEquipmentPoolModal({ gymId });
}

export async function updateMaxEquipmentFromPoolModal(poolId, row = null) {
  if (!poolId) return;
  const target = row || Array.from(document.querySelectorAll('[data-equipment-row]'))
    .find(item => item.getAttribute('data-pool-id') === poolId);
  const name = String(target?.querySelector('[data-equipment-field="name"]')?.value || '').trim();
  const category = target?.querySelector('[data-equipment-field="category"]')?.value || 'machine';
  if (!name) {
    _toast('기구 이름을 입력하세요', 'warning');
    return;
  }
  const pool = await import('../../data/data-equipment-pool.js');
  await pool.updateEquipment(poolId, { name, category });
  _toast(`${name} 수정 완료`, 'success');
  openMaxEquipmentPoolModal({ gymId: _currentEquipmentModalGymId() });
}

async function _removeBenchmarksFromMaxCycle(predicate) {
  const cycle = _getMaxCycleSafe();
  if (!cycle || !Array.isArray(cycle.benchmarks) || typeof predicate !== 'function') return false;
  const benchmarks = cycle.benchmarks.filter(benchmark => !predicate(benchmark));
  if (benchmarks.length === cycle.benchmarks.length) return false;
  await saveMaxCycle({ ...cycle, benchmarks, updatedAt: Date.now() });
  return true;
}

export async function deleteMaxEquipmentFromPool(poolId) {
  if (!poolId) return;
  const { confirmSimple } = await import('../../utils/confirm-modal.js');
  if (!(await confirmSimple('이 헬스장 전용 기구를 삭제할까요? 삭제하면 이 기구는 추천 후보에서 빠집니다.', { destructive: true }))) return;
  const gymId = _currentEquipmentModalGymId();
  const pool = await import('../../data/data-equipment-pool.js');
  await pool.deleteEquipment(poolId);
  const removedBenchmarks = await _removeBenchmarksFromMaxCycle(benchmark => benchmark?.equipmentPoolId === poolId);
  _toast(removedBenchmarks ? '기구와 연결 벤치마크를 삭제했어요' : '기구를 삭제했어요', 'success');
  openMaxEquipmentPoolModal({ gymId });
}

export function closeMaxEquipmentPoolModal(event) {
  if (event && event.target?.id !== 'max-equipment-pool-modal') return;
  const el = document.getElementById('max-equipment-pool-modal');
  if (el) el.classList.remove('open');
}

function _suspectExerciseReason(ex) {
  const reasons = [];
  const gymIds = [ex?.gymId, ex?.primaryGymId, ...(Array.isArray(ex?.gymTags) ? ex.gymTags.filter(g => g && g !== '*') : [])].filter(Boolean);
  if (new Set(gymIds).size > 1) reasons.push('헬스장 섞임');
  if (!Array.isArray(ex?.muscleIds) || ex.muscleIds.length === 0) reasons.push('세부부위 없음');
  if (!ex?.maxTrackPreference) reasons.push('트랙 미지정');
  if (!ex?.movementId) reasons.push('동작 매핑 없음');
  return reasons.join(' · ') || '검토 가능';
}

function _cleanseSubOptions(selected = '') {
  return [`<option value="">미지정</option>`, ...WEAK_PARTS.map(p =>
    `<option value="${_esc(p.id)}" ${p.id === selected ? 'selected' : ''}>${_esc(p.label)}</option>`
  )].join('');
}

function _cleanseExerciseOptions(selected = '') {
  return getExList().map(ex =>
    `<option value="${_esc(ex.id)}" ${ex.id === selected ? 'selected' : ''}>${_esc(ex.name || ex.id)}</option>`
  ).join('');
}

function _normExerciseName(value = '') {
  return String(value || '').toLowerCase().replace(/[\s·_\-()[\]{}]/g, '');
}

function _exerciseHistoryMatcher(exerciseId) {
  const exList = getExList();
  const exById = new Map(exList.map(ex => [ex.id, ex]));
  const target = exById.get(exerciseId);
  const targetMovementId = target?.movementId || '';
  const targetMovement = targetMovementId ? MOVEMENTS.find(m => m.id === targetMovementId) : null;
  const targetNames = new Set([
    _normExerciseName(target?.name),
    _normExerciseName(targetMovement?.nameKo),
  ].filter(Boolean));

  return (entry = {}) => {
    if (entry.exerciseId === exerciseId) return true;
    const entryEx = exById.get(entry.exerciseId);
    const entryMovementId = entry.movementId || entryEx?.movementId || '';
    if (targetMovementId && entryMovementId === targetMovementId) return true;
    const entryName = _normExerciseName(entry.name || entryEx?.name);
    return !!entryName && targetNames.has(entryName);
  };
}

function _historyEntriesForExercise(exerciseId) {
  const matches = _exerciseHistoryMatcher(exerciseId);
  return Object.entries(getCache() || {})
    .filter(([key, day]) => /^\d{4}-\d{2}-\d{2}$/.test(key) && Array.isArray(day?.exercises))
    .sort(([a], [b]) => b.localeCompare(a))
    .flatMap(([key, day]) => (day.exercises || [])
      .map((entry, idx) => ({ key, entry, idx }))
      .filter(item => matches(item.entry)));
}

function _recordSubPattern(entry, ex) {
  if (Array.isArray(entry?.muscleIds) && entry.muscleIds[0]) return entry.muscleIds[0];
  if (Array.isArray(ex?.muscleIds) && ex.muscleIds[0]) return ex.muscleIds[0];
  const mov = MOVEMENTS.find(m => m.id === (entry?.movementId || ex?.movementId));
  return mov?.subPattern || '';
}

function _recordTrack(entry) {
  const track = entry?.recommendationMeta?.track || entry?.maxPrescription?.benchmarkTrack || entry?.maxTrackPreference || '';
  return track === 'H' ? 'H' : (track === 'M' ? 'M' : '');
}

function _renderCleanseExerciseRows(gyms) {
  return getExList()
    .slice()
    .sort((a, b) => _suspectExerciseReason(b).localeCompare(_suspectExerciseReason(a)) || String(a.name || '').localeCompare(String(b.name || '')))
    .map(ex => {
      const gymId = ex.gymId || ex.primaryGymId || '';
      const sub = Array.isArray(ex.muscleIds) && ex.muscleIds[0] ? ex.muscleIds[0] : (MOVEMENTS.find(m => m.id === ex.movementId)?.subPattern || '');
      const track = ex.maxTrackPreference === 'H' ? 'H' : (ex.maxTrackPreference === 'M' ? 'M' : '');
      const gymOptions = [`<option value="">공통</option>`, ...gyms.map(g => `<option value="${_esc(g.id)}" ${g.id === gymId ? 'selected' : ''}>${_esc(g.name || '이름 없는 헬스장')}</option>`)].join('');
      const historyCount = _historyEntriesForExercise(ex.id).length;
      return `
        <div class="wt-max-cleanse-row" data-ex-id="${_esc(ex.id)}">
          <div class="wt-max-cleanse-main">
            <b>${_esc(ex.name || ex.id)}</b>
            <small>${_esc(_suspectExerciseReason(ex))} · 기록 ${historyCount}회</small>
          </div>
          <label><span>헬스장</span><select data-cleanse-field="gymId">${gymOptions}</select></label>
          <label><span>세부부위</span><select data-cleanse-field="subPattern">${_cleanseSubOptions(sub)}</select></label>
          <label><span>기본트랙</span><select data-cleanse-field="track">
            <option value="" ${track ? '' : 'selected'}>자동</option>
            <option value="M" ${track === 'M' ? 'selected' : ''}>볼륨</option>
            <option value="H" ${track === 'H' ? 'selected' : ''}>강도</option>
          </select></label>
          <div class="wt-max-cleanse-row-actions">
            <button type="button" class="wt-max-cleanse-history-btn" data-max-modal-action="open-ex-history" data-ex-id="${_esc(ex.id)}">기록 수정</button>
            <button type="button" class="wt-max-cleanse-delete-btn" data-max-modal-action="delete-cleanse-exercise" data-ex-id="${_esc(ex.id)}">삭제</button>
          </div>
        </div>
      `;
    }).join('');
}

function _setTypeLabel(setType = 'main') {
  if (setType === 'warmup') return '프리';
  if (setType === 'drop') return '드랍';
  if (setType === 'backoff') return '백오프';
  return '본';
}

function _renderExerciseHistoryRows(exerciseId) {
  const items = _historyEntriesForExercise(exerciseId).slice(0, 60);
  if (!items.length) return '<div class="wt-max-cleanse-empty">이 종목의 과거 수행 기록이 없어요.</div>';
  return items.map(({ key, entry, idx }) => {
    const sets = Array.isArray(entry.sets) ? entry.sets : [];
    const ctx = entry.maxRecordContext || {};
    const setRows = sets.map((set, setIdx) => `
      <div class="wt-max-history-set" data-history-set-row data-date-key="${_esc(key)}" data-entry-idx="${idx}" data-set-idx="${setIdx}">
        <div class="wt-max-history-set-no">${setIdx + 1}</div>
        <div class="wt-max-history-set-type">${_esc(_setTypeLabel(set?.setType))}</div>
        <label><span>kg</span><input data-history-set-field="kg" type="number" min="0" max="500" step="0.5" value="${Number(set?.kg) || 0}"></label>
        <label><span>회</span><input data-history-set-field="reps" type="number" min="0" max="100" step="1" value="${Number(set?.reps) || 0}"></label>
      </div>
    `).join('');
    return `
      <div class="wt-max-history-card">
        <div class="wt-max-history-card-head">
          <b>${_esc(key)}</b>
          <small>${sets.length}세트 · ${_esc(entry.name || '운동 기록')}</small>
        </div>
        <div class="wt-max-history-context" data-history-context data-date-key="${_esc(key)}" data-entry-idx="${idx}">
          <label><span>수행조건</span><select data-history-context-field="condition">
            <option value="" ${ctx.condition ? '' : 'selected'}>기본</option>
            <option value="adaptation" ${ctx.condition === 'adaptation' ? 'selected' : ''}>무게 적응기간</option>
            <option value="lifting_shoes" ${ctx.condition === 'lifting_shoes' ? 'selected' : ''}>역도화</option>
            <option value="flat_shoes" ${ctx.condition === 'flat_shoes' ? 'selected' : ''}>평탄화</option>
            <option value="rom_changed" ${ctx.condition === 'rom_changed' ? 'selected' : ''}>가동범위/깊이 변화</option>
          </select></label>
          <label><span>메모</span><input data-history-context-field="note" type="text" maxlength="80" value="${_esc(ctx.note || '')}" placeholder="예: 깊게 앉음, 장비 변경"></label>
        </div>
        <div class="wt-max-history-sets">${setRows || '<div class="wt-max-cleanse-empty">세트 기록이 없어요.</div>'}</div>
      </div>
    `;
  }).join('');
}

function _ensureMaxDataCleanseModal() {
  let el = document.getElementById('max-data-cleanse-modal');
  if (el) return el;
  el = document.createElement('div');
  el.id = 'max-data-cleanse-modal';
  el.className = 'modal-overlay wt-max-cleanse-modal';
  el.innerHTML = `
    <div class="wt-max-cleanse-sheet">
      <div class="wt-max-cleanse-head">
        <div>
          <div class="wt-max-cleanse-title">종목 메타 정리</div>
          <div class="wt-max-cleanse-sub">헬스장, 세부부위, 기본 트랙을 정리하고 종목별 과거 수행값을 수정합니다.</div>
        </div>
        <button type="button" class="wt-max-adjust-close" data-max-modal-action="close-data-cleanse">×</button>
      </div>
      <div id="max-data-cleanse-body"></div>
      <div class="wt-max-cleanse-actions">
        <button type="button" class="wt-max-rec-secondary" data-max-modal-action="close-data-cleanse">닫기</button>
        <button type="button" class="wt-max-rec-accept" data-max-modal-action="save-data-cleanse">저장</button>
      </div>
    </div>
  `;
  _bindMaxModalActions(el, {
    backdrop: () => closeMaxDataCleanseModal(),
    'close-data-cleanse': () => closeMaxDataCleanseModal(),
    'save-data-cleanse': () => saveMaxDataCleanseModal(),
    'open-ex-history': (control) => openMaxExerciseHistoryModal(control.getAttribute('data-ex-id')),
    'delete-cleanse-exercise': (control) => deleteMaxCleanseExercise(control.getAttribute('data-ex-id')),
  });
  document.body.appendChild(el);
  return el;
}

export function openMaxDataCleanseModal() {
  const el = _ensureMaxDataCleanseModal();
  renderMaxDataCleanseBody();
  el.classList.add('open');
}

export function setMaxDataCleanseTab(mode = 'exercises') {
  const el = document.getElementById('max-data-cleanse-modal');
  if (!el) return;
  renderMaxDataCleanseBody(mode);
}

function renderMaxDataCleanseBody(mode = 'exercises') {
  const body = document.getElementById('max-data-cleanse-body');
  const gyms = getGyms();
  const rows = _renderCleanseExerciseRows(gyms);
  if (body) body.innerHTML = rows || '<div class="wt-max-cleanse-empty">검토할 종목이 없어요.</div>';
}

export function closeMaxDataCleanseModal() {
  document.getElementById('max-data-cleanse-modal')?.classList.remove('open');
}

export async function saveMaxDataCleanseModal() {
  const rows = Array.from(document.querySelectorAll('#max-data-cleanse-body .wt-max-cleanse-row'));
  for (const row of rows) {
    const id = row.getAttribute('data-ex-id');
    const ex = getExList().find(item => item.id === id);
    if (!ex) continue;
    const gymId = row.querySelector('[data-cleanse-field="gymId"]')?.value || '';
    const subPattern = row.querySelector('[data-cleanse-field="subPattern"]')?.value || '';
    const track = row.querySelector('[data-cleanse-field="track"]')?.value || '';
    const major = _normalizeMaxMajor(subPattern || ex.muscleId);
    await saveExercise({
      ...ex,
      gymId: gymId || null,
      primaryGymId: gymId || null,
      gymTags: gymId ? [gymId] : ['*'],
      muscleId: major || ex.muscleId,
      muscleIds: subPattern ? [subPattern] : (Array.isArray(ex.muscleIds) ? ex.muscleIds : []),
      maxTrackPreference: track || null,
      dataCleanedAt: Date.now(),
    });
  }
  closeMaxDataCleanseModal();
  _toast('데이터 클렌징 저장 완료', 'success');
  _scheduleExpertTopAreaRender();
}

export async function deleteMaxCleanseExercise(exerciseId) {
  const ex = getExList().find(item => item.id === exerciseId);
  if (!ex) {
    _toast('삭제할 종목을 찾지 못했어요', 'error');
    return;
  }
  const affected = _historyEntriesForExercise(exerciseId);
  const ok = await confirmAction({
    title: '종목과 기록을 삭제할까요?',
    message: `"${ex.name || exerciseId}" 종목 자체와 이 종목으로 저장된 과거 운동 기록 ${affected.length}건을 삭제합니다.\n삭제 후에는 추천, 그래프, 벤치마크 근거에서도 빠질 수 있어요.`,
    confirmLabel: '삭제',
    cancelLabel: '취소',
    destructive: true,
  });
  if (!ok) return;

  const cache = getCache() || {};
  const dates = [...new Set(affected.map(item => item.key))];
  try {
    for (const key of dates) {
      const nextExercises = (cache[key]?.exercises || []).filter(entry => entry?.exerciseId !== exerciseId);
      await saveDay(key, { exercises: nextExercises }, { mode: 'merge', rethrow: true });
      if (key === _todayKey() && S?.workout) S.workout.exercises = JSON.parse(JSON.stringify(nextExercises));
    }
    await deleteExercise(exerciseId);
    renderMaxDataCleanseBody();
    closeMaxExerciseHistoryModal();
    _toast(`종목과 기록 ${affected.length}건을 삭제했어요`, 'success');
    _scheduleExpertTopAreaRender();
  } catch (err) {
    console.warn('[deleteMaxCleanseExercise]:', err);
    _toast('삭제 실패', 'error');
  }
}

function _ensureMaxExerciseHistoryModal() {
  let el = document.getElementById('max-exercise-history-modal');
  if (el) return el;
  el = document.createElement('div');
  el.id = 'max-exercise-history-modal';
  el.className = 'modal-overlay wt-max-history-modal';
  el.innerHTML = `
    <div class="wt-max-cleanse-sheet wt-max-history-sheet">
      <div class="wt-max-cleanse-head">
        <div>
          <div class="wt-max-cleanse-title" id="max-ex-history-title">과거 수행값 수정</div>
          <div class="wt-max-cleanse-sub">이 종목으로 기록된 과거 세트의 무게와 횟수를 고칩니다.</div>
        </div>
        <button type="button" class="wt-max-adjust-close" data-max-modal-action="close-ex-history">×</button>
      </div>
      <div id="max-ex-history-body"></div>
      <div class="wt-max-cleanse-actions">
        <button type="button" class="wt-max-rec-secondary" data-max-modal-action="close-ex-history">닫기</button>
        <button type="button" class="wt-max-rec-accept" data-max-modal-action="save-ex-history">저장</button>
      </div>
    </div>
  `;
  _bindMaxModalActions(el, {
    backdrop: () => closeMaxExerciseHistoryModal(),
    'close-ex-history': () => closeMaxExerciseHistoryModal(),
    'save-ex-history': () => saveMaxExerciseHistoryModal(),
  });
  document.body.appendChild(el);
  return el;
}

export function openMaxExerciseHistoryModal(exerciseId) {
  const ex = getExList().find(item => item.id === exerciseId);
  const el = _ensureMaxExerciseHistoryModal();
  el.dataset.exerciseId = exerciseId || '';
  const title = document.getElementById('max-ex-history-title');
  const body = document.getElementById('max-ex-history-body');
  if (title) title.textContent = `${ex?.name || '종목'} 과거 수행값`;
  if (body) body.innerHTML = _renderExerciseHistoryRows(exerciseId);
  el.classList.add('open');
}

export function closeMaxExerciseHistoryModal() {
  document.getElementById('max-exercise-history-modal')?.classList.remove('open');
}

export async function saveMaxExerciseHistoryModal() {
  const rows = Array.from(document.querySelectorAll('#max-ex-history-body [data-history-set-row]'));
  const contextRows = Array.from(document.querySelectorAll('#max-ex-history-body [data-history-context]'));
  const cache = getCache() || {};
  const byDate = new Map();
  for (const row of rows) {
    const key = row.getAttribute('data-date-key');
    const idx = Number(row.getAttribute('data-entry-idx'));
    const setIdx = Number(row.getAttribute('data-set-idx'));
    if (!key || !Number.isInteger(idx) || !Number.isInteger(setIdx)) continue;
    if (!byDate.has(key)) {
      byDate.set(key, JSON.parse(JSON.stringify(cache[key]?.exercises || [])));
    }
    const list = byDate.get(key);
    const entry = list[idx];
    if (!entry || !Array.isArray(entry.sets) || !entry.sets[setIdx]) continue;
    const kgRaw = row.querySelector('[data-history-set-field="kg"]')?.value;
    const repsRaw = row.querySelector('[data-history-set-field="reps"]')?.value;
    const kg = Math.max(0, Number(kgRaw) || 0);
    const reps = Math.max(0, Math.floor(Number(repsRaw) || 0));
    entry.sets[setIdx] = {
      ...entry.sets[setIdx],
      kg,
      reps,
      done: entry.sets[setIdx].done === false ? false : true,
    };
    entry.historyEditedAt = Date.now();
  }
  for (const row of contextRows) {
    const key = row.getAttribute('data-date-key');
    const idx = Number(row.getAttribute('data-entry-idx'));
    if (!key || !Number.isInteger(idx)) continue;
    if (!byDate.has(key)) {
      byDate.set(key, JSON.parse(JSON.stringify(cache[key]?.exercises || [])));
    }
    const list = byDate.get(key);
    const entry = list[idx];
    if (!entry) continue;
    const condition = row.querySelector('[data-history-context-field="condition"]')?.value || '';
    const note = row.querySelector('[data-history-context-field="note"]')?.value?.trim() || '';
    entry.maxRecordContext = condition || note ? {
      condition,
      note,
      updatedAt: Date.now(),
    } : null;
    entry.historyEditedAt = Date.now();
  }
  for (const [key, exercises] of byDate.entries()) {
    await saveDay(key, { exercises }, { mode: 'merge', rethrow: true });
    if (key === _todayKey() && S?.workout) S.workout.exercises = JSON.parse(JSON.stringify(exercises));
  }
  closeMaxExerciseHistoryModal();
  _toast('과거 수행값 저장 완료', 'success');
  _scheduleExpertTopAreaRender();
}

// ── 추천 칩 클릭 → 오늘 세션에 종목 추가 ────────────────────────
export async function applyMaxSuggestion(movementId, weakPart = null, recMeta = {}) {
  const mov = MOVEMENTS.find(m => m.id === movementId);
  if (!mov) {
    console.warn('[applyMaxSuggestion] unknown movementId:', movementId);
    _toast('동작을 찾을 수 없어요', 'error');
    return;
  }

  // 이미 오늘 세션에 같은 movementId가 있으면 토스트만 띄우고 종료
  const existing = (S?.workout?.exercises || []).find(e => {
    const ex = getExList().find(x => x.id === e.exerciseId);
    return ex?.movementId === movementId;
  });
  if (existing) {
    _toast('이미 오늘 세션에 있는 종목이에요', 'info');
    return;
  }

  const activeCycle = _getMaxCycleSafe();

  // exList에 매칭되는 ex 있으면 재사용, 없으면 새로 등록 (gymId=null — 맥스는 체육관 비의존)
  let exId = null;
  const benchmarkExerciseId = (activeCycle?.benchmarks || []).find(b => b?.movementId === movementId && b?.exerciseId)?.exerciseId || null;
  const matched = getExList().find(e => benchmarkExerciseId && e.id === benchmarkExerciseId)
    || getExList().find(e => e.movementId === movementId);
  if (matched) {
    exId = matched.id;
  } else {
    try {
      exId = generateId();
      const sharedGym = ['barbell', 'dumbbell', 'bodyweight'].includes(mov.equipment_category);
      const currentGymId = S?.workout?.currentGymId || getExpertPreset()?.currentGymId || null;
      await saveExercise({
        id: exId,
        muscleId: mov.primary,
        name: mov.nameKo,
        movementId: mov.id,
        brand: '', machineType: '',
        maxWeightKg: null,
        incrementKg: mov.stepKg || 2.5,
        weightUnit: 'kg',
        gymId: sharedGym ? null : currentGymId,
        gymTags: sharedGym ? ['*'] : (currentGymId ? [currentGymId] : ['*']),
        primaryGymId: sharedGym ? null : currentGymId,
        notes: '',
      });
    } catch (e) {
      console.warn('[applyMaxSuggestion.saveExercise]:', e);
      _toast('종목 등록 실패', 'error');
      return;
    }
  }

  // S.workout.exercises 에 추가
  if (!S.workout) S.workout = { exercises: [] };
  if (!Array.isArray(S.workout.exercises)) S.workout.exercises = [];
  const meta = _ensureMaxMeta();
  const recommendationId = _buildRecommendationId(recMeta.kind || (weakPart ? 'weak_focus' : 'starter'), mov.id, weakPart || mov.subPattern);
  const cycleSnapshot = activeCycle ? buildRenderedMaxCycleSnapshot({
    cycle: activeCycle,
    cache: getCache(),
    exList: getExList(),
    todayKey: _todayKey(),
  }) : null;
  let exMeta = getExList().find(e => e.id === exId) || null;
  const preferredSessionType = exMeta?.maxTrackPreference === 'H'
    ? 'heavy_volume'
    : (exMeta?.maxTrackPreference === 'M' ? 'high_volume' : meta.sessionType);
  let prescription = _applyFrameworkPrescription(buildMaxPrescription({
    cache: getCache(),
    exList: getExList(),
    movement: mov,
    exerciseId: exId,
    todayKey: _todayKey(),
    sessionType: preferredSessionType,
    weakTarget: !!weakPart,
  }), mov, { weakTarget: !!weakPart });
  prescription = _applyPrescriptionOverride(prescription, recMeta.override);
  if (prescription?.exerciseId && getExList().some(e => e.id === prescription.exerciseId)) {
    exId = prescription.exerciseId;
    exMeta = getExList().find(e => e.id === exId) || exMeta;
  }
  S.workout.exercises.push({
    exerciseId: exId,
    muscleId: exMeta?.muscleId || mov.primary,
    name: exMeta?.name || mov.nameKo,
    movementId: mov.id,
    recommendationMeta: {
      mode: 'max',
      id: recommendationId,
      kind: recMeta.kind || (weakPart ? 'weak_focus' : 'starter'),
      reason: recMeta.reason || '',
      userAction: recMeta.modified ? 'modified' : 'accepted',
      acceptedAt: Date.now(),
      primaryMajor: _movementMajor(mov),
      subPattern: weakPart || mov.subPattern || null,
      cycleId: activeCycle?.id || null,
      cycleWeek: cycleSnapshot?.weekIndex || null,
      track: prescription?.benchmarkTrack || prescription?.track || cycleSnapshot?.track || (meta.sessionType === 'heavy_volume' ? 'H' : 'M'),
      gymScope: { sessionGymId: S.workout.currentGymId || null, tag: ['barbell', 'dumbbell', 'bodyweight'].includes(mov.equipment_category) ? '*' : (S.workout.currentGymId || '*') },
    },
    gymTagAtTime: ['barbell', 'dumbbell', 'bodyweight'].includes(mov.equipment_category) ? '*' : (S.workout.currentGymId || '*'),
    maxWeakPart: weakPart || null,
    maxPrescription: _storedPrescription(prescription),
    sets: prescription?.sets || [],
  });

  // 저장 + 헬스 종목 리스트 갱신 + 카드 재렌더
  // 실패 시 rollback — in-memory와 Firestore 불일치 방지 (data-guardian 권장).
  try {
    const { saveWorkoutDay } = await import('../save.js');
    await saveWorkoutDay({ silent: true });
  } catch (e) {
    console.warn('[applyMaxSuggestion.save]:', e);
    // push한 항목 제거 (마지막 요소가 우리가 추가한 것이라고 가정)
    const last = S.workout.exercises[S.workout.exercises.length - 1];
    if (last && last.exerciseId === exId && last.movementId === mov.id) {
      S.workout.exercises.pop();
    }
    _toast('저장 실패 — 다시 시도해주세요', 'error');
    return;
  }
  try {
    const { _renderExerciseList } = await import('../exercises.js');
    _renderExerciseList();
  } catch (e) { console.warn('[applyMaxSuggestion.renderList]:', e); }

  _scheduleExpertTopAreaRender();
  _toast(`${mov.nameKo} 추가 — ${weakPart ? '약점 블록' : '보강'} 시작!`, 'success');
}

export function rejectMaxSuggestion(recId, movementId = '') {
  const meta = _ensureMaxMeta();
  if (!Array.isArray(meta.rejectedRecommendations)) meta.rejectedRecommendations = [];
  const id = recId || _buildRecommendationId('unknown', movementId || 'unknown');
  if (!meta.rejectedRecommendations.includes(id)) meta.rejectedRecommendations.push(id);
  meta.rejectedRecommendations = meta.rejectedRecommendations.slice(-30);
  _saveMaxMetaSoon();
  _toast('이번 세션 추천에서 제외했어요', 'info');
  _scheduleExpertTopAreaRender();
}

function _ensureMaxBlueprintModal() {
  let el = document.getElementById('max-blueprint-modal');
  if (el) return el;
  const container = document.getElementById('modals-container') || document.body;
  const wrapper = document.createElement('div');
  wrapper.innerHTML = `
    <div class="modal-overlay" id="max-blueprint-modal">
      <div class="wt-max-blueprint-sheet">
        <div class="wt-max-blueprint-head">
          <div>
            <div class="wt-max-blueprint-title">테스트모드 청사진</div>
            <div class="wt-max-blueprint-sub">6주 성장판, 프레임워크, 부위별 주간 세트 목표를 저장합니다.</div>
          </div>
          <button type="button" class="wt-max-blueprint-close" data-max-modal-action="close-blueprint">×</button>
        </div>
        <div id="max-blueprint-body"></div>
      </div>
    </div>
  `;
  container.appendChild(wrapper.firstElementChild);
  el = document.getElementById('max-blueprint-modal');
  _bindMaxModalActions(el, {
    backdrop: () => closeMaxBlueprintModal(),
    'close-blueprint': () => closeMaxBlueprintModal(),
    'save-blueprint': () => saveMaxBlueprintModal(),
  });
  return el;
}

export function openMaxBlueprintModal() {
  const el = _ensureMaxBlueprintModal();
  const body = document.getElementById('max-blueprint-body');
  const plan = _getMaxPlan();
  const frameworkOptions = Object.entries(MAX_FRAMEWORKS).map(([value, meta]) =>
    `<option value="${_esc(value)}" ${plan.framework === value ? 'selected' : ''}>${_esc(meta.label)}</option>`
  ).join('');
  const targetRows = MAJOR_PARTS.map(part => `
    <label class="wt-max-blueprint-target">
      <span>${_esc(part.label)}</span>
      <input id="max-plan-target-${_esc(part.id)}" type="number" min="0" max="30" step="1" value="${Number(plan.targetSetsByMajor?.[part.id]) || MAX_DEFAULT_TARGET_SETS[part.id] || 8}">
    </label>
  `).join('');
  body.innerHTML = `
    <div class="wt-max-blueprint-grid">
      <label class="wt-max-blueprint-field">
        <span>프레임워크</span>
        <select id="max-plan-framework">${frameworkOptions}</select>
      </label>
      <label class="wt-max-blueprint-field">
        <span>시작일</span>
        <input id="max-plan-start" type="date" value="${_esc(plan.startDate || _todayDateInputValue())}">
      </label>
      <label class="wt-max-blueprint-field">
        <span>기간(주)</span>
        <input id="max-plan-weeks" type="number" min="4" max="12" step="1" value="${Number(plan.weeks) || 8}">
      </label>
      <label class="wt-max-blueprint-field">
        <span>주당 세션</span>
        <input id="max-plan-sessions" type="number" min="2" max="7" step="1" value="${Number(plan.sessionsPerWeek) || 5}">
      </label>
      <label class="wt-max-blueprint-field">
        <span>디로드 주차</span>
        <input id="max-plan-deload" type="number" min="4" max="12" step="1" value="${Number(plan.deloadWeek) || 8}">
      </label>
    </div>
    <div class="wt-max-blueprint-section">
      <div class="wt-max-blueprint-section-title">부위별 주간 목표 세트</div>
      <div class="wt-max-blueprint-targets">${targetRows}</div>
    </div>
    <div class="wt-max-blueprint-section">
      <div class="wt-max-blueprint-section-title">5/3/1 Training Max</div>
      <div class="wt-max-blueprint-grid">
        ${[
          ['bench', '벤치'],
          ['squat', '스쿼트'],
          ['deadlift', '데드'],
          ['ohp', 'OHP'],
        ].map(([key, label]) => `
          <label class="wt-max-blueprint-field">
            <span>${label}</span>
            <input id="max-plan-lift-${key}" type="number" min="0" max="400" step="2.5" value="${Number(plan.lifts?.[key]?.tm) || ''}" placeholder="kg">
          </label>
        `).join('')}
      </div>
    </div>
    <div class="wt-max-blueprint-actions">
      <button type="button" class="wt-max-rec-secondary" data-max-modal-action="close-blueprint">취소</button>
      <button type="button" class="wt-max-rec-accept" data-max-modal-action="save-blueprint">저장</button>
    </div>
  `;
  el.classList.add('open');
}

export function closeMaxBlueprintModal(e) {
  if (e && e.target !== document.getElementById('max-blueprint-modal')) return;
  document.getElementById('max-blueprint-modal')?.classList.remove('open');
}

export async function saveMaxBlueprintModal() {
  const current = _getMaxPlan();
  const targetSetsByMajor = {};
  for (const part of MAJOR_PARTS) {
    const v = Number(document.getElementById(`max-plan-target-${part.id}`)?.value) || 0;
    targetSetsByMajor[part.id] = Math.max(0, Math.min(30, Math.round(v)));
  }
  const lifts = {};
  for (const key of ['bench', 'squat', 'deadlift', 'ohp']) {
    lifts[key] = { tm: Math.max(0, Number(document.getElementById(`max-plan-lift-${key}`)?.value) || 0) };
  }
  const weeks = Math.max(4, Math.min(12, Number(document.getElementById('max-plan-weeks')?.value) || 6));
  const plan = {
    ...current,
    framework: document.getElementById('max-plan-framework')?.value || 'dual_track_progression_v2',
    startDate: document.getElementById('max-plan-start')?.value || _weekStartKey(_todayKey()),
    weeks,
    sessionsPerWeek: Math.max(2, Math.min(7, Number(document.getElementById('max-plan-sessions')?.value) || 5)),
    deloadWeek: Math.max(4, Math.min(weeks, Number(document.getElementById('max-plan-deload')?.value) || weeks)),
    targetSetsByMajor,
    lifts,
    updatedAt: Date.now(),
  };
  try {
    await saveExpertPreset({ maxPlan: plan, mode: 'max', enabled: true });
    closeMaxBlueprintModal();
    _scheduleExpertTopAreaRender();
    _toast('테스트모드 청사진 저장 완료', 'success');
  } catch (err) {
    console.warn('[saveMaxBlueprintModal]:', err);
    _toast('청사진 저장 실패', 'error');
  }
}

export function toggleMaxWeakPart(partId) {
  if (!partId) return;
  const meta = _ensureMaxMeta();
  const set = new Set(meta.selectedWeakParts);
  if (set.has(partId)) set.delete(partId);
  else set.add(partId);
  meta.selectedWeakParts = [...set];
  _saveMaxMetaSoon();
  _scheduleExpertTopAreaRender();
}

export function setMaxSessionType(type) {
  const meta = _ensureMaxMeta();
  meta.sessionType = type === 'heavy_volume' ? 'heavy_volume' : 'high_volume';
  _saveMaxMetaSoon();
  _scheduleExpertTopAreaRender();
}

export function setMaxMajorPart(partId) {
  if (!partId || !MAJOR_LABEL[partId]) return;
  const meta = _ensureMaxMeta();
  meta.selectedMajors = [partId];
  meta.majorGateOpen = false;
  meta.selectedWeakParts = _filterWeakPartsByMajors(meta.selectedWeakParts, meta.selectedMajors);
  _saveMaxMetaSoon();
  _scheduleExpertTopAreaRender();
}

export function toggleMaxMajorPart(partId) {
  if (!partId || !MAJOR_LABEL[partId]) return;
  const meta = _ensureMaxMeta();
  const set = new Set(Array.isArray(meta.selectedMajors)
    ? meta.selectedMajors.map(_normalizeMaxMajor).filter(Boolean)
    : []);
  if (set.has(partId)) set.delete(partId);
  else set.add(partId);
  meta.selectedMajors = [...set];
  meta.majorGateOpen = true;
  meta.selectedWeakParts = _filterWeakPartsByMajors(meta.selectedWeakParts, meta.selectedMajors);
  _saveMaxMetaSoon();
  _scheduleExpertTopAreaRender();
}

export function confirmMaxMajorParts() {
  const meta = _ensureMaxMeta();
  if (!Array.isArray(meta.selectedMajors) || !meta.selectedMajors.length) {
    _toast('오늘 할 부위를 하나 이상 선택하세요', 'warning');
    return;
  }
  meta.majorGateOpen = false;
  _saveMaxMetaSoon();
  _scheduleExpertTopAreaRender();
}

export function clearMaxMajorPart() {
  const meta = _ensureMaxMeta();
  meta.selectedMajors = [];
  meta.majorGateOpen = true;
  _saveMaxMetaSoon();
  _scheduleExpertTopAreaRender();
}

export function toggleMaxWeakBlockTimer() {
  const meta = _ensureMaxMeta();
  if (meta.weakBlock.activeStartedAt) {
    const add = Math.max(0, Math.floor((Date.now() - meta.weakBlock.activeStartedAt) / 1000));
    meta.weakBlock.durationSec = Math.max(0, Math.floor(Number(meta.weakBlock.durationSec) || 0)) + add;
    meta.weakBlock.activeStartedAt = null;
    _toast(`약점 블록 ${_fmtWeakTime(meta.weakBlock.durationSec)} 기록`, 'success');
  } else {
    if (!meta.selectedWeakParts.length) {
      _toast('약점 부위를 먼저 선택하세요', 'warning');
      return;
    }
    meta.weakBlock.activeStartedAt = Date.now();
    _toast('약점 블록 타이머 시작', 'success');
  }
  _saveMaxMetaSoon();
  _scheduleExpertTopAreaRender();
}

function _saveMaxMetaSoon() {
  import('../save.js')
    .then(m => m.saveWorkoutDay?.({ silent: true }))
    .catch(e => console.warn('[maxMeta.save]:', e));
}

// ── 미니 위자드 (3-scene) ───────────────────────────────────────
// 모달 컨테이너: #max-onboarding-modal
// 내부 state: _maxObState
const _maxObState = {
  step: 1,
};

function _resetMaxOb() {
  _maxObState.step = 1;
}

export async function openMaxMiniOnboarding() {
  _resetMaxOb();
  let el = document.getElementById('max-onboarding-modal');
  // modal-manager가 늦게 로드되거나 새 모달 항목이 캐시 미스인 경우 — 직접 lazy 로드 시도
  if (!el) {
    try {
      const m = await import('../../modals/max-onboarding-modal.js');
      const container = document.getElementById('modals-container');
      if (container && m.MODAL_HTML) {
        const tmp = document.createElement('div');
        tmp.innerHTML = m.MODAL_HTML;
        while (tmp.firstElementChild) container.appendChild(tmp.firstElementChild);
        el = document.getElementById('max-onboarding-modal');
      }
    } catch (err) {
      console.warn('[openMaxMiniOnboarding] lazy load fail:', err);
    }
  }
  // 모달이 (정상 경로 modal-manager 주입이든, lazy fallback 주입이든) DOM에 있다면
  // 매번 _initMaxOnboardingEvents 를 호출 — dataset.bound 가드로 멱등하므로 중복 안전.
  // 핵심: expert.js 모듈 초기 setTimeout 시점엔 modal DOM 이 없어서 바인딩이 누락됨.
  //   → 모달 표시 직전에 바인딩하면 이벤트 핸들러가 항상 살아있음.
  if (el) _initMaxOnboardingEvents();
  if (!el) {
    console.warn('[max-onboarding] modal element 없음 → 디폴트값으로 즉시 활성화 fallback');
    // 모달 없으면 디폴트값으로 즉시 활성화 fallback (목표는 'hypertrophy'로 default)
    try {
        await saveExpertPreset({
          mode: 'max', enabled: true,
          ...MAX_DEFAULTS,
          maxPlan: _defaultMaxPlan(_todayKey()),
          currentGymId: null,
        });
      // 카드 노출 토글
      try {
        const { setExpertViewShown } = await import('../expert.js');
        setExpertViewShown(true);
      } catch {}
      _scheduleExpertTopAreaRender();
      _toast('테스트 모드 켜짐', 'success');
    } catch (err) {
      console.warn('[max-onboarding fallback save]:', err);
      _toast('테스트 모드 켜기 실패', 'error');
    }
    return;
  }
  // .modal-overlay 는 .open 으로 display:flex 노출 (style.css:399). .active 가 아님!
  el.classList.add('open');
  _renderMaxOb();
}

export function closeMaxMiniOnboarding() {
  const el = document.getElementById('max-onboarding-modal');
  if (el) el.classList.remove('open');
}

function _renderMaxOb() {
  const body = document.getElementById('max-ob-body');
  if (!body) return;
  body.innerHTML = _renderMaxObStep1();
}

function _renderMaxObStep1() {
  return `
    <div class="wt-max-ob-step">
      <div class="wt-max-ob-title">테스트 모드 기준으로 시작합니다</div>
      <div class="wt-max-ob-sub">주 5-6회 · 한 세션 90분 · RIR 1-2 · 근비대/수행능력 전제입니다.</div>
      <div class="wt-max-ob-opts">
        <div class="wt-max-ob-opt is-on">
          <div class="wt-max-ob-opt-label">목표와 빈도는 묻지 않음</div>
          <div class="wt-max-ob-opt-sub">대신 오늘 세션 타입과 약점 부위를 운동 화면에서 매일 조정합니다.</div>
        </div>
        <div class="wt-max-ob-opt is-on">
          <div class="wt-max-ob-opt-label">약점 블록 타이머 사용</div>
          <div class="wt-max-ob-opt-sub">선택한 세부 약점 부위의 시간/세트/볼륨을 캘린더에 별도 집계합니다.</div>
        </div>
      </div>
      <div class="wt-max-ob-foot">
        <button type="button" class="wt-max-ob-skip" data-close-max-ob>닫기</button>
        <button type="button" class="wt-max-ob-next" data-finish>테스트 모드 켜기 ✓</button>
      </div>
    </div>
  `;
}

// 모달 이벤트 위임 — modal-manager가 DOM 주입 후 한 번만 바인딩
export function _initMaxOnboardingEvents() {
  const root = document.getElementById('max-onboarding-modal');
  if (!root || root.dataset.bound === '1') return;
  root.dataset.bound = '1';

  root.addEventListener('click', async (e) => {
    const target = e.target;

    // 닫기 (배경/X)
    if (target.matches('.wt-max-ob-back-overlay') || target.matches('[data-close-max-ob]')) {
      closeMaxMiniOnboarding();
      return;
    }

    if (target.closest('[data-finish]')) {
      try {
        await saveExpertPreset({
          mode: 'max',
          enabled: true,
          ...MAX_DEFAULTS,
          maxPlan: _defaultMaxPlan(_todayKey()),
          currentGymId: null,           // 맥스 — gym 비의존
          snoozedUntil: null,
        });
        closeMaxMiniOnboarding();
        // 카드 노출 토글 — 위자드 직후 곧바로 추천 카드가 보이도록
        try {
          const { setExpertViewShown } = await import('../expert.js');
          setExpertViewShown(true);
        } catch {}
        _scheduleExpertTopAreaRender();
        requestAppRender();
        _toast('테스트 모드 켜짐 — 직전 같은 부위 운동 분석 시작!', 'success');
      } catch (err) {
        console.warn('[max-ob.finish]:', err);
        _toast('저장 실패', 'error');
      }
    }
  });
}
