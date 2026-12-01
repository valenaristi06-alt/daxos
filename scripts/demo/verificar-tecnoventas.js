#!/usr/bin/env node
'use strict';
// Verifica que "Tus precios y servicios" (lo que se carga en el panel) tiene EXACTAMENTE los
// mismos productos y montos que el bloque original (scripts/demo/tecnoventas-original.txt):
// ni uno más, ni uno menos. Lee los dos textos por separado y compara unidad por unidad.
// Run: node scripts/demo/verificar-tecnoventas.js
const fs = require('fs');
const path = require('path');
const data = require('./tecnoventas-data');

const orig = fs.readFileSync(path.join(__dirname, 'tecnoventas-original.txt'), 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
const money = (s) => { const m = /(USD\s?\d+|\$\d+)/.exec(s || ''); return m ? m[1].replace(/\s/, ' ') : null; };

// ── Original → unidades ──
const A = []; let productsOrig = 0, section = null;
for (const line of orig) {
  if (line === 'SELLADOS' || line === 'SEMINUEVOS') { section = line; continue; }
  const p = line.split('|').map((x) => x.trim());
  productsOrig++;
  if (section === 'SELLADOS') {
    const w = /no publicada/.test(p[p.length - 1]) ? 'sin dato' : p[p.length - 1].replace('garantía ', '');
    const multi = p.slice(1, -1).filter((x) => /\(12c /.test(x));
    if (multi.length) { // "Blanco USD 1640 (12c $6250)"
      for (const v of multi) { const m = /^(.+?) (USD \d+) \(12c (\$\d+)\)$/.exec(v); A.push(['sellado', p[0], m[1], m[2], '', m[3], w].join('|')); }
    } else {
      const hasColor = p.length === 5;
      A.push(['sellado', p[0], hasColor ? p[1] : 'sin dato', money(p[hasColor ? 2 : 1]), '', money(p[hasColor ? 3 : 2]), w].join('|'));
    }
  } else {
    const offer = /OFERTA (\S+(?: \d+)?) \(antes (.+?)\)/.exec(p[2]);
    const st = p[4] || '';
    const g = (re) => (re.exec(st) || [])[1] || 'sin dato';
    A.push(['seminuevo', p[0], p[1], offer ? money(offer[1]) : money(p[2]), offer ? money(offer[2]) : '', money(p[3]), g(/B(\d+%)/), g(/P(\d+\/10)/), g(/E(\d+\/10)/)].join('|'));
  }
}

// ── Texto del panel → unidades ──
const B = []; const names = new Set();
for (const line of data.PRICING_INFO.split('\n')) {
  let m = /^(.+?) nuevo sellado, color (.+?): (USD \d+|\$\d+)\. 12 cuotas de (\$\d+)\. Garantía: (.+)\.$/.exec(line);
  if (m) { B.push(['sellado', m[1], m[2], m[3], '', m[4], m[5]].join('|')); names.add('S:' + m[1]); continue; }
  m = /^(.+?) seminuevo, color (.+?): (?:OFERTA )?(USD \d+|\$\d+)(?: \(antes (USD \d+|\$\d+)\))?\. 12 cuotas de (\$\d+)\. Batería: (.+?)\. Pantalla: (.+?)\. Estética: (.+?)\.$/.exec(line);
  if (m) { B.push(['seminuevo', m[1], m[2], m[3], m[4] || '', m[5], m[6], m[7], m[8]].join('|')); continue; }
}

let ok = true;
const check = (c, l, x = '') => { console.log(`  ${c ? '✓' : '✗'} ${l}${!c && x ? ' — ' + x : ''}`); if (!c) ok = false; };
const sorted = (a) => [...a].sort();
const onlyA = sorted(A).filter((x, i, arr) => arr.filter((y) => y === x).length !== B.filter((y) => y === x).length);
const onlyB = sorted(B).filter((x) => A.filter((y) => y === x).length !== B.filter((y) => y === x).length);
check(productsOrig === 50, `el original tiene 50 productos (${productsOrig})`);
check(names.size + B.filter((x) => x.startsWith('seminuevo')).length === 50, `el texto del panel tiene 50 productos (${names.size} sellados + ${B.filter((x) => x.startsWith('seminuevo')).length} seminuevos)`);
check(A.length === 52 && B.length === 52, `52 unidades en los dos (el iPhone 18 Pro Max son 3 colores): original ${A.length}, panel ${B.length}`);
check(JSON.stringify(sorted(A)) === JSON.stringify(sorted(B)), 'cada unidad coincide: nombre, color, precio, oferta, cuota y estado/garantía', [...new Set([...onlyA.map((x) => 'ORIG ' + x), ...onlyB.map((x) => 'PANEL ' + x)])].slice(0, 6).join('  ||  '));
// Montos: todos los del original están en el panel y no hay ninguno de más.
const amounts = (t) => (t.match(/USD \d+|\$\d+/g) || []).sort();
const catalogText = data.PRICING_INFO.split('\n').filter((l) => / color /.test(l)).join('\n');
const origAmounts = amounts(orig.join('\n').replace(/\$1490 \(pesos\)/, '$1490'));
check(JSON.stringify(origAmounts) === JSON.stringify(amounts(catalogText)), `los ${origAmounts.length} montos del catálogo coinciden uno a uno`);
const extra = amounts(data.PRICING_INFO.split('\n').filter((l) => !/ color /.test(l)).join('\n') + data.BUSINESS_CONTEXT + data.OWNER_RULES);
check(extra.length === 0, 'no hay ningún monto fuera del catálogo', extra.join(', '));
check(JSON.stringify([...data.allowedAmounts()].sort()) === JSON.stringify([...new Set(origAmounts.map(data.normMoney))].sort()), 'la lista de montos permitidos de la prueba sale de los mismos datos');
check(!/instagram|@tecno/i.test(data.BUSINESS_CONTEXT + data.PRICING_INFO + data.OWNER_RULES), 'sin usuario ni mención de Instagram');
check(!/\bB\d+%|\bP\d+\/10|\bE\d+\/10|12c/.test(data.PRICING_INFO), 'sin abreviaturas (B/P/E/12c)');
console.log(ok ? '\nVerificación — todo coincide' : '\nVerificación — HAY DIFERENCIAS');
process.exit(ok ? 0 : 1);
