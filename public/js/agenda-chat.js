'use strict';
// Chat "Agendá escribiendo" de la Agenda.
// El servidor (/api/agenda/chat) lee lo que escribió el dueño y contesta. Si hay algo para
// guardar, manda una tarjeta; recién al tocar "Sí" se guarda, con las mismas rutas que el
// formulario (agregar, mover, cancelar, bloquear, horario de un día), y se refresca la agenda.
// Todo lo que se muestra va con textContent (nunca como HTML).
(function () {
  const STORE = 'daxos_agenda_chat_v1';      // conversación (se borra al cerrar la pestaña)
  const HIDDEN = 'daxos_agenda_chat_hidden';  // si el dueño lo ocultó
  // Tarjetas nuevas que esta versión de la página sabe guardar. Se le avisa al servidor para que
  // a una página vieja (abierta desde antes de una actualización) no le mande una que no entiende.
  const CAPS = ['hours'];
  const MAX_KEEP = 40;

  // "Sí" o "no" escritos con una tarjeta abierta: se resuelven acá, sin gastar una lectura.
  const YES = /^(s[ií]+|sip|dale|ok(ey)?|okay|listo|perfecto|de una|confirm(o|ar|ado|alo)|s[ií],? (dale|confirm\w*|agend\w*|mov\w*|cancel\w*|bloque\w*|cambi\w*|perfecto|esta bien|está bien))[\s!.]*$/i;
  const NO = /^(no+|nop|mejor no|nada|dej[aá]lo|dej[aá]|olvidalo|no,? gracias)[\s!.]*$/i;
  // "cancelá" con una tarjeta de agendar, mover o bloquear abierta = no guardar eso.
  const NO_UNLESS_CANCEL = /^(cancel[aá](lo)?|cancel[aá] eso|borr[aá](lo)?)[\s!.]*$/i;

  const DONE = {
    create: { state: 'Agendado ✓', text: 'Listo, quedó agendado.' },
    move: { state: 'Movido ✓', text: 'Listo, turno movido.' },
    cancel: { state: 'Cancelado ✓', text: 'Listo, turno cancelado.' },
    block: { state: 'Bloqueado ✓', text: 'Listo, horario bloqueado.' },
    hours: { state: 'Horario cambiado ✓', text: 'Listo, cambié el horario de ese día.' },
  };

  let hooks = {};
  let log = [];       // { role: 'owner' | 'bot', text, options?, card?, cardState?, showDate?, wait? }
  let boundary = 0;   // lo anterior a esto ya no se manda como contexto (pedido terminado)
  let busy = false;

  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

  function save() {
    try {
      const cut = Math.max(0, log.length - MAX_KEEP);
      sessionStorage.setItem(STORE, JSON.stringify({ log: log.slice(cut).filter((m) => !m.wait), boundary: Math.max(0, boundary - cut) }));
    } catch (_) {}
  }
  function restore() {
    try {
      const d = JSON.parse(sessionStorage.getItem(STORE) || 'null');
      if (!d || !Array.isArray(d.log)) return;
      log = d.log;
      boundary = Math.min(Number(d.boundary) || 0, log.length);
      // Una tarjeta de antes de recargar ya no se puede confirmar: los datos pueden haber cambiado.
      log.forEach((m) => { if (m.card && (m.cardState === 'open' || m.cardState === 'saving')) m.cardState = 'stale'; });
    } catch (_) { log = []; boundary = 0; }
  }

  function openCard() {
    for (let i = log.length - 1; i >= 0; i--) {
      if (log[i].card) return log[i].cardState === 'open' ? log[i] : null;
    }
    return null;
  }

  // Contexto para leer el pedido en curso: lo que se habló desde el último pedido terminado.
  function historyForServer() {
    return log.slice(boundary).filter((m) => !m.wait && m.text).map((m) => {
      let text = m.text;
      if (m.card) text += ` [${m.card.title} ${m.card.lines.join(' · ')}]`;
      return { role: m.role, text: text.slice(0, 600) };
    }).slice(-8);
  }

  // ── Pintar ────────────────────────────────────────────────────────────────
  function render() {
    const box = $('achat-log');
    if (!box) return;
    box.replaceChildren();
    log.forEach((m, i) => {
      box.appendChild(el('div', `achat-msg ${m.role}${m.wait ? ' wait' : ''}`, m.text));
      const last = i === log.length - 1;
      if (m.options && m.options.length) {
        const wrap = el('div', 'achat-opts');
        m.options.forEach((o) => {
          const b = el('button', 'achat-opt', o.label);
          b.type = 'button';
          b.disabled = !last || busy;
          b.addEventListener('click', () => send(o.send));
          wrap.appendChild(b);
        });
        box.appendChild(wrap);
      }
      if (m.showDate && hooks.navigateTo) {
        const wrap = el('div', 'achat-opts');
        const b = el('button', 'achat-opt', 'Ver ese día en la agenda');
        b.type = 'button';
        b.addEventListener('click', () => goTo(m.showDate));
        wrap.appendChild(b);
        box.appendChild(wrap);
      }
      if (m.card) box.appendChild(cardEl(m));
    });
    box.scrollTop = box.scrollHeight;
    const lastBot = [...log].reverse().find((m) => m.role === 'bot' && !m.wait);
    const status = $('achat-status');
    if (status && lastBot && status.textContent !== lastBot.text) status.textContent = lastBot.text;
    const empty = log.length === 0;
    $('achat-examples').hidden = !empty;
    $('achat-clear').hidden = empty;
    $('achat-send').disabled = busy;
    $('achat-input').disabled = busy;
  }

  function cardEl(m) {
    const c = m.card;
    const st = m.cardState || 'open';
    const wrap = el('div', `achat-card${st === 'open' || st === 'saving' ? '' : ' closed'}`);
    wrap.appendChild(el('h4', null, c.title));
    const ul = el('ul');
    c.lines.forEach((l) => ul.appendChild(el('li', null, l)));
    wrap.appendChild(ul);
    if (st === 'open' || st === 'saving') {
      if (c.note) wrap.appendChild(el('p', 'achat-note', c.note));
      const actions = el('div', 'achat-card-actions');
      const yes = el('button', `btn-detail ${c.kind === 'cancel' ? 'btn-detail-danger' : 'achat-yes'}`, st === 'saving' ? 'Guardando…' : c.confirm);
      yes.type = 'button';
      yes.disabled = st === 'saving';
      yes.addEventListener('click', () => confirmCard(m));
      const no = el('button', 'btn-detail btn-detail-outline', 'No');
      no.type = 'button';
      no.disabled = st === 'saving';
      no.addEventListener('click', () => dismissCard(m, true));
      actions.append(yes, no);
      wrap.appendChild(actions);
    } else {
      const label = st === 'done' ? DONE[c.kind].state
        : st === 'dismissed' ? 'No se guardó'
          : st === 'failed' ? 'No se pudo guardar'
            : 'Sin confirmar';
      wrap.appendChild(el('p', 'achat-state', label));
    }
    return wrap;
  }

  function push(m) { log.push(m); save(); render(); }

  async function goTo(date) {
    try { await hooks.navigateTo(date); } catch (_) {}
    const cal = document.querySelector('.agenda-body');
    if (cal && cal.scrollIntoView) cal.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // ── Mandar un mensaje ─────────────────────────────────────────────────────
  async function send(raw) {
    const text = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 400);
    if (!text || busy) return;
    const input = $('achat-input');
    if (input) input.value = '';

    const pending = openCard();
    if (pending && YES.test(text)) { push({ role: 'owner', text }); return confirmCard(pending); }
    if (pending && (NO.test(text) || (pending.card.kind !== 'cancel' && NO_UNLESS_CANCEL.test(text)))) {
      push({ role: 'owner', text });
      return dismissCard(pending, false);
    }

    const history = historyForServer();
    if (pending) pending.cardState = 'stale'; // escribió otra cosa: esa tarjeta queda sin confirmar
    push({ role: 'owner', text });
    const wait = { role: 'bot', text: 'Leyendo…', wait: true };
    busy = true;
    push(wait);
    let reply = null;
    try {
      const r = await fetch('/api/agenda/chat', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: text, history, caps: CAPS }),
      });
      const d = await r.json().catch(() => ({}));
      reply = r.ok && d.reply && d.reply.text
        ? d.reply
        : { text: d.error || 'No pude contestarte ahora. Probá de nuevo en un ratito.' };
    } catch (_) {
      reply = { text: 'No hay conexión. Revisá tu internet y probá de nuevo.' };
    }
    busy = false;
    log = log.filter((m) => m !== wait);
    const m = { role: 'bot', text: String(reply.text) };
    if (Array.isArray(reply.options) && reply.options.length) m.options = reply.options.map((o) => ({ label: String(o.label), send: String(o.send) }));
    if (reply.card && Array.isArray(reply.card.lines)) { m.card = reply.card; m.cardState = 'open'; }
    if (reply.showDate) m.showDate = String(reply.showDate);
    push(m);
    if (input && !m.card) input.focus({ preventScroll: true });
  }

  function dismissCard(m, byButton) {
    m.cardState = 'dismissed';
    boundary = log.length;
    push({ role: 'bot', text: byButton ? 'Listo, no guardé nada. Si querés cambiar algo, escribimelo.' : 'Listo, no guardé nada.' });
    boundary = log.length;
    save();
  }

  // ── Confirmar: se guarda por las rutas de siempre ─────────────────────────
  async function confirmCard(m) {
    if (m.cardState !== 'open' || busy) return;
    const c = m.card, p = c.payload || {};
    m.cardState = 'saving';
    busy = true;
    render();
    const json = (method, url, body) => fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    let res = null, d = {}, unknown = false;
    try {
      if (c.kind === 'create') res = await json('POST', '/api/agenda/appointments', p);
      else if (c.kind === 'move') res = await json('PATCH', `/api/agenda/appointments/${Number(p.aptId)}/reschedule`, { date: p.date, time: p.time });
      else if (c.kind === 'cancel') res = await json('PATCH', `/api/agenda/appointments/${Number(p.aptId)}/cancel`, {});
      else if (c.kind === 'block') res = await json('POST', '/api/agenda/blocks', { date: p.date, from: p.from, to: p.to, reason: p.reason });
      else if (c.kind === 'hours') res = await json('POST', '/api/agenda/day-hours', p.reset ? { date: p.date, reset: true } : { date: p.date, intervals: p.intervals });
      else unknown = true;   // una tarjeta que esta versión de la página no conoce
      d = res ? await res.json().catch(() => ({})) : {};
    } catch (_) { res = null; }
    busy = false;

    if (!res || !res.ok) {
      m.cardState = 'failed';
      boundary = log.length;
      push({ role: 'bot', text: unknown ? 'No se pudo guardar: esta página quedó vieja. Recargala (tecla F5) y escribilo de nuevo.'
        : res ? `No se pudo guardar: ${d.error || 'probá de nuevo.'}` : 'No se pudo guardar: no hay conexión. Probá de nuevo.' });
      boundary = log.length;
      save();
      return;
    }

    m.cardState = 'done';
    let text = DONE[c.kind].text;
    const notice = d.client_notice;
    if (notice && notice.sent) text += ' Le mandé el aviso.';
    else if (notice && notice.sent === false) text += ' El aviso no le llegó: te muestro el mensaje para que se lo mandes vos.';
    push({ role: 'bot', text });
    boundary = log.length;
    save();
    try { if (hooks.navigateTo && c.date) await hooks.navigateTo(c.date); } catch (_) {}
    try { if (hooks.updateSubtitle) await hooks.updateSubtitle(); } catch (_) {}
    if (notice && notice.sent === false && hooks.showClientNoticeFailed) {
      hooks.showClientNoticeFailed(c.kind === 'cancel' ? Number(p.aptId) : d.id, notice);
    }
  }

  // ── Arranque ──────────────────────────────────────────────────────────────
  function setHidden(hidden) {
    const sec = $('achat');
    sec.classList.toggle('collapsed', hidden);
    const t = $('achat-toggle');
    t.textContent = hidden ? 'Mostrar' : 'Ocultar';
    t.setAttribute('aria-expanded', String(!hidden));
    try { localStorage.setItem(HIDDEN, hidden ? '1' : '0'); } catch (_) {}
  }

  function init(h) {
    const sec = $('achat');
    if (!sec || sec.dataset.ready) return;
    sec.dataset.ready = '1';
    hooks = h || {};
    restore();
    sec.hidden = false;
    let hidden = false;
    try { hidden = localStorage.getItem(HIDDEN) === '1'; } catch (_) {}
    setHidden(hidden);

    $('achat-form').addEventListener('submit', (e) => { e.preventDefault(); send($('achat-input').value); });
    $('achat-toggle').addEventListener('click', () => setHidden(!sec.classList.contains('collapsed')));
    $('achat-clear').addEventListener('click', () => { log = []; boundary = 0; save(); render(); $('achat-input').focus(); });
    $('achat-examples').addEventListener('click', (e) => {
      const b = e.target.closest('.achat-chip');
      if (!b) return;
      if (b.dataset.send) send(b.dataset.send);
      else if (b.dataset.fill) { const i = $('achat-input'); i.value = b.dataset.fill; i.focus(); }
    });
    render();
  }

  window.AgendaChat = { init };
})();
