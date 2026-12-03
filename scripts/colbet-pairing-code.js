#!/usr/bin/env node
'use strict';
// Código para vincular de nuevo el WhatsApp de COLBET (conexión por dispositivo vinculado).
// El código dura pocos minutos: generarlo con el dueño al teléfono, no antes.
//
//   railway run node scripts/colbet-pairing-code.js            → pide el código
//   railway run node scripts/colbet-pairing-code.js --status   → solo muestra el estado
//
// `railway run` carga las variables de producción en este proceso; el token no se imprime.
// En el teléfono: WhatsApp → Dispositivos vinculados → Vincular un dispositivo →
// "Vincular con el número de teléfono" → escribir el código.

(async () => {
  const base = String(process.env.APP_URL || '').replace(/\/+$/, '');
  const token = process.env.ADMIN_SET_WA_TOKEN;
  if (!base || !token) { console.error('Faltan APP_URL o ADMIN_SET_WA_TOKEN. Correlo con: railway run node scripts/colbet-pairing-code.js'); process.exit(1); }
  const headers = { Authorization: `Bearer ${token}` };

  const st = await (await fetch(`${base}/api/baileys/status`, { headers })).json();
  console.log(`Estado: ${st.state}${st.connected_at ? ` (conectado desde ${new Date(st.connected_at * (st.connected_at < 1e12 ? 1000 : 1)).toISOString()})` : ''}`);
  if (st.state === 'CONNECTED') { console.log('Ya está conectado. No hace falta código.'); return; }
  if (process.argv.includes('--status')) return;

  const res = await fetch(`${base}/api/baileys/pairing-code`, { method: 'POST', headers });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.code) { console.error(`No se pudo obtener el código (${res.status}): ${body.error || 'sin detalle'}. Probá de nuevo en 1 minuto.`); process.exit(1); }
  const code = String(body.code);
  console.log(`\nCÓDIGO: ${code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code}\n`);
  console.log('Dura pocos minutos. Si vence, corré esto de nuevo.');
  console.log('Cuando lo escriba, esperá 30 segundos y corré con --status: tiene que decir CONNECTED.');
})().catch((e) => { console.error('Error:', e.message); process.exit(1); });
