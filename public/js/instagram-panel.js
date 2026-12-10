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
    el.style.color = kind === 'ok' ? '#22c55e' : '#ef4444';
    el.style.display = 'block';
  }

  function openCard() {
    var head = card.querySelector('.cfg-card-header');
    var body = $('body-instagram');
    if (head && body && body.hidden) { head.setAttribute('aria-expanded', 'true'); body.hidden = false; }
  }

  function render(st) {
    var sum = $('sum-instagram'), status = $('ig-status'), connect = $('btn-ig-connect'), disc = $('btn-ig-disconnect');
    if (st.connected && !st.needs_reconnect) {
      sum.textContent = st.username ? 'Conectado: @' + st.username : 'Conectado';
      sum.classList.remove('cfg-card-summary--error');
      status.textContent = '✓ Conectado' + (st.username ? ' (@' + st.username + ')' : '') + '. El asistente contesta los mensajes directos.';
      status.style.color = '#22c55e';
      connect.hidden = true;
      disc.hidden = false;
    } else if (st.connected && st.needs_reconnect) {
      sum.textContent = 'Hay que volver a conectar';
      sum.classList.add('cfg-card-summary--error');
      status.textContent = 'La conexión con Instagram venció y el asistente dejó de contestar ahí. Tocá "Conectar Instagram" para renovarla.';
      status.style.color = '#ef4444';
      connect.hidden = false;
      disc.hidden = false;
    } else {
      sum.textContent = 'Sin conectar';
      sum.classList.add('cfg-card-summary--error');
      status.textContent = 'Todavía no conectaste Instagram.';
      status.style.color = '#888';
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

  var result = new URLSearchParams(window.location.search).get('instagram');
  load().then(function () {
    if (result && RESULTS[result]) {
      card.hidden = false;
      openCard();
      showMsg(RESULTS[result][0], RESULTS[result][1]);
      card.scrollIntoView({ block: 'start' });
    }
  });
})();
