export function showToast(message, duration = 2500, type = 'default', opts = null) {
  const existing = document.getElementById('tds-toast');
  if (existing) existing.remove();
  const toast = document.createElement('div');
  toast.id = 'tds-toast';
  toast.className = 'tds-toast';
  toast.dataset.type = type;
  const isUrgent = type === 'error' || type === 'warning';
  toast.setAttribute('role', isUrgent ? 'alert' : 'status');
  toast.setAttribute('aria-live', isUrgent ? 'assertive' : 'polite');
  toast.setAttribute('aria-atomic', 'true');
  const icons = { success: '✓ ', error: '✕ ', warning: '⚠ ', info: 'ℹ ', default: '' };
  const hasAction = opts && typeof opts.action === 'string' && typeof opts.onAction === 'function';
  const effectiveDuration = hasAction ? Math.max(duration, 5000) : duration;

  if (hasAction) {
    toast.classList.add('has-action');
    const msgSpan = document.createElement('span');
    msgSpan.className = 'tds-toast-msg';
    msgSpan.textContent = (icons[type] || '') + message;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tds-toast-action';
    btn.textContent = opts.action;
    btn.setAttribute('aria-label', opts.action);
    btn.addEventListener('click', () => {
      try { opts.onAction(); } finally {
        toast.classList.remove('show');
        setTimeout(() => toast.remove(), 300);
      }
    });
    toast.appendChild(msgSpan);
    toast.appendChild(btn);
  } else {
    toast.textContent = (icons[type] || '') + message;
  }

  document.body.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('show'));
  setTimeout(() => {
    toast.classList.remove('show');
    setTimeout(() => toast.remove(), 300);
  }, effectiveDuration);
  try {
    if (type === 'success') window.haptic?.medium?.();
    else if (type === 'error' || type === 'warning') window.haptic?.light?.();
  } catch {}
}

export function showCenterToast(message, duration = 1800) {
  const existing = document.getElementById('tds-center-toast');
  if (existing) existing.remove();
  const toast = document.createElement('div');
  toast.id = 'tds-center-toast';
  toast.className = 'tds-center-toast';
  toast.setAttribute('role', 'status');
  toast.setAttribute('aria-live', 'polite');
  toast.setAttribute('aria-atomic', 'true');
  const iconSpan = document.createElement('span');
  iconSpan.className = 'tds-center-toast-icon';
  iconSpan.setAttribute('aria-hidden', 'true');
  iconSpan.textContent = '✓';
  const msgSpan = document.createElement('span');
  msgSpan.textContent = String(message ?? '');
  toast.append(iconSpan, msgSpan);
  document.body.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('show'));
  setTimeout(() => {
    toast.classList.remove('show');
    setTimeout(() => toast.remove(), 300);
  }, duration);
}
