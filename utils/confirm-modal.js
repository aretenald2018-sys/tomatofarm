// ================================================================
// utils/confirm-modal.js — 파괴적 액션 공통 확인 모달
//   - Promise<boolean> 반환 (확인: true, 취소/ESC/백드롭: false)
//   - TDS Mobile 규격: title t4(20/29/700), content padding 32/20/20/20
//   - destructive 옵션: 확인 버튼 빨간색(diet-bad)
//   - longPress 옵션(ms): 2초 press-hold 필요 — 실수 방지용
//   - 포커스 관리: 열 때 취소 버튼 포커스(파괴적일수록 보수적), 닫을 때 트리거 복귀
// ================================================================

import { closeModal, openModal } from '../app/overlay-stack.js';

let _confirmModalSequence = 0;

/**
 * 확인 모달을 띄우고 사용자 선택을 Promise로 반환.
 *
 * @param {object} opts
 * @param {string} opts.title - 모달 제목 (t4)
 * @param {string} [opts.message] - 본문 메시지 (여러 줄 \n 허용)
 * @param {string} [opts.confirmLabel='확인'] - 확인 버튼 텍스트
 * @param {string} [opts.cancelLabel='취소'] - 취소 버튼 텍스트
 * @param {boolean} [opts.destructive=false] - 확인 버튼을 destructive 스타일로
 * @param {number} [opts.longPress=0] - long-press 홀드 필요 ms (0이면 일반 클릭)
 * @returns {Promise<boolean>}
 */
export function confirmAction(opts = {}) {
  const {
    title = '확인',
    message = '',
    confirmLabel = '확인',
    cancelLabel = '취소',
    destructive = false,
    longPress = 0,
  } = opts;

  return new Promise((resolve) => {
    const modalId = `confirm-modal-${++_confirmModalSequence}`;
    const overlay = document.createElement('div');
    overlay.id = modalId;
    overlay.className = 'tds-modal-overlay confirm-modal-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.innerHTML = `
      <div class="tds-modal-sheet" role="document">
        <div class="tds-modal-handle"></div>
        <div class="tds-modal-content">
          <h2 class="tds-modal-title">${_escape(title)}</h2>
          ${message ? `<p class="confirm-modal-message">${_escape(message).replace(/\n/g, '<br/>')}</p>` : ''}
          <div class="confirm-modal-actions">
            <button type="button" class="tds-btn secondary confirm-modal-cancel" data-confirm-role="cancel">${_escape(cancelLabel)}</button>
            <button type="button" class="tds-btn ${destructive ? 'destructive' : ''} confirm-modal-confirm${longPress > 0 ? ' long-press' : ''}" data-confirm-role="confirm"${longPress > 0 ? ` data-long-press="${longPress}"` : ''}>
              ${longPress > 0 ? `<span class="long-press-fill"></span><span class="long-press-label">${_escape(confirmLabel)}<small class="long-press-hint">길게 눌러 확인 (${Math.round(longPress / 1000)}초)</small></span>` : _escape(confirmLabel)}
            </button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    openModal(modalId);

    let settled = false;
    const cleanup = (result) => {
      if (settled) return;
      settled = true;
      closeModal(modalId);
      document.removeEventListener('keydown', onKey, true);
      setTimeout(() => {
        overlay.remove();
      }, 150);
      resolve(result);
    };

    // 백드롭 클릭 = 취소
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) cleanup(false);
    });

    // 버튼 핸들러
    const cancelBtn = overlay.querySelector('[data-confirm-role="cancel"]');
    const confirmBtn = overlay.querySelector('[data-confirm-role="confirm"]');
    cancelBtn.addEventListener('click', () => cleanup(false));

    if (longPress > 0) {
      _bindLongPress(confirmBtn, longPress, () => cleanup(true));
    } else {
      confirmBtn.addEventListener('click', () => cleanup(true));
    }

    // ESC 키 = 취소
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        cleanup(false);
      }
    };
    document.addEventListener('keydown', onKey, true);

    // 초기 포커스 — 파괴적 액션은 cancel 에 포커스(실수 방지)
    setTimeout(() => {
      try {
        (destructive ? cancelBtn : confirmBtn).focus();
      } catch {}
    }, 50);
  });
}

/**
 * 일반 confirm() 대체. 간단한 message 하나만 받고 Promise<boolean> 반환.
 */
export function confirmSimple(message, { destructive = false } = {}) {
  return confirmAction({
    title: destructive ? '정말 삭제할까요?' : '확인',
    message,
    destructive,
    confirmLabel: destructive ? '삭제' : '확인',
    cancelLabel: '취소',
  });
}

// ── long-press 2초 홀드 ────────────────────────────────────────
function _bindLongPress(btn, durationMs, onComplete) {
  let timer = null;
  let startAt = 0;
  let rafId = null;
  const fill = btn.querySelector('.long-press-fill');

  const start = (e) => {
    e.preventDefault();
    if (timer) return;
    startAt = Date.now();
    btn.classList.add('pressing');
    timer = setTimeout(() => {
      btn.classList.remove('pressing');
      onComplete();
    }, durationMs);
    const tick = () => {
      const elapsed = Date.now() - startAt;
      const ratio = Math.min(1, elapsed / durationMs);
      if (fill) fill.style.width = (ratio * 100) + '%';
      if (ratio < 1 && timer) rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  };
  const end = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    btn.classList.remove('pressing');
    if (fill) fill.style.width = '0%';
  };

  btn.addEventListener('mousedown', start);
  btn.addEventListener('touchstart', start, { passive: false });
  ['mouseup', 'mouseleave', 'touchend', 'touchcancel', 'blur'].forEach(evt =>
    btn.addEventListener(evt, end)
  );
}

// ── XSS 방지용 간단 escape ─────────────────────────────────────
function _escape(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ── 전역 노출 (HTML onclick 에서 쓰기 위함) ────────────────────
if (typeof window !== 'undefined') {
}

/**
 * 커스텀 입력 모달 (브라우저 기본 prompt() 대체).
 * inputType === 'password'일 때 마스킹 및 표시/숨김 토글을 제공한다.
 * 취소/ESC/백드롭 시 null 반환.
 */
export function promptInput(opts = {}) {
  const {
    title = '입력',
    message = '',
    placeholder = '',
    defaultValue = '',
    inputType = 'text',
    maxLength = 0,
    confirmLabel = '확인',
    cancelLabel = '취소',
  } = opts;

  return new Promise((resolve) => {
    const modalId = `prompt-modal-${++_confirmModalSequence}`;
    const isPassword = inputType === 'password';
    const overlay = document.createElement('div');
    overlay.id = modalId;
    overlay.className = 'tds-modal-overlay confirm-modal-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.innerHTML = `
      <div class="tds-modal-sheet" role="document">
        <div class="tds-modal-handle"></div>
        <div class="tds-modal-content">
          <h2 class="tds-modal-title">${_escape(title)}</h2>
          ${message ? `<p class="confirm-modal-message">${_escape(message).replace(/\n/g, '<br/>')}</p>` : ''}
          <div class="prompt-modal-field">
            <input
              type="${isPassword ? 'password' : _escape(inputType)}"
              class="prompt-modal-input"
              placeholder="${_escape(placeholder)}"
              value="${_escape(defaultValue)}"
              ${maxLength > 0 ? `maxlength="${Number(maxLength)}"` : ''}
              autocomplete="${isPassword ? 'current-password' : 'off'}"
              aria-label="${_escape(title)}"
            />
            ${isPassword ? '<button type="button" class="prompt-modal-pw-toggle" aria-label="비밀번호 표시" aria-pressed="false">보기</button>' : ''}
          </div>
          <div class="confirm-modal-actions">
            <button type="button" class="tds-btn secondary confirm-modal-cancel" data-prompt-role="cancel">${_escape(cancelLabel)}</button>
            <button type="button" class="tds-btn confirm-modal-confirm" data-prompt-role="confirm">${_escape(confirmLabel)}</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    openModal(modalId);

    const inputEl = overlay.querySelector('.prompt-modal-input');
    const cancelBtn = overlay.querySelector('[data-prompt-role="cancel"]');
    const confirmBtn = overlay.querySelector('[data-prompt-role="confirm"]');
    const toggleBtn = overlay.querySelector('.prompt-modal-pw-toggle');

    if (toggleBtn && inputEl) {
      toggleBtn.addEventListener('click', () => {
        const show = inputEl.type === 'password';
        inputEl.type = show ? 'text' : 'password';
        toggleBtn.textContent = show ? '숨김' : '보기';
        toggleBtn.setAttribute('aria-pressed', String(show));
        toggleBtn.setAttribute('aria-label', show ? '비밀번호 숨기기' : '비밀번호 표시');
      });
    }

    let settled = false;
    const cleanup = (value) => {
      if (settled) return;
      settled = true;
      closeModal(modalId);
      document.removeEventListener('keydown', onKey, true);
      setTimeout(() => overlay.remove(), 150);
      resolve(value);
    };

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) cleanup(null);
    });
    cancelBtn.addEventListener('click', () => cleanup(null));
    confirmBtn.addEventListener('click', () => cleanup(inputEl ? inputEl.value : ''));
    inputEl?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        cleanup(inputEl.value);
      }
    });

    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        cleanup(null);
      }
    };
    document.addEventListener('keydown', onKey, true);

    setTimeout(() => {
      try {
        inputEl?.focus();
        inputEl?.select?.();
      } catch {}
    }, 50);
  });
}

/**
 * 다중 선택 모달 — 취소 버튼이 파괴적 동작으로 오동작하지 않도록 명시적 선택지 제공.
 * @returns {Promise<string | null>} 선택한 action.id 또는 취소 시 null
 */
export function chooseAction(opts = {}) {
  const {
    title = '선택',
    message = '',
    actions = [],
    cancelLabel = '취소',
  } = opts;

  return new Promise((resolve) => {
    const modalId = `choice-modal-${++_confirmModalSequence}`;
    const overlay = document.createElement('div');
    overlay.id = modalId;
    overlay.className = 'tds-modal-overlay confirm-modal-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    const actionBtnsHtml = actions.map((act) => {
      const cls = act.variant === 'destructive' ? 'tds-btn destructive' : act.variant === 'secondary' ? 'tds-btn secondary' : 'tds-btn';
      return `<button type="button" class="${cls} choice-modal-btn" data-choice-id="${_escape(act.id)}">${_escape(act.label)}</button>`;
    }).join('');
    overlay.innerHTML = `
      <div class="tds-modal-sheet" role="document">
        <div class="tds-modal-handle"></div>
        <div class="tds-modal-content">
          <h2 class="tds-modal-title">${_escape(title)}</h2>
          ${message ? `<p class="confirm-modal-message">${_escape(message).replace(/\n/g, '<br/>')}</p>` : ''}
          <div class="choice-modal-actions">
            ${actionBtnsHtml}
            <button type="button" class="tds-btn secondary choice-modal-btn" data-choice-cancel="true">${_escape(cancelLabel)}</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    openModal(modalId);

    let settled = false;
    const cleanup = (result) => {
      if (settled) return;
      settled = true;
      closeModal(modalId);
      document.removeEventListener('keydown', onKey, true);
      setTimeout(() => overlay.remove(), 150);
      resolve(result);
    };

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) cleanup(null);
    });
    overlay.querySelector('[data-choice-cancel]')?.addEventListener('click', () => cleanup(null));
    overlay.querySelectorAll('[data-choice-id]').forEach((btn) => {
      btn.addEventListener('click', () => cleanup(btn.dataset.choiceId || null));
    });

    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        cleanup(null);
      }
    };
    document.addEventListener('keydown', onKey, true);

    setTimeout(() => {
      try {
        overlay.querySelector('[data-choice-cancel]')?.focus();
      } catch {}
    }, 50);
  });
}
