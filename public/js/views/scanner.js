import { api, serverClockOffset } from '../api.js';
import { el, currentEvent, state } from '../app.js';
import { t, dateLocale, hasKey } from '../i18n.js';
import { icon } from '../icons.js';
import { describeResult, undoActive, UNDO_WINDOW_MS } from '../scan-result.js';
import { torchSupported, setTorch, createWakeLock, watchCamera } from '../camera.js';
import { loadVendor } from '../vendor.js';
import { readStation, rememberedStation, rememberStation } from '../stations.js';
import { queueAvailable, addEntry, listFor, removeEntries, countFor } from '../offline-queue.js';
import { entriesFor, chunk, correctedNow, summarize, removable } from '../queue-logic.js';
import { formatInZone } from '../time-format.js';
import { notify } from '../ui.js';

const RESULT_SHOW_MS = 2200;   // how long a result overlay stays before rescanning
const SAME_CODE_COOLDOWN_MS = 6000; // ignore re-reads of the same code in this window

/** Mobile scanning view: camera + jsQR + post-scan feedback states. */
export async function renderScanner(content) {
  const video = el('video', { playsinline: '', autoplay: '' });
  video.muted = true; // the property, not the attribute: only a muted video may start without a tap (page reload, app launch)
  const overlay = el('div', {});
  const torchButton = el('button', {
    type: 'button', class: 'torch-btn', 'aria-label': t('scan.torch'), 'aria-pressed': 'false', hidden: '',
  }, icon('torch'));
  const manualButton = el('button', { type: 'button', class: 'manual-btn', 'aria-label': t('scan.manual') }, icon('keyboard'));
  const manualInput = el('input', {
    type: 'text', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false',
    maxlength: '40', placeholder: '550E-8400-E29B',
  });
  const manualPanel = el('form', { class: 'manual-panel', hidden: '' },
    el('label', { class: 'field' }, el('span', {}, t('scan.manualLabel')), manualInput),
    el('p', { class: 'muted manual-hint' }, t('scan.manualHint')),
    el('div', { class: 'manual-actions' },
      el('button', { type: 'button', class: 'btn secondary', onclick: () => closeManual() }, t('common.cancel')),
      el('button', { type: 'submit', class: 'btn' }, t('scan.manualSubmit'))));
  const undoText = el('span', { class: 'undo-text' });
  const undoButton = el('button', { type: 'button', class: 'btn sm', onclick: () => undoLast() }, t('scan.undo'));
  const undoBar = el('div', { class: 'undo-bar', role: 'status', hidden: '' }, undoText, undoButton);
  const cameraErrorTitle = el('p', {}, t('scan.noCamera'));
  const cameraErrorHelp = el('p', { class: 'muted' }, t('scan.cameraHelp'));
  const cameraError = el('div', { class: 'camera-error', hidden: '' },
    el('div', {},
      cameraErrorTitle,
      cameraErrorHelp,
      el('button', { type: 'button', class: 'btn', onclick: () => startCamera() }, t('scan.retry'))));
  const stationSelect = el('select', { 'aria-label': t('scan.station') });
  const stationPicker = el('div', { class: 'station-picker', hidden: '' }, stationSelect);
  const pendingText = el('span', { class: 'queue-text' });
  const syncButton = el('button', { type: 'button', class: 'btn sm', onclick: () => syncQueue() }, t('queue.syncNow'));
  const queueBar = el('div', { class: 'queue-bar', role: 'status', hidden: '' }, icon('queued'), pendingText, syncButton);
  const reportPanel = el('section', { class: 'sync-report', 'aria-label': t('queue.reportTitle'), hidden: '' });
  const view = el('div', { class: 'scanner-view' },
    video,
    el('div', { class: 'scan-frame' }, el('div', { class: 'reticle' })),
    el('div', { class: 'scan-hint' }, t('scan.hint')),
    torchButton,
    manualButton,
    stationPicker,
    manualPanel,
    reportPanel,
    queueBar,
    undoBar,
    overlay,
    cameraError);
  content.replaceChildren(view);

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  let stream = null;
  let stopWatching = () => {};
  let starting = null;             // a camera start in progress (retries and lost-camera events must not stack)
  let torchOn = false;
  const wakeLock = createWakeLock(navigator, document);
  let running = true;
  let paused = false;              // true while a result overlay is visible
  let manualOpen = false;          // the camera does not read codes while somebody types one
  let lastSeen = new Map();        // code -> timestamp, client-side debounce
  let rafId = 0;
  let lastDecode = 0;
  let stationId = null;            // sent with every scan; null means no station

  /** Offers the event's stations, preselecting the one remembered on this device; hidden when there are none. */
  async function loadStations() {
    const event = currentEvent();
    if (!event) return;
    let stations;
    try {
      stations = await api.get(`/api/events/${event.id}/stations`);
    } catch {
      // unchecked until the list loads; the server refuses it with STATION_INVALID if it is gone
      stationId = rememberedStation(localStorage, event.id);
      return;
    }
    if (!running) return;
    stationId = readStation(localStorage, event.id, stations);
    stationSelect.replaceChildren(
      el('option', { value: '' }, t('stations.noStation')),
      ...stations.map(station => el('option', { value: station.id }, station.name)));
    stationSelect.value = stationId == null ? '' : String(stationId);
    stationPicker.hidden = stations.length === 0;
  }

  stationSelect.addEventListener('change', () => {
    stationId = stationSelect.value ? Number(stationSelect.value) : null;
    const event = currentEvent();
    if (event) rememberStation(localStorage, event.id, stationId);
  });

  function releaseCamera() {
    stopWatching();
    stopWatching = () => {};
    stream?.getTracks().forEach(track => track.stop());
    stream = null;
  }

  function syncTorch() {
    torchButton.hidden = !torchSupported(stream?.getVideoTracks()[0]);
    torchButton.classList.toggle('on', torchOn);
    torchButton.setAttribute('aria-pressed', String(torchOn));
  }

  torchButton.addEventListener('click', async () => {
    const track = stream?.getVideoTracks()[0];
    if (track && await setTorch(track, !torchOn)) {
      torchOn = !torchOn;
      syncTorch();
    }
  });

  /**
   * (Re)starts the camera. A failure shows the error panel with a retry button; a camera that is lost
   * later (another app took it, the page was in the background) restarts through here as well.
   */
  function startCamera() {
    starting ??= (async () => {
      releaseCamera();
      cameraError.hidden = true;
      let decoderMissing = false;
      try {
        try {
          await loadVendor('jsqr');
        } catch (err) {
          decoderMissing = true;
          throw err;
        }
        const next = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } },
          audio: false,
        });
        if (!running) { next.getTracks().forEach(track => track.stop()); return; }
        stream = next;
        video.srcObject = stream;
        await video.play();
        torchOn = false; // a new stream starts with the torch off
        syncTorch();
        stopWatching = watchCamera(stream, document, startCamera);
        wakeLock.acquire();
      } catch {
        releaseCamera();
        syncTorch();
        // a script that could not be fetched is a connection problem, not a camera problem
        cameraErrorTitle.textContent = decoderMissing ? t('err.NETWORK') : t('scan.noCamera');
        cameraErrorHelp.hidden = decoderMissing;
        cameraError.hidden = false;
      } finally {
        starting = null;
      }
    })();
    return starting;
  }

  function openManual() {
    manualOpen = true;
    manualPanel.hidden = false;
    manualInput.value = '';
    manualInput.focus();
  }

  function closeManual() {
    manualOpen = false;
    manualPanel.hidden = true;
    manualInput.blur();
  }

  manualButton.addEventListener('click', () => (manualOpen ? closeManual() : openManual()));
  manualPanel.addEventListener('submit', event => {
    event.preventDefault();
    const code = manualInput.value.trim();
    if (!code) return;
    closeManual();
    submitCode(code);
  });

  let lastScan = null;   // { scanId, key, at, summary } of the latest recorded scan, which the undo bar can take back
  let undoTimer = 0;
  let undoBusy = false;

  /** Shows the offer to undo the last scan while it is open, hides the bar when it closes. */
  function renderUndoBar() {
    clearTimeout(undoTimer);
    if (!undoActive(lastScan, Date.now())) {
      lastScan = null;
      undoBar.hidden = true;
      return;
    }
    undoText.textContent = t('scan.lastScan', { what: lastScan.summary });
    undoButton.hidden = false;
    undoButton.disabled = false;
    undoBar.classList.remove('note');
    undoBar.hidden = false;
    undoTimer = setTimeout(renderUndoBar, UNDO_WINDOW_MS - (Date.now() - lastScan.at));
  }

  /** A short message in place of the offer; afterwards the offer returns if it is still open. */
  function noteInUndoBar(text) {
    clearTimeout(undoTimer);
    undoText.textContent = text;
    undoButton.hidden = true;
    undoBar.classList.add('note');
    undoBar.hidden = false;
    undoTimer = setTimeout(renderUndoBar, 3000);
  }

  async function undoLast() {
    const last = lastScan;
    if (!last || undoBusy) return;
    if (!undoActive(last, Date.now())) return renderUndoBar();
    undoBusy = true;
    undoButton.disabled = true;
    try {
      await api.post(`/api/scans/${last.scanId}/void`);
      lastSeen.delete(last.key); // the same code may be scanned again right away
      lastScan = null;
      noteInUndoBar(t('scan.undone'));
    } catch (err) {
      if (err.code !== 'NETWORK') lastScan = null; // refused for good: the offer ends with the message
      noteInUndoBar(err.message);
    } finally {
      undoBusy = false;
    }
  }

  /** Only a recorded scan can be taken back; any other result (or a new scan) ends the previous offer. */
  function rememberScan(described, key, sentAt) {
    lastScan = described.scanId
      ? { scanId: described.scanId, key, summary: described.summary, at: lastScan?.scanId === described.scanId ? lastScan.at : sentAt }
      : null;
    renderUndoBar();
  }

  function loop(ts) {
    if (!running) return;
    rafId = requestAnimationFrame(loop);
    if (paused || manualOpen || video.readyState < 2) return;
    if (ts - lastDecode < 120) return; // decode ~8×/s, keeps CPU sane
    lastDecode = ts;

    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    ctx.drawImage(video, 0, 0);
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const qr = window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
    if (qr && qr.data) handleCode(qr.data.trim());
  }

  function handleCode(code) {
    const now = Date.now();
    // debounce: same physical code kept in front of the camera
    if (now - (lastSeen.get(code) || 0) < SAME_CODE_COOLDOWN_MS) return;
    lastSeen.set(code, now);
    return submitCode(code);
  }

  /** Sends a scanned or typed code (a whole uuid or the short code of a card) and shows the result. */
  async function submitCode(code) {
    paused = true;
    const sentAt = Date.now(); // the undo window counts from here, never later than the server's
    // the same id goes into the queue, so a request whose response was lost is not counted twice
    const clientId = globalThis.crypto?.randomUUID?.() ?? null;
    const scannedAt = correctedNow(serverClockOffset(), sentAt);

    let result;
    try {
      result = await api.post('/api/scan', { code, client_id: clientId, station_id: stationId });
    } catch (err) {
      if (err.code === 'NETWORK') {
        result = await queueScan(code, clientId, scannedAt);
        if (!result) {
          // not queued and maybe not recorded: the same code must be scannable again at once
          lastSeen.delete(code);
          result = { status: 'OFFLINE' };
        }
      } else {
        result = { status: 'ERROR', code: err.code, message: err.message };
      }
    }
    if (!running) return;
    if (result.code === 'STATION_INVALID') loadStations();
    if (!['QUEUED', 'OFFLINE'].includes(result.status) && pending > 0) syncQueue(); // the server is reachable again
    rememberScan(showResult(result), code, sentAt);
    if (navigator.vibrate) {
      navigator.vibrate(result.status === 'OK' ? 80 : [80, 60, 80]);
    }
  }

  let resultTimer = 0;
  function showResult(r) {
    clearTimeout(resultTimer);
    const d = describeResult(r, { t, hasKey, locale: dateLocale(), timeZone: currentEvent()?.timezone || undefined });
    const box = el('div', { class: `scan-result ${d.kind}`, role: 'alert' },
      ...(d.icon ? [icon(d.icon, 'icon result-icon')] : []),
      ...d.parts.map(p => el('div', { class: p.cls }, p.text)),
      el('div', { class: 'tap' }, t('scan.tap')));
    box.addEventListener('click', dismiss);
    overlay.replaceChildren(box);
    resultTimer = setTimeout(dismiss, RESULT_SHOW_MS);
    return d;
  }

  function dismiss() {
    clearTimeout(resultTimer);
    overlay.replaceChildren();
    paused = false;
  }

  let queueOk = false;  // false where IndexedDB is unavailable (private mode): scans then stay OFFLINE as before
  let pending = 0;       // this user's queued scans for this event
  let syncing = false;

  function renderQueueBar() {
    queueBar.hidden = pending === 0 && !syncing;
    pendingText.textContent = syncing ? t('queue.syncing') : t('scan.queuedPending', { pending });
    syncButton.disabled = syncing;
  }

  async function refreshPending() {
    const user = state.user;
    const event = currentEvent();
    let n = 0;
    if (queueOk && user && event) {
      try { n = await countFor(user.id, event.id); } catch { /* shown as empty; the entries stay stored */ }
    }
    if (!running) return;
    pending = n;
    renderQueueBar();
  }

  /** Stores a scan that did not reach the server; resolves the QUEUED result, or null when it could not be stored. */
  async function queueScan(code, clientId, scannedAt) {
    const user = state.user;
    const event = currentEvent();
    if (!queueOk || !clientId || !user || !event) return null;
    try {
      await addEntry({
        client_id: clientId, user_id: user.id, event_id: event.id, code, scanned_at: scannedAt, station_id: stationId,
      });
    } catch {
      return null;
    }
    await refreshPending();
    return { status: 'QUEUED', scanned_code: code, scanned_at: scannedAt, pending };
  }

  /**
   * Sends this user's queued scans for this event in captured order. An entry leaves the queue once the
   * server answered it with anything but INTERNAL; a chunk whose request failed stays for the next try.
   */
  async function syncQueue() {
    const user = state.user;
    const event = currentEvent();
    if (syncing || !queueOk || !user || !event) return;
    syncing = true;
    renderQueueBar();
    const results = [];
    const sent = new Map();
    let failed = false;
    try {
      const entries = entriesFor(await listFor(user.id, event.id), user.id, event.id);
      for (const part of chunk(entries)) {
        let res;
        try {
          res = await api.post('/api/scan/batch', {
            scans: part.map(e => ({
              code: e.code, scanned_at: e.scanned_at, client_id: e.client_id,
              ...(e.station_id == null ? {} : { station_id: e.station_id }),
            })),
          });
        } catch {
          failed = true;
          break;
        }
        const ids = new Set(part.map(e => e.client_id));
        const answered = res.results.filter(r => ids.has(r.client_id));
        // an INTERNAL answer was rolled back, not recorded: it stays queued and is retried next sync
        await removeEntries(removable(part, answered));
        for (const e of part) sent.set(e.client_id, e);
        results.push(...answered);
        if (!running) break;
      }
    } catch {
      failed = true; // IndexedDB refused; whatever was not removed is sent again next time, and replayed by client_id
    } finally {
      syncing = false;
    }
    if (!running) return;
    await refreshPending();
    if (results.length) showReport(results, sent);
    if (failed) notify(t('queue.syncFailed'));
  }

  function showReport(results, sent) {
    const { counts, problems } = summarize(results);
    const locale = dateLocale();
    const timeZone = currentEvent()?.timezone || undefined;
    const clock = ms => formatInZone(ms, { hour: '2-digit', minute: '2-digit', second: '2-digit' }, timeZone, locale);
    const label = status => (hasKey(`queue.count.${status}`) ? t(`queue.count.${status}`) : status);

    const problemItem = r => {
      const d = describeResult(r, { t, hasKey, locale, timeZone });
      const entry = sent.get(r.client_id);
      return el('li', { class: 'sync-problem' },
        el('div', { class: 'sync-problem-head' }, d.icon ? icon(d.icon) : null, el('strong', {}, d.parts[0]?.text)),
        entry ? el('div', {}, t('queue.capturedAt', { time: clock(entry.scanned_at) })) : null,
        ...d.parts.slice(1).map(p => el('div', { class: p.cls === 'uuid' ? 'mono' : 'muted' }, p.text)),
        !r.uuid && entry ? el('div', { class: 'mono' }, entry.code) : null,
        r.status === 'FULL' ? el('div', { class: 'sync-note' }, t('queue.fullNote')) : null);
    };

    reportPanel.replaceChildren(
      el('h2', { class: 'title-sm' }, t('queue.reportTitle')),
      el('ul', { class: 'sync-counts' },
        ...Object.entries(counts).map(([status, n]) => el('li', {}, el('span', {}, label(status)), el('strong', {}, String(n))))),
      ...(problems.length
        ? [el('details', { class: 'sync-problems' },
          el('summary', {}, t('queue.problems', { n: problems.length })),
          el('ul', {}, ...problems.map(problemItem)))]
        : []),
      el('div', { class: 'manual-actions' },
        el('button', { type: 'button', class: 'btn', onclick: () => { reportPanel.hidden = true; } }, t('common.close'))));
    reportPanel.hidden = false;
  }

  // the browser knows when the device has no network at all: say so before a scan fails
  const banner = el('div', { class: 'offline-banner', role: 'status' }, t('scan.offlineBanner'));
  const syncBanner = () => { banner.hidden = navigator.onLine !== false; };
  syncBanner();
  view.append(banner);
  const onOnline = () => {
    syncBanner();
    loadStations();
    syncQueue();
  };
  window.addEventListener('online', onOnline);
  window.addEventListener('offline', syncBanner);

  rafId = requestAnimationFrame(loop);
  loadStations();
  queueAvailable().then(async ok => {
    if (!running) return;
    queueOk = ok;
    if (!ok) banner.textContent = t('scan.offlineBannerNoQueue');
    await refreshPending();
    if (pending > 0 && navigator.onLine !== false) syncQueue();
  });
  await startCamera();

  return () => {
    running = false;
    cancelAnimationFrame(rafId);
    clearTimeout(resultTimer);
    clearTimeout(undoTimer);
    window.removeEventListener('online', onOnline);
    window.removeEventListener('offline', syncBanner);
    releaseCamera();
    wakeLock.release();
  };
}
