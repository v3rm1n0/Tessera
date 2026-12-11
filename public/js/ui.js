import { el } from './app.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { generatePassword } from './password.js';

/**
 * A name with a pencil button: clicking it swaps the name for a text field (Enter or Save stores,
 * Escape or Cancel leaves it). `onSave(newName)` returns a promise; when it rejects the message is
 * shown and the field stays open for another try.
 */
export function editableName({ tag = 'div', attrs = {}, name, onSave, label = t('common.rename'), wrapClass = '' }) {
  const text = el(tag, attrs, name);
  const pencil = el('button', { class: 'btn-icon', type: 'button', title: label, 'aria-label': label }, icon('edit'));
  const wrap = el('span', { class: `editable ${wrapClass}`.trim() }, text, pencil);
  let current = name;

  pencil.addEventListener('click', () => {
    const input = el('input', { type: 'text', value: current, maxlength: '100', 'aria-label': label });
    const save = el('button', { class: 'btn sm', type: 'submit' }, t('common.save'));
    const cancel = el('button', { class: 'btn secondary sm', type: 'button' }, t('common.cancel'));
    const form = el('form', { class: 'inline-form editable-form' }, input, save, cancel);
    const close = () => wrap.replaceChildren(text, pencil);

    form.addEventListener('submit', async e => {
      e.preventDefault();
      const value = input.value.trim();
      if (!value || value === current) return close();
      save.disabled = true;
      try {
        await onSave(value);
        current = value;
        text.textContent = value;
        close();
      } catch (err) {
        notify(err);
        save.disabled = false;
        input.focus();
      }
    });
    cancel.addEventListener('click', close);
    input.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
    wrap.replaceChildren(form);
    input.focus();
    input.select();
  });
  return wrap;
}

/** A password input plus a button that fills it with a generated password and shows it, so it can be handed over. */
export function passwordInput({ placeholder, label = t('admin.generatePassword') } = {}) {
  const input = el('input', { type: 'password', placeholder, autocomplete: 'new-password' });
  const generate = el('button', { class: 'btn secondary sm', type: 'button', title: label }, t('admin.generate'));
  generate.addEventListener('click', () => {
    input.type = 'text';
    input.value = generatePassword();
    input.focus();
    input.select();
  });
  return { input, generate };
}

let toastHost = null;

/** A message that fades on its own: `notify(err)` for failures, `notify(text, 'success')` for confirmations. */
export function notify(message, kind = 'error') {
  const text = typeof message === 'string' ? message : (message?.message || String(message));
  if (!toastHost?.isConnected) {
    toastHost = el('div', { class: 'toasts', 'aria-live': 'polite' });
    document.body.append(toastHost);
  }
  const toast = el('div', { class: `toast ${kind}`, role: kind === 'error' ? 'alert' : 'status' }, text);
  toastHost.append(toast);
  setTimeout(() => toast.remove(), kind === 'error' ? 6000 : 3000);
}

/** The themed replacement for window.confirm: resolves true when the person confirms. */
export function confirmDialog(message, { danger = true } = {}) {
  return new Promise(resolve => {
    const ok = el('button', { class: `btn ${danger ? 'danger' : ''}`, type: 'button' }, t('common.confirm'));
    const cancel = el('button', { class: 'btn secondary', type: 'button' }, t('common.cancel'));
    const dialog = el('dialog', { class: 'confirm' }, el('p', {}, message), el('div', { class: 'actions' }, cancel, ok));
    const done = value => { dialog.close(); dialog.remove(); resolve(value); };
    ok.addEventListener('click', () => done(true));
    cancel.addEventListener('click', () => done(false));
    dialog.addEventListener('cancel', e => { e.preventDefault(); done(false); });
    document.body.append(dialog);
    dialog.showModal();
    cancel.focus();
  });
}

/** Placeholder shown while a view waits for its data. */
export function loading() {
  return el('div', { class: 'loading', role: 'status' }, t('common.loading'));
}

/** The logo mark followed by the product name. */
export function brandMark(tag = 'span') {
  return el(tag, { class: 'brand-mark' }, icon('logo'), 'Tessera');
}
