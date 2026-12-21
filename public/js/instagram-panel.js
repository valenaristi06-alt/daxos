// Tarjeta "Instagram" del panel. Solo aparece si el negocio puede conectar Instagram
// (/api/instagram → available). Conectar lleva a Instagram y vuelve con ?instagram=<resultado>.
(function () {
  'use strict';
  var card = document.getElementById('card-instagram');
  if (!card) return;
  function $(id) { return document.getElementById(id); }

  var RESULTS = {
    'conectado':     ['ok',  'Listo: Instagram quedó conectado. Tu asistente ya contesta los mensajes directos.'],
    'cancelado':     ['err', 'No se conectó: en Instagram no se aceptó el permiso. Podés intentarlo de nuevo.'],
    'otra-cuenta':   ['err', 'Esa cuenta de Instagram ya está conectada a otro negocio en Daxos.'],
    'no-disponible': ['err', 'Instagram todavía no está disponible para tu cuenta.'],
    'error':         ['err', 'No se pudo conectar Instagram. Probá de nuevo en unos minutos; si sigue pasando, escribinos.'],
  };

  function showMsg(kind, text) {
    var el = $('ig-msg');
    el.textContent = text;
    el.style.color = kind === 'ok' ? 'var(--ok)' : 'var(--danger)';
    el.style.display = 'block';
  }

  function openCard() {
    var head = card.querySelector('.cfg-card-header');
    var body = $('body-instagram');
    if (head && body && body.hidden) { head.setAttribute('aria-expanded', 'true'); body.hidden = false; }
  }

  function render(st) {
    var sum = $('sum-instagram'), status = $('ig-status'), connect = $('btn-ig-connect'), disc = $('btn-ig-disconnect');
    var reqBtn = $('btn-ig-request'), reqUser = $('ig-request-user');
    reqBtn.hidden = true;
    reqUser.hidden = true;
    // Link para que otra persona lo conecte: solo si se puede conectar y todavía no está conectado.
    $('ig-link-box').hidden = !(st.can_connect && !st.connected);
    if (!st.connected && !st.can_connect) {
      // Todavía no habilitado para este negocio: pedirlo (le avisa a Daxos).
      connect.hidden = true;
      disc.hidden = true;
      sum.classList.add('cfg-card-summary--error');
      if (st.requested) {
        sum.textContent = 'Pedido enviado';
        status.textContent = 'Ya nos llegó tu pedido. Te avisamos cuando puedas conectar tu Instagram.';
        status.style.color = 'var(--muted-2)';
      } else {
        sum.textContent = 'Sin conectar';
        status.textContent = 'Pedinos que te lo habilitemos y te avisamos cuando puedas conectarlo.';
        status.style.color = 'var(--muted-2)';
        reqBtn.hidden = false;
        reqUser.hidden = false;
      }
      return;
    }
    if (st.connected && !st.needs_reconnect) {
      sum.textContent = st.username ? 'Conectado: @' + st.username : 'Conectado';
      sum.classList.remove('cfg-card-summary--error');
      status.textContent = '✓ Conectado' + (st.username ? ' (@' + st.username + ')' : '') + '. El asistente contesta los mensajes directos.';
      status.style.color = 'var(--ok)';
      connect.hidden = true;
      disc.hidden = false;
    } else if (st.connected && st.needs_reconnect) {
      sum.textContent = 'Hay que volver a conectar';
      sum.classList.add('cfg-card-summary--error');
      status.textContent = 'La conexión con Instagram venció y el asistente dejó de contestar ahí. Tocá "Conectar Instagram" para renovarla.';
      status.style.color = 'var(--danger)';
      connect.hidden = false;
      disc.hidden = false;
    } else {
      sum.textContent = 'Sin conectar';
      sum.classList.add('cfg-card-summary--error');
      status.textContent = 'Todavía no conectaste Instagram.';
      status.style.color = 'var(--muted-2)';
      connect.hidden = false;
      disc.hidden = true;
    }
  }

  function load() {
    return fetch('/api/instagram', { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (st) {
        if (!st || !st.available) return;
        card.hidden = false;
        render(st);
      })
      .catch(function () {});
  }

  $('btn-ig-request').addEventListener('click', function () {
    var btn = $('btn-ig-request');
    btn.disabled = true;
    fetch('/api/instagram/request', {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: ($('ig-request-user').value || '').replace(/^@/, '').trim() }),
    })
      .then(function (r) {
        if (!r.ok) throw new Error('fail');
        showMsg('ok', 'Listo, te avisamos cuando puedas conectar tu Instagram.');
        return load();
      })
      .catch(function () { showMsg('err', 'No se pudo enviar el pedido. Probá de nuevo.'); })
      .then(function () { btn.disabled = false; });
  });

  $('btn-ig-link').addEventListener('click', function () {
    var btn = $('btn-ig-link'), field = $('ig-link-url');
    btn.disabled = true;
    fetch('/api/instagram/link', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' } })
      .then(function (r) { if (!r.ok) throw new Error('fail'); return r.json(); })
      .then(function (d) {
        field.value = d.url;
        field.hidden = false;
        field.select();
        var copied = navigator.clipboard && navigator.clipboard.writeText ? navigator.clipboard.writeText(d.url) : Promise.reject();
        return copied.then(
          function () { showMsg('ok', 'Link copiado. Vale 7 días. Mandáselo a quien maneja el Instagram.'); },
          function () { showMsg('ok', 'Copiá el link de arriba y mandáselo a quien maneja el Instagram. Vale 7 días.'); }
        );
      })
      .catch(function () { showMsg('err', 'No se pudo crear el link. Probá de nuevo.'); })
      .then(function () { btn.disabled = false; });
  });

  $('btn-ig-disconnect').addEventListener('click', function () {
    var ok = window.confirm('Vas a desconectar Instagram. El asistente deja de contestar los mensajes directos hasta que lo vuelvas a conectar. Las conversaciones quedan guardadas. ¿Seguimos?');
    if (!ok) return;
    fetch('/api/instagram/disconnect', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' } })
      .then(function (r) {
        if (!r.ok) throw new Error('fail');
        showMsg('ok', 'Instagram quedó desconectado.');
        return load();
      })
      .catch(function () { showMsg('err', 'No se pudo desconectar. Probá de nuevo.'); });
  });

  // El panel limpia la dirección al cargar: el resultado lo guarda un script de la tarjeta.
  var result = window.__igResult || new URLSearchParams(window.location.search).get('instagram');
  load().then(function () {
    if (result && RESULTS[result]) {
      card.hidden = false;
      openCard();
      showMsg(RESULTS[result][0], RESULTS[result][1]);
      card.scrollIntoView({ block: 'start' });
    }
  });
})();
