'use strict';
// Base de clientes de la Agenda: lista por celular (hay nombres repetidos), con buscador, y los
// turnos de cada uno. Solo lectura. Todo lo que se muestra va con textContent.
(function () {
  const TZ = 'America/Montevideo';
  let hooks = {};
  let clients = [];

  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

  function showPhone(p) {
    const d = String(p || '').replace(/\D/g, '');
    if (/^598\d{8}$/.test(d)) { const l = '0' + d.slice(3); return `${l.slice(0, 3)} ${l.slice(3, 6)} ${l.slice(6)}`; }
    return /^\d+$/.test(String(p)) ? String(p) : 'Instagram';
  }
  function when(iso) {
    const d = new Date(iso);
    const day = new Intl.DateTimeFormat('es-UY', { timeZone: TZ, weekday: 'short', day: '2-digit', month: '2-digit', year: '2-digit' }).format(d);
    const time = new Intl.DateTimeFormat('es-UY', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
    return `${day} ${time}`;
  }
  const dateOf = (iso) => new Intl.DateTimeFormat('sv-SE', { timeZone: TZ }).format(new Date(iso));

  function open() {
    $('clients-backdrop').classList.add('open');
    $('clients-modal').classList.add('open');
    $('clients-search').value = '';
    load();
  }
  function close() {
    $('clients-backdrop').classList.remove('open');
    $('clients-modal').classList.remove('open');
  }

  async function load() {
    const list = $('clients-list');
    list.replaceChildren(el('p', 'clients-empty', 'Cargando…'));
    try {
      const r = await fetch('/api/agenda/clients');
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || '');
      clients = d.clients || [];
      renderList();
    } catch (e) {
      list.replaceChildren(el('p', 'clients-empty', e.message || 'No se pudo cargar la lista. Probá de nuevo.'));
    }
  }

  function renderList() {
    $('clients-search-wrap').hidden = false;
    $('clients-title').textContent = `Clientes (${clients.length})`;
    $('clients-sub').hidden = false;
    const q = norm($('clients-search').value).trim();
    const qDigits = q.replace(/\D/g, '');
    const shown = !q ? clients : clients.filter((c) => norm(c.names || c.name).includes(q) || (qDigits.length >= 3 && String(c.phone).includes(qDigits.replace(/^0/, ''))));
    const list = $('clients-list');
    list.replaceChildren();
    if (!clients.length) { list.appendChild(el('p', 'clients-empty', 'Todavía no hay clientes. Aparecen solos cuando alguien tiene un turno.')); return; }
    if (!shown.length) { list.appendChild(el('p', 'clients-empty', 'No encontré a nadie con ese nombre o celular.')); return; }
    shown.slice(0, 400).forEach((c) => {
      const b = el('button', 'clients-row');
      b.type = 'button';
      b.appendChild(el('b', null, c.name || 'Sin nombre'));
      const bits = [showPhone(c.phone), c.next_at ? `Próximo turno: ${when(c.next_at)}` : c.last_at ? `Último turno: ${when(c.last_at)}` : 'Sin turnos vigentes'];
      b.appendChild(el('span', null, bits.join(' · ')));
      b.addEventListener('click', () => openClient(c));
      list.appendChild(b);
    });
    if (shown.length > 400) list.appendChild(el('p', 'clients-empty', `Hay ${shown.length - 400} más. Buscá por nombre o celular.`));
  }

  async function openClient(c) {
    $('clients-search-wrap').hidden = true;
    $('clients-sub').hidden = true;
    $('clients-title').textContent = c.name || 'Cliente';
    const list = $('clients-list');
    list.replaceChildren();
    const back = el('button', 'clients-back', '← Volver a la lista');
    back.type = 'button';
    back.addEventListener('click', renderList);
    list.appendChild(back);
    const names = String(c.names || '').split(' | ').filter(Boolean);
    list.appendChild(el('div', 'clients-apt', `Celular: ${showPhone(c.phone)}`));
    // Agendarle un turno sin volver a escribir el nombre ni el celular.
    if (hooks.newTurno && /^\d{7,15}$/.test(String(c.phone || ''))) {
      const add = el('button', 'clients-new-turno', '+ Agendarle un turno');
      add.type = 'button';
      add.addEventListener('click', () => { close(); hooks.newTurno({ name: c.name || '', phone: String(c.phone) }); });
      list.appendChild(add);
    }
    if (names.length > 1) list.appendChild(el('div', 'clients-apt', `Nombres usados con este celular: ${names.join(', ')}`));
    const wait = el('p', 'clients-empty', 'Cargando turnos…');
    list.appendChild(wait);
    try {
      const r = await fetch(`/api/agenda/clients/${encodeURIComponent(c.phone)}`);
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || '');
      wait.remove();
      (d.appointments || []).forEach((a) => {
        const row = el('div', 'clients-apt');
        const state = a.status === 'cancelled' ? 'Cancelado' : new Date(a.starts_at) < new Date() ? 'Ya pasó' : 'Confirmado ✓';
        row.appendChild(document.createTextNode(`${when(a.starts_at)} · ${state}`));
        const extra = [a.client_name, a.service_name, a.notes, a.reminder_sent_at ? 'Recordatorio enviado ✓' : ''].filter(Boolean).join(' · ');
        if (extra) row.appendChild(el('small', null, extra));
        if (a.status !== 'cancelled' && hooks.navigateTo) {
          const go = el('button', 'clients-back', 'Ver ese día en la agenda');
          go.type = 'button';
          go.style.padding = '2px 0 0';
          go.addEventListener('click', async () => { close(); try { await hooks.navigateTo(dateOf(a.starts_at)); } catch (_) {} });
          row.appendChild(go);
        }
        list.appendChild(row);
      });
    } catch (e) {
      wait.textContent = e.message || 'No se pudieron cargar los turnos.';
    }
  }

  function init(h) {
    const btn = $('btn-clients');
    if (!btn || btn.dataset.ready) return;
    btn.dataset.ready = '1';
    hooks = h || {};
    btn.hidden = false;
    btn.addEventListener('click', open);
    $('clients-close').addEventListener('click', close);
    $('clients-backdrop').addEventListener('click', close);
    $('clients-search').addEventListener('input', renderList);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('clients-modal').classList.contains('open')) close(); });
  }

  window.AgendaClients = { init };
})();
