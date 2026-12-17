#!/usr/bin/env node
'use strict';
// Qué modelo lee los pedidos del chat de la Agenda (src/claude.js → readAgendaRequest), contra
// un servidor local que contesta como la API de Anthropic:
//  1. Primero Haiku 5.5, sin "pensar", esfuerzo bajo y sin temperatura (5.5 la rechaza).
//  2. Si la API rechaza 5.5 (400), lee con Haiku 4.5 y 5.5 queda apagado una hora (no se paga
//     una lectura fallida en cada mensaje).
//  3. Si 5.5 contesta sin lectura, lee con 4.5 pero no apaga 5.5.
// Run: node scripts/test-agenda-chat-modelo.js

const fs = require('fs');
const http = require('http');
const { execSync } = require('child_process');

const PORT = 3356;
const DB_DIR = '/tmp/test-agenda-chat-modelo';
try { execSync(`rm -rf ${DB_DIR}`); } catch (_) {}
fs.mkdirSync(DB_DIR, { recursive: true });
process.env.DB_DIR = DB_DIR;
process.env.ANTHROPIC_API_KEY = 'x';
process.env.ANTHROPIC_BASE_URL = `http://localhost:${PORT}`;

const { readAgendaRequest, _resetAgendaChatModel } = require('../src/claude');
const { READ_TOOL } = require('../src/agenda-chat');

let passed = 0, failed = 0;
const ok = (l, c, x = '') => { if (c) { console.log('  ✓ ' + l); passed++; } else { console.error('  ✗ ' + l + (x ? ' — ' + String(x).slice(0, 300) : '')); failed++; } };

let mode = 'ok';        // ok | reject55 | empty55
const calls = [];
const server = http.createServer((q, s) => {
  let b = ''; q.on('data', (d) => (b += d)); q.on('end', () => {
    const body = JSON.parse(b || '{}');
    calls.push(body);
    const is55 = body.model === 'claude-haiku-5-5';
    if (is55 && mode === 'reject55') {
      s.writeHead(400, { 'Content-Type': 'application/json' });
      s.end('{"type":"error","error":{"type":"invalid_request_error","message":"temperature"}}');
      return;
    }
    const content = is55 && mode === 'empty55' ? [] : [{ type: 'tool_use', id: 'toolu_1', name: 'leer_pedido', input: { accion: 'ayuda' } }];
    s.writeHead(200, { 'Content-Type': 'application/json' });
    s.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: body.model, content,
      stop_reason: content.length ? 'tool_use' : 'max_tokens', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } }));
  });
}).listen(PORT);

const read = () => readAgendaRequest('sistema', 'mensaje', READ_TOOL);

(async () => {
  console.log('\n--- Haiku 5.5 primero ---');
  {
    const r = await read();
    const c = calls[calls.length - 1];
    ok('lee con Haiku 5.5', r.model === 'claude-haiku-5-5' && r.input.accion === 'ayuda' && calls.length === 1, r.model);
    ok('sin temperatura, sin "pensar" y esfuerzo bajo', !('temperature' in c) && c.thinking?.type === 'disabled' && c.output_config?.effort === 'low', JSON.stringify(c));
    ok('herramienta forzada y respuesta corta', c.tool_choice?.type === 'tool' && c.tool_choice?.name === 'leer_pedido' && c.max_tokens === 300);
  }

  console.log('\n--- Si 5.5 es rechazado ---');
  {
    mode = 'reject55';
    const n = calls.length;
    const r = await read();
    const tried = calls.slice(n).map((c) => c.model);
    ok('vuelve a Haiku 4.5 y contesta igual', r.model === 'claude-haiku-4-5-20251001' && r.input.accion === 'ayuda' && tried.join(',') === 'claude-haiku-5-5,claude-haiku-4-5-20251001', tried.join(','));
    ok('4.5 va con temperatura 0, como antes', calls[calls.length - 1].temperature === 0);
    const m = calls.length;
    const r2 = await read();
    ok('el mensaje siguiente va directo a 4.5 (5.5 apagado una hora)', r2.model === 'claude-haiku-4-5-20251001' && calls.length === m + 1, calls.slice(m).map((c) => c.model).join(','));
  }

  console.log('\n--- Si 5.5 contesta sin lectura ---');
  {
    _resetAgendaChatModel();
    mode = 'empty55';
    const n = calls.length;
    const r = await read();
    ok('vuelve a 4.5', r.model === 'claude-haiku-4-5-20251001' && calls.slice(n).map((c) => c.model).join(',') === 'claude-haiku-5-5,claude-haiku-4-5-20251001');
    mode = 'ok';
    const r2 = await read();
    ok('no apaga 5.5: el siguiente vuelve a probarlo', r2.model === 'claude-haiku-5-5');
  }

  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); server.close(); process.exit(1); });
