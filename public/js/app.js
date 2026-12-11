import { api, setUnauthorizedHandler } from './api.js';
import {
  getAccounts, activeAccount, activeToken,
  addAccount, switchAccount, removeActiveAccount, dropAccount,
} from './session.js';
import { renderLogin } from './views/login.js';
import { renderDashboard } from './views/dashboard.js';
import { renderSectionDetail } from './views/section.js';
import { renderHistory } from './views/history.js';
import { renderCodes } from './views/codes.js';
import { renderLog } from './views/log.js';
import { renderAccount } from './views/account.js';
import { renderScanner } from './views/scanner.js';
import { renderAdmin } from './views/admin.js';
import { renderCardEditor } from './views/card.js';
import { createViewHost } from './view-host.js';
import { initTheme } from './theme.js';
import { t, initI18n } from './i18n.js';
import { renderSettingsControls } from './settings.js';
import { icon } from './icons.js';
import { brandMark, confirmDialog } from './ui.js';
import { closeAllStreams } from './live.js';
import { countForUser } from './offline-queue.js';

export const state = {
  user: null,     // { id, username, role, events: [...] }
  eventId: null,
};

export function currentEvent() {
  return state.user?.events.find(e => e.id === state.eventId) || null;
}

export function selectEvent(id) {
  state.eventId = id;
  localStorage.setItem('tessera_event', String(id));
  route();
}

export async function refreshUser() {
  state.user = await api.get('/api/me', { skipAuthHandler: true });
  const stored = Number(localStorage.getItem('tessera_event'));
  const events = state.user.events;
  state.eventId = events.some(e => e.id === stored) ? stored : ((events.find(e => !e.archived) ?? events[0])?.id ?? null);
}

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (k === 'class') node.className = v;
    else if (v !== null && v !== undefined) node.setAttribute(k, v);
  }
  node.append(...children.flat().filter(c => c !== null && c !== undefined));
  return node;
}

const app = document.getElementById('app');
const views = createViewHost(); // tears views down (e.g. stops the camera), even ones that finish late

const EVENT_ROLES = ['EVENT_ADMIN', 'SCANNER'];

const ROUTES = [
  { path: /^#\/dashboard$/, titleKey: 'title.dashboard', render: renderDashboard, roles: EVENT_ROLES },
  { path: /^#\/sections\/(\d+)$/, titleKey: 'title.section', render: renderSectionDetail, roles: EVENT_ROLES },
  { path: /^#\/scanner$/, titleKey: 'title.scan', render: renderScanner, bare: true, roles: EVENT_ROLES },
  { path: /^#\/history$/, titleKey: 'title.history', render: renderHistory, roles: EVENT_ROLES },
  { path: /^#\/codes$/, titleKey: 'title.codes', render: renderCodes, roles: ['EVENT_ADMIN'] },
  { path: /^#\/log$/, titleKey: 'title.log', render: renderLog, roles: ['EVENT_ADMIN'] },
  { path: /^#\/account$/, titleKey: 'title.account', render: renderAccount, roles: ['OWNER', 'EVENT_ADMIN', 'SCANNER'] },
  { path: /^#\/admin$/, titleKey: 'title.admin', render: renderAdmin, roles: ['OWNER', 'EVENT_ADMIN'] },
  { path: /^#\/card\/(\d+)$/, titleKey: 'title.card', render: renderCardEditor, roles: ['EVENT_ADMIN'] },
];

// German routes of earlier versions, kept so bookmarks and installed apps still land somewhere
const LEGACY_ROUTES = [
  [/^#\/verwaltung$/, () => '#/admin'],
  [/^#\/karte\/(\d+)$/, id => `#/card/${id}`],
];

/** The owner administrates only; day-to-day views belong to the event roles. */
function defaultRoute() {
  return state.user.role === 'OWNER' ? '#/admin' : '#/dashboard';
}

function navItems() {
  const items = [];
  if (EVENT_ROLES.includes(state.user.role)) {
    items.push(
      { hash: '#/dashboard', also: ['#/sections/'], label: t('nav.dashboard'), icon: 'dashboard' },
      { hash: '#/scanner', label: t('nav.scan'), icon: 'scan' },
      { hash: '#/history', label: t('nav.history'), icon: 'history' });
  }
  if (state.user.role === 'EVENT_ADMIN') {
    items.push(
      { hash: '#/codes', label: t('nav.codes'), icon: 'codes' },
      { hash: '#/log', label: t('nav.log'), icon: 'log' });
  }
  if (['OWNER', 'EVENT_ADMIN'].includes(state.user.role)) {
    items.push({ hash: '#/admin', also: ['#/card/'], label: t('nav.admin'), icon: 'settings' });
  }
  return items;
}

function renderShell(title, bare) {
  const sidebar = el('aside', { class: 'sidebar' },
    el('div', { class: 'brand' }, icon('logo', 'icon logo'), 'Tessera'),
    el('nav', { class: 'nav' },
      navItems().map(item =>
        el('a', {
          href: item.hash,
          class: [item.hash, ...(item.also || [])].some(h => location.hash.startsWith(h)) ? 'active' : '',
          'aria-current': [item.hash, ...(item.also || [])].some(h => location.hash.startsWith(h)) ? 'page' : null,
        }, icon(item.icon, 'icon nav-icon'), item.label))),
    accountSwitcher());

  const burger = el('button', { class: 'burger', type: 'button', 'aria-label': t('menu.label') }, icon('menu', 'icon nav-icon'));
  let backdrop = null;
  burger.addEventListener('click', () => {
    sidebar.classList.add('open');
    backdrop = el('div', { class: 'backdrop' });
    backdrop.addEventListener('click', closeMenu);
    document.body.append(backdrop);
  });
  function closeMenu() {
    sidebar.classList.remove('open');
    backdrop?.remove();
  }
  sidebar.addEventListener('click', e => { if (e.target.closest('a')) closeMenu(); });

  const option = ev => el('option', { value: ev.id, ...(ev.id === state.eventId ? { selected: '' } : {}) }, ev.name);
  const liveEvents = state.user.events.filter(ev => !ev.archived);
  const oldEvents = state.user.events.filter(ev => ev.archived);
  const eventPicker = state.user.role !== 'OWNER' && state.user.events.length > 1
    ? el('select', {
        onchange: e => selectEvent(Number(e.target.value)),
        'aria-label': t('event.pick'),
      }, liveEvents.map(option),
        oldEvents.length > 0 ? el('optgroup', { label: t('event.archivedGroup') }, oldEvents.map(option)) : null)
    : null;
  const archivedBadge = currentEvent()?.archived
    ? el('span', { class: 'badge warn' }, t('event.archivedBadge'))
    : null;

  const content = el('div', { class: bare ? '' : 'content' });
  const topbar = el('header', { class: 'topbar' }, burger, el('h1', {}, title), archivedBadge, eventPicker);
  app.replaceChildren(
    el('div', { class: 'shell' },
      sidebar,
      el('main', { class: 'main' }, topbar, content)));
  trackTopbar(topbar);
  return content;
}

let topbarObserver = null;

/** Publishes the real topbar height as --topbar-h; the scanner and the sticky card preview size against it. */
function trackTopbar(topbar) {
  topbarObserver?.disconnect();
  const publish = () => document.documentElement.style.setProperty('--topbar-h', `${topbar.offsetHeight}px`);
  publish();
  if (typeof ResizeObserver === 'function') {
    topbarObserver = new ResizeObserver(publish);
    topbarObserver.observe(topbar);
  }
}

function roleLabel(role) {
  return t('role.' + role);
}

function accountSwitcher() {
  const menu = el('div', { class: 'account-menu', hidden: '' });

  function buildMenu() {
    const accounts = getAccounts();
    menu.replaceChildren(
      ...accounts.map(a => {
        const item = el('button', { class: 'account-item' + (a.username === state.user.username ? ' active' : '') },
          el('div', { class: 'avatar' }, a.username.slice(0, 1)),
          el('div', { class: 'who' },
            el('div', {}, a.username),
            el('div', { class: 'role' }, roleLabel(a.role))),
          a.username === state.user.username ? el('span', { class: 'check' }, icon('check')) : '');
        item.addEventListener('click', () => {
          if (a.username !== state.user.username) {
            closeAllStreams();
            switchAccount(a.username);
            state.user = null;
            route();
          }
        });
        return item;
      }),
      el('div', { class: 'account-sep' }),
      el('button', {
        class: 'account-item',
        onclick: () => { closeAccountMenus(); location.hash = '#/account'; },
      }, el('span', { class: 'avatar' }, icon('settings', 'icon')), t('account.changePassword')),
      el('button', {
        class: 'account-item',
        onclick: () => { state.addingAccount = true; route(); },
      }, el('span', { class: 'avatar' }, icon('plus')), t('account.add')),
      el('button', { class: 'account-item', onclick: doLogout },
        el('span', { class: 'avatar' }, icon('logout', 'icon')), t('account.logout', { name: state.user.username })),
      el('div', { class: 'account-sep' }),
      el('div', { class: 'menu-settings' }, renderSettingsControls()));
  }

  const trigger = el('button', {
    class: 'sidebar-footer account-trigger', type: 'button',
    'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': t('account.menu'),
  },
    el('div', { class: 'avatar' }, state.user.username.slice(0, 1)),
    el('div', { class: 'who' },
      el('div', {}, state.user.username),
      el('div', { class: 'role' }, roleLabel(state.user.role))),
    icon('chevron', 'icon muted'));
  trigger.addEventListener('click', () => {
    const open = !menu.hidden;
    if (!open) buildMenu();
    menu.hidden = open;
    trigger.setAttribute('aria-expanded', String(!open));
  });

  return el('div', { class: 'account-switcher' }, menu, trigger);
}

function closeAccountMenus() {
  for (const menu of document.querySelectorAll('.account-menu')) {
    menu.hidden = true;
    menu.parentElement.querySelector('.account-trigger')?.setAttribute('aria-expanded', 'false');
  }
}
document.addEventListener('click', e => { if (!e.target.closest('.account-switcher')) closeAccountMenus(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeAccountMenus(); });

async function doLogout() {
  closeAccountMenus();
  // a private window has no queue: nothing can be pending there
  const pending = await countForUser(state.user.id).catch(() => 0);
  if (pending > 0 && !await confirmDialog(t('queue.logoutConfirm', { n: pending }))) return;
  closeAllStreams();
  try { await api.post('/api/logout', undefined, { skipAuthHandler: true }); } catch { /* session may already be dead */ }
  removeActiveAccount();
  state.user = null;
  route();
}

const CONNECTION_RETRY_MS = 5000;
let retryTimer = 0;
let pendingLogin = null; // { username, notice } for the login screen after a session ended
let expiring = false;

/** The active account's session is gone: forget it and ask for the password again, prefilled. */
function sessionExpired() {
  const name = activeAccount()?.username;
  if (!name || expiring) return;
  expiring = true;
  closeAllStreams();
  dropAccount(name);
  state.user = null;
  pendingLogin = { username: name, notice: t('session.expired', { name }) };
  route().finally(() => { expiring = false; });
}
setUnauthorizedHandler(sessionExpired);

async function route() {
  clearTimeout(retryTimer);
  const mine = views.begin();

  if (pendingLogin) {
    const prefill = pendingLogin;
    pendingLogin = null;
    return showLogin(true, prefill);
  }
  if (state.addingAccount) {
    state.addingAccount = false;
    return showLogin(true);
  }

  while (!state.user) {
    if (!activeToken()) return showLogin(false);
    try {
      await refreshUser();
    } catch (err) {
      if (!views.isCurrent(mine)) return; // a newer navigation took over while we waited
      if (err.status === 401) {
        // the stored session expired: ask for this account's password instead of silently
        // showing a different account
        const name = activeAccount().username;
        dropAccount(name);
        return showLogin(true, { username: name, notice: t('session.expired', { name }) });
      }
      // the server cannot be reached (offline, or down): the session is fine, so do not ask for a login
      if (err.status === 0 || err.status >= 500) return showConnectionProblem(err.message);
      return showLogin(false);
    }
    if (!views.isCurrent(mine)) return;
  }

  for (const [pattern, target] of LEGACY_ROUTES) {
    const old = location.hash.match(pattern);
    if (old) { location.replace(target(...old.slice(1))); return; }
  }

  const match = ROUTES.map(r => ({ r, m: location.hash.match(r.path) })).find(x => x.m);
  if (!match) {
    location.hash = defaultRoute();
    return;
  }
  const { r, m } = match;
  if (r.roles && !r.roles.includes(state.user.role)) {
    location.hash = defaultRoute();
    return;
  }
  const content = renderShell(t(r.titleKey), r.bare);
  // a view that finishes after the user already moved on is torn down right away
  views.finish(mine, await r.render(content, ...m.slice(1).map(Number)));
}

function showLogin(cancelable, prefill = {}) {
  app.replaceChildren();
  renderLogin(app, result => {
    addAccount(result);
    state.user = null;
    location.hash = result.role === 'OWNER' ? '#/admin' : '#/dashboard';
    route();
  }, cancelable && activeAccount() ? () => { state.user = null; route(); } : null, prefill);
}

/** The server cannot be reached: keep the session, offer a retry and keep trying every few seconds. */
function showConnectionProblem(message) {
  app.replaceChildren(
    el('div', { class: 'login-wrap' },
      el('div', { class: 'login-card' },
        brandMark('h1'),
        el('div', { class: 'notice', role: 'status' }, message),
        el('p', { class: 'muted' }, t('net.retryHint')),
        el('button', { class: 'btn full', type: 'button', onclick: () => route() }, t('common.retry')))));
  // not only on the browser's `online` event: that never fires when the network is up but the server is not
  retryTimer = setTimeout(route, CONNECTION_RETRY_MS);
}

window.addEventListener('hashchange', route);
window.addEventListener('tessera:relang', route);
initTheme();
initI18n();
route();

// installable app with an offline shell (needs HTTPS or localhost, like the camera)
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js').catch(() => {}); });
}
