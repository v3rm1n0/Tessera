import { api } from '../api.js';
import { el } from '../app.js';
import { renderSettingsControls } from '../settings.js';
import { t } from '../i18n.js';
import { brandMark } from '../ui.js';

/** `prefill`: { username, notice } when the screen is shown because a session ended. */
export function renderLogin(root, onSuccess, onCancel = null, { username: prefilled = '', notice = '' } = {}) {
  const error = el('div', { class: 'error-text', role: 'alert', hidden: '' });
  const username = el('input', { type: 'text', autocomplete: 'username', required: '', value: prefilled });
  const password = el('input', { type: 'password', autocomplete: 'current-password', required: '' });
  const submit = el('button', { class: 'btn full', type: 'submit' }, t('login.submit'));

  const cancel = onCancel
    ? el('button', {
        class: 'btn secondary full mt-1', type: 'button', onclick: onCancel,
      }, t('common.cancel'))
    : null;

  const form = el('form', {},
    notice ? el('div', { class: 'notice', role: 'status' }, notice) : null,
    el('label', { class: 'field' }, el('span', {}, t('login.username')), username),
    el('label', { class: 'field' }, el('span', {}, t('login.password')), password),
    error,
    submit,
    cancel);

  form.addEventListener('submit', async e => {
    e.preventDefault();
    submit.disabled = true;
    error.hidden = true;
    try {
      const result = await api.post('/api/login', { username: username.value, password: password.value }, { skipAuthHandler: true });
      onSuccess(result);
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
      submit.disabled = false;
    }
  });

  root.replaceChildren(
    el('div', { class: 'login-wrap' },
      el('div', { class: 'login-card' },
        brandMark('h1'),
        form,
        el('div', { class: 'mt-3' }, renderSettingsControls()))));
  (prefilled ? password : username).focus();
}
