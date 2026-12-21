// Pantalla clara u oscura del panel. Va en el <head>, antes de que se pinte la página, para que
// no parpadee: lee lo que eligió la persona (queda guardado en ese navegador) y lo aplica.
// Los colores de cada pantalla están en dashboard.css (:root y :root[data-theme="light"]).
// Al cargar la página agrega el interruptor: arriba del menú en la compu y arriba a la derecha,
// al lado de "Salir", en el celular.
(function () {
  'use strict';
  var KEY = 'daxos-theme';
  var root = document.documentElement;
  var switches = [];

  function saved() { try { return localStorage.getItem(KEY) === 'light' ? 'light' : 'dark'; } catch (_) { return 'dark'; } }
  function current() { return root.getAttribute('data-theme') === 'light' ? 'light' : 'dark'; }

  function apply(theme) {
    var light = theme === 'light';
    if (light) root.setAttribute('data-theme', 'light'); else root.removeAttribute('data-theme');
    var meta = document.querySelector('meta[name="theme-color"]');
    if (!meta && document.head) { meta = document.createElement('meta'); meta.name = 'theme-color'; document.head.appendChild(meta); }
    if (meta) meta.content = light ? '#f6f3ee' : '#0a0a0a';
    switches.forEach(function (b) {
      b.setAttribute('aria-checked', light ? 'true' : 'false');
      b.title = light ? 'Cambiar a pantalla oscura' : 'Cambiar a pantalla clara';
    });
  }

  function toggle() {
    var next = current() === 'light' ? 'dark' : 'light';
    try { localStorage.setItem(KEY, next); } catch (_) {}
    // El cambio de colores se hace suave, un instante; después la página vuelve a lo normal.
    root.classList.add('theme-anim');
    apply(next);
    setTimeout(function () { root.classList.remove('theme-anim'); }, 260);
  }

  var SUN = '<svg class="theme-ico theme-ico--sun" width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="3" stroke="currentColor" stroke-width="1.6"/><path d="M8 1v2M8 13v2M1 8h2M13 8h2M3.1 3.1l1.4 1.4M11.5 11.5l1.4 1.4M3.1 12.9l1.4-1.4M11.5 4.5l1.4-1.4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
  var MOON = '<svg class="theme-ico theme-ico--moon" width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M13.5 9.6A6 6 0 0 1 6.4 2.5a5.6 5.6 0 1 0 7.1 7.1Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>';

  function build(extraClass) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'theme-switch' + (extraClass ? ' ' + extraClass : '');
    b.setAttribute('role', 'switch');
    b.setAttribute('aria-label', 'Pantalla clara');
    b.innerHTML = '<span class="theme-switch-track">' + MOON + SUN + '<span class="theme-switch-thumb"></span></span>';
    b.addEventListener('click', toggle);
    switches.push(b);
    return b;
  }

  apply(saved());

  function mount() {
    var sidebar = document.querySelector('.app-sidebar');
    if (sidebar && !sidebar.querySelector('.theme-switch')) {
      var logo = sidebar.querySelector('.sidebar-logo');
      var sw = build('theme-switch--sidebar');
      if (logo && logo.nextSibling) sidebar.insertBefore(sw, logo.nextSibling); else sidebar.appendChild(sw);
    }
    var logout = document.querySelector('.mobile-corner-logout');
    if (logout && !document.querySelector('.theme-switch--corner')) {
      var c = build('theme-switch--corner');
      // En Configuración el "Salir" queda arriba de la página y no flota: el interruptor igual.
      if (logout.classList.contains('mobile-corner-logout--scroll')) c.classList.add('theme-switch--scroll');
      logout.parentNode.insertBefore(c, logout);
    }
    apply(current());
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();

  // Si se cambia en otra pestaña del panel, esta también cambia.
  window.addEventListener('storage', function (e) { if (e.key === KEY) apply(saved()); });
})();
