// Chat configurador (Fase 2). Vive arriba de Configuración, encima de los bloques.
// Oculto si el negocio no tiene el flag. Usa /api/config-chat/* (lector de Fase 1).
(function () {
  'use strict';
  const sec = document.getElementById('config-chat');
  if (!sec) return;
  const msgs = document.getElementById('cfg-chat-msgs');
  const foot = document.getElementById('cfg-chat-foot');
  const titleEl = document.getElementById('cfg-chat-title');

  let state = null;     // { enabled, plan_allows_voice, configured, draft, summary, next_question }
  let stage = 'intro';  // intro | questions | summary | changes | done

  function el(tag, attrs, html) {
    const n = document.createElement(tag);
    if (attrs) for (const k in attrs) (k === 'style') ? (n.style.cssText = attrs[k]) : n.setAttribute(k, attrs[k]);
    if (html != null) n.innerHTML = html;
    return n;
  }
  function esc(t) { return String(t == null ? '' : t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]); }
  function bot(text) { msgs.appendChild(el('div', { class: 'cfg-bub cfg-bub--bot' }, esc(text).replace(/\n/g, '<br>'))); }
  function me(text) { msgs.appendChild(el('div', { class: 'cfg-bub cfg-bub--me' }, esc(text).replace(/\n/g, '<br>'))); }

  // Aviso corto debajo del chat: "Completé: Horarios, Precios, Reglas".
  const doneNote = el('div', { class: 'cfg-done-note', id: 'cfg-done-note', style: 'display:none' });
  sec.appendChild(doneNote);
  function showCompleted(blocks, saved) {
    if (!blocks || !blocks.length) { doneNote.style.display = 'none'; return; }
    doneNote.textContent = (saved ? 'Guardé: ' : 'Completé: ') + blocks.join(', ') +
      (saved ? '. Ya está en tu configuración (marcado en amarillo abajo).' : '. Lo ves marcado en amarillo abajo, sin guardar todavía.');
    doneNote.style.display = 'block';
  }
  // Lo que se llena en el panel al instante (dashboard.html escucha este evento).
  function emitFill(fill) {
    if (!fill) return;
    window.dispatchEvent(new CustomEvent('config-chat:fill', { detail: fill }));
    showCompleted(fill.blocks, false);
  }
  function scroll() { msgs.scrollTop = msgs.scrollHeight; }

  // Inside the partner embed there are no cookies — auth rides on X-Embed-Token.
  function embedHeaders(extra) {
    const h = { ...(extra || {}) };
    if (window.__EMBED_TOKEN__) h['X-Embed-Token'] = window.__EMBED_TOKEN__;
    return h;
  }

  async function getState() {
    const r = await fetch('/api/config-chat/state', { credentials: 'same-origin', headers: embedHeaders() });
    return r.ok ? r.json() : { enabled: false };
  }

  async function post(path, body, isForm) {
    const opts = { method: 'POST', credentials: 'same-origin' };
    if (isForm) { opts.body = body; opts.headers = embedHeaders(); }
    else { opts.headers = embedHeaders({ 'Content-Type': 'application/json' }); opts.body = JSON.stringify(body || {}); }
    const r = await fetch(path, opts);
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Error');
    return r.json();
  }

  function applyStateFromResponse(resp) {
    state.draft = resp.draft; state.summary = resp.summary; state.next_question = resp.next_question;
    stage = resp.next_question ? 'questions' : 'summary';
    emitFill(resp.fill);
    render();
  }

  // ── Inputs ──
  const MIC_SVG = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg>';
  const REC_MAX_MS = 3 * 60 * 1000; // 3 minutos

  // MediaRecorder state (sin dependencias nuevas; funciona en iPhone y Android).
  let mediaRecorder = null, recChunks = [], recStream = null, recTimerInt = null, recMaxTO = null;

  function pickAudioMime() {
    if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported) return '';
    // Android Chrome → webm/opus; iPhone Safari → mp4/aac.
    for (const c of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/aac', 'audio/ogg']) {
      if (MediaRecorder.isTypeSupported(c)) return c;
    }
    return '';
  }

  function stopTracks() {
    if (recStream) { recStream.getTracks().forEach((t) => t.stop()); recStream = null; }
    if (recTimerInt) { clearInterval(recTimerInt); recTimerInt = null; }
    if (recMaxTO) { clearTimeout(recMaxTO); recMaxTO = null; }
  }

  const MIC_DENIED = 'Activá el micrófono en tu navegador para grabar, o escribilo acá.';

  async function startRecording(taWrap, ta, row, mic) {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices ||
        !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
      bot(MIC_DENIED); scroll(); return;
    }
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch (e) { bot(MIC_DENIED); scroll(); return; }
    recStream = stream; recChunks = [];
    const mime = pickAudioMime();
    try { mediaRecorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream); }
    catch (e) {
      try { mediaRecorder = new MediaRecorder(stream); }
      catch (e2) { stopTracks(); bot(MIC_DENIED); scroll(); return; }
    }
    mediaRecorder.ondataavailable = (e) => { if (e.data && e.data.size) recChunks.push(e.data); };
    mediaRecorder.onstop = () => {
      const type = mediaRecorder.mimeType || mime || 'audio/webm';
      stopTracks();
      const blob = new Blob(recChunks, { type });
      recChunks = [];
      if (!blob.size) { bot('No se grabó audio. Probá de nuevo o escribilo acá.'); stage = 'intro'; ingestInput(); scroll(); return; }
      const ext = (type.includes('mp4') || type.includes('aac')) ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
      doIngest('', '', new File([blob], 'grabacion.' + ext, { type }), null, true);
    };
    try { mediaRecorder.start(); }
    catch (e) { stopTracks(); bot(MIC_DENIED); scroll(); return; }
    showRecordingBar(taWrap, ta, row, mic);
    recMaxTO = setTimeout(stopRecording, REC_MAX_MS); // tope 3 minutos
  }

  function stopRecording() {
    if (mediaRecorder && mediaRecorder.state !== 'inactive') {
      try { mediaRecorder.stop(); } catch (e) { stopTracks(); }
    }
  }

  function showRecordingBar(taWrap, ta, row, mic) {
    ta.style.display = 'none';
    mic.style.display = 'none';
    if (row) row.style.display = 'none';
    const bar = el('div', { class: 'cfg-rec' });
    const dot = el('span', { class: 'cfg-rec-dot', 'aria-hidden': 'true' });
    const time = el('span', { class: 'cfg-rec-time' }, '0:00');
    const label = el('span', { class: 'cfg-rec-label' }, 'Grabando…');
    const stop = el('button', { type: 'button', class: 'cfg-rec-stop', 'aria-label': 'Detener grabación' }, 'Detener');
    bar.append(dot, time, label, stop);
    taWrap.appendChild(bar);
    const t0 = Date.now();
    recTimerInt = setInterval(() => {
      const s = Math.floor((Date.now() - t0) / 1000);
      time.textContent = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
    }, 500);
    stop.onclick = stopRecording;
  }

  function ingestInput() {
    const wrap = el('div', { class: 'cfg-ingest' });
    const taWrap = el('div', { class: 'cfg-ta-wrap' });
    const ta = el('textarea', { class: 'cfg-ta cfg-ta--mic', rows: '2', placeholder: 'Escribí acá o tocá el micrófono para contármelo en un audio' });
    const mic = el('button', { type: 'button', class: 'cfg-mic', 'aria-label': 'Grabar audio' }, MIC_SVG);
    taWrap.append(ta, mic);
    const urlRow = el('div', { style: 'display:none;margin-top:8px;' });
    const urlInput = el('input', { class: 'cfg-input', type: 'url', placeholder: 'https://tunegocio.com' });
    urlRow.appendChild(urlInput);
    const imgInput = el('input', { type: 'file', accept: 'image/*', multiple: '', style: 'display:none' });
    const row = el('div', { class: 'cfg-btn-row' });
    const bWeb = el('button', { type: 'button', class: 'cfg-chip' }, 'Pegar mi web');
    bWeb.onclick = () => { urlRow.style.display = urlRow.style.display === 'none' ? 'block' : 'none'; };
    row.appendChild(bWeb);
    const bImg = el('button', { type: 'button', class: 'cfg-chip' }, 'Subir capturas');
    bImg.onclick = () => imgInput.click();
    row.appendChild(bImg);
    const send = el('button', { type: 'button', class: 'cfg-send' }, 'Enviar');
    send.onclick = () => doIngest(ta.value, urlInput.value, null, imgInput.files);
    imgInput.onchange = () => { if (imgInput.files.length) doIngest('', '', null, imgInput.files); };
    row.appendChild(send);
    mic.onclick = () => startRecording(taWrap, ta, row, mic);
    wrap.append(taWrap, urlRow, row, imgInput);
    foot.appendChild(wrap);
  }

  async function doIngest(text, url, audio, images, isAudio) {
    const fd = new FormData();
    if (text && text.trim()) { fd.append('text', text.trim()); me(text.trim()); }
    if (url && url.trim()) { fd.append('url', url.trim()); me(url.trim()); }
    if (audio) { fd.append('audio', audio); me('🎤 (audio)'); }
    if (images && images.length) { for (const f of images) fd.append('images', f); me(`🖼️ (${images.length} captura/s)`); }
    foot.innerHTML = ''; bot(isAudio ? 'Escuchando tu audio…' : 'Dame un segundo, estoy leyendo…'); scroll();
    try { applyStateFromResponse(await post('/api/config-chat/ingest', fd, true)); }
    catch (e) {
      bot(isAudio ? 'No pude escuchar el audio. Probá de nuevo o escribilo acá.' : 'No pude leer eso. Probá escribirlo.');
      stage = 'intro'; ingestInput(); scroll();
    }
  }

  // Horario con botones: días + desde/hasta (+ un segundo grupo de días). Nunca texto libre.
  const DAYS = [['1', 'Lun'], ['2', 'Mar'], ['3', 'Mié'], ['4', 'Jue'], ['5', 'Vie'], ['6', 'Sáb'], ['0', 'Dom']];
  function hoursGroup(defaultDays, from, to) {
    const g = el('div', { class: 'cfg-hours-group' });
    const days = el('div', { class: 'cfg-btn-row cfg-hours-days' });
    for (const [d, lbl] of DAYS) {
      const b = el('button', { type: 'button', class: 'cfg-chip cfg-day' + (defaultDays.includes(d) ? ' cfg-day--on' : ''), 'data-day': d, 'aria-pressed': defaultDays.includes(d) ? 'true' : 'false' }, lbl);
      b.onclick = () => { const on = !b.classList.contains('cfg-day--on'); b.classList.toggle('cfg-day--on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); };
      days.appendChild(b);
    }
    const times = el('div', { class: 'cfg-hours-times' });
    const f = el('input', { type: 'time', class: 'cfg-input cfg-time', 'aria-label': 'Desde', value: from, step: '900' });
    const t = el('input', { type: 'time', class: 'cfg-input cfg-time', 'aria-label': 'Hasta', value: to, step: '900' });
    times.append(el('span', {}, 'Desde'), f, el('span', {}, 'hasta'), t);
    g.append(days, times);
    return g;
  }
  function hoursInput(q, wrap) {
    const groups = el('div', { class: 'cfg-hours' });
    groups.appendChild(hoursGroup(['1', '2', '3', '4', '5'], '09:00', '18:00'));
    const add = el('button', { type: 'button', class: 'cfg-chip' }, '+ Otros días con otro horario');
    add.onclick = () => { groups.appendChild(hoursGroup([], '09:00', '13:00')); add.style.display = 'none'; };
    const err = el('div', { class: 'cfg-hours-err', style: 'display:none' });
    const ok = el('button', { type: 'button', class: 'cfg-send', style: 'margin-top:8px;' }, 'Listo');
    ok.onclick = () => {
      const out = {}; const parts = [];
      for (const g of groups.querySelectorAll('.cfg-hours-group')) {
        const ds = [...g.querySelectorAll('.cfg-day--on')].map((b) => b.dataset.day);
        const [f, t] = g.querySelectorAll('.cfg-time');
        if (!ds.length) continue;
        if (!f.value || !t.value || f.value >= t.value) { err.textContent = 'Revisá las horas: "desde" tiene que ser antes que "hasta".'; err.style.display = 'block'; return; }
        for (const d of ds) { out[d] = out[d] || []; out[d].push([f.value, t.value]); }
        parts.push(ds.map((d) => DAYS.find((x) => x[0] === d)[1]).join(' ') + ' ' + f.value + '–' + t.value);
      }
      if (!Object.keys(out).length) { err.textContent = 'Marcá al menos un día.'; err.style.display = 'block'; return; }
      me(parts.join(' · '));
      answer('business_hours', JSON.stringify(out));
    };
    const none = el('button', { type: 'button', class: 'cfg-chip cfg-chip--opt' }, 'No tengo horario fijo');
    none.onclick = () => { me('No tengo horario fijo'); answer('business_hours', 'sin_horario'); };
    const row = el('div', { class: 'cfg-btn-row', style: 'margin-top:8px;' }); row.append(add, none);
    wrap.append(groups, row, err, ok);
  }

  function questionInput(q) {
    const wrap = el('div', { class: 'cfg-qinput' });
    if (q.type === 'hours') { hoursInput(q, wrap); foot.appendChild(wrap); return; }
    if (q.type === 'buttons' && q.options) {
      const row = el('div', { class: 'cfg-btn-row' });
      for (const opt of q.options) {
        const b = el('button', { type: 'button', class: 'cfg-chip cfg-chip--opt' }, opt);
        b.onclick = () => {
          if (opt === 'Otro' || opt === 'Corregir' || opt === 'Completar') {
            ta.style.display = 'block'; send.style.display = '';
            if (opt !== 'Otro' && q.prefill && !ta.value) ta.value = q.prefill;
            ta.focus();
          } else { me(opt); answer(q.field, opt); }
        };
        row.appendChild(b);
      }
      wrap.appendChild(row);
    }
    const ta = el('textarea', { class: 'cfg-ta', rows: '2', placeholder: 'Escribí tu respuesta…', style: (q.type === 'buttons' && !q.freeText) ? 'display:none;margin-top:8px;' : 'margin-top:8px;' });
    const hiddenTa = q.type === 'buttons' && !q.freeText;
    const send = el('button', { type: 'button', class: 'cfg-send', style: 'margin-top:8px;' + (hiddenTa ? 'display:none;' : '') }, 'Enviar');
    send.onclick = () => { if (ta.value.trim()) { me(ta.value.trim()); answer(q.field, ta.value.trim()); } };
    wrap.append(ta, send);
    foot.appendChild(wrap);
  }

  async function answer(field, value) {
    foot.innerHTML = '';
    try { applyStateFromResponse(await post('/api/config-chat/answer', { field, value })); }
    catch (e) { render(); bot(e.message && e.message !== 'Error' ? e.message : 'Ups, no se guardó. Probá de nuevo.'); scroll(); }
  }

  // ── Resumen "Esto es lo que entendí" ──
  function renderSummary() {
    const box = el('div', { class: 'cfg-summary' });
    box.appendChild(el('div', { class: 'cfg-summary-title' }, 'Esto es lo que entendí'));
    for (const block of (state.summary || [])) {
      box.appendChild(el('div', { class: 'cfg-sum-block' }, block.title));
      for (const it of block.items) {
        const row = el('div', { class: 'cfg-sum-item' });
        row.appendChild(el('div', { class: 'cfg-sum-label' }, esc(it.label) + (it.needs_confirm ? ' <span class="cfg-sum-flag">a confirmar</span>' : '')));
        row.appendChild(el('div', { class: 'cfg-sum-val' }, esc(String(it.value || '').slice(0, 180))));
        row.appendChild(el('div', { class: 'cfg-sum-src' }, esc(it.source || '')));
        box.appendChild(row);
      }
    }
    foot.appendChild(box);
    const apply = el('button', { type: 'button', class: 'cfg-send cfg-apply' }, state.configured ? 'Aplicar cambios' : 'Aplicar y configurar');
    apply.onclick = onApply;
    foot.appendChild(apply);
  }

  // Aplicar: lo vacío se llena y los textos se suman solos. Solo si algo REEMPLAZARÍA un dato
  // que ya tenés, se pregunta cuál querés.
  async function onApply() {
    const r = await fetch('/api/config-chat/changes', { credentials: 'same-origin', headers: embedHeaders() });
    const data = r.ok ? await r.json() : { changes: [] };
    state.changes = data.changes || [];
    if (state.changes.length) { stage = 'changes'; render(); }
    else await doApply([]);
  }
  async function doApply(acceptedFields) {
    foot.innerHTML = '';
    try {
      const resp = await post('/api/config-chat/apply', { acceptedFields });
      window.dispatchEvent(new CustomEvent('config-chat:applied', { detail: resp }));
      state.applied = resp.applied || [];
      const blocks = [];
      const B = { name: 'Tu negocio', business_context: 'Tu negocio', website_url: 'Tu negocio', pricing_info: 'Precios', business_hours: 'Horarios', after_hours_instructions: 'Horarios', urgent_phone: 'Horarios', sales_examples: 'Cómo habla', 'style_profile.tono': 'Cómo habla', owner_rules: 'Reglas', 'survey_answers.objeciones_precio': 'Cómo actúa', booking_enabled: 'Cómo actúa', owner_phone: 'Cuándo avisarte' };
      for (const a of state.applied) { const b = B[a.field]; if (b && !blocks.includes(b)) blocks.push(b); }
      showCompleted(blocks, true);
      stage = 'done'; render();
    } catch (e) { bot('No se pudo aplicar. Probá de nuevo.'); render(); }
  }

  function renderChanges() {
    bot('Esto reemplazaría datos que ya tenés. Marcá los que querés cambiar (lo demás ya se suma solo):');
    const box = el('div', { class: 'cfg-summary' });
    const checks = [];
    if (!state.changes.length) box.appendChild(el('div', { class: 'cfg-sum-val' }, 'No hay cambios.'));
    for (const c of state.changes) {
      const row = el('label', { class: 'cfg-change' });
      const cb = el('input', { type: 'checkbox' }); cb.checked = true; cb.dataset.field = c.field;
      checks.push(cb);
      const txt = el('div', {}, `<b>${esc(c.label)}</b><div class="cfg-chg-from">antes: ${esc(c.from || '(vacío)')}</div><div class="cfg-chg-to">ahora: ${esc(c.to)}</div>`);
      row.append(cb, txt);
      box.appendChild(row);
    }
    foot.appendChild(box);
    const btn = el('button', { type: 'button', class: 'cfg-send cfg-apply' }, 'Confirmar cambios');
    btn.onclick = () => doApply(checks.filter((c) => c.checked).map((c) => c.dataset.field));
    foot.appendChild(btn);
  }

  // ── Render principal ──
  function render() {
    msgs.innerHTML = ''; foot.innerHTML = '';
    if (stage === 'intro') {
      ingestInput();
    } else if (stage === 'questions' && state.next_question) {
      bot(state.next_question.text);
      questionInput(state.next_question);
    } else if (stage === 'summary') {
      renderSummary();
    } else if (stage === 'changes') {
      renderChanges();
    } else if (stage === 'done') {
      bot('¡Listo! Lo guardé en tu configuración: lo ves abajo, marcado en amarillo. Podés seguir contándome cosas cuando quieras.');
      ingestInput();
    }
    scroll();
  }

  (async function init() {
    state = await getState();
    if (!state || !state.enabled) { sec.style.display = 'none'; return; }
    sec.style.display = 'block';
    // Si ya hay borrador en curso, retomar en preguntas o resumen.
    if (state.draft && state.draft.length) stage = state.next_question ? 'questions' : 'summary';
    else stage = 'intro';
    // Borrador sin aplicar de otra visita: se vuelve a mostrar en el panel (nada se pierde).
    if (state.draft && state.draft.length) emitFill(state.fill);
    render();
  })();
})();
