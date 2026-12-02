'use strict';
// Para los modelos de prueba (mock de la API de Anthropic): la llamada del revisor
// "respondé lo que te preguntaron" (src/relevance.js) no es una respuesta del bot.
// isJudge(body) la reconoce; okVerdict(body) devuelve "contesta, sin datos no pedidos".
function isJudge(body) {
  return !!(body && Array.isArray(body.tools) && body.tools.some((t) => t && t.name === 'veredicto'));
}
function okVerdict(body) {
  return JSON.stringify({
    id: 'msg_judge', type: 'message', role: 'assistant', model: (body && body.model) || 'x', stop_reason: 'tool_use',
    usage: { input_tokens: 1, output_tokens: 1 },
    content: [{ type: 'tool_use', id: 'tu_judge', name: 'veredicto', input: { pedido: 'x', frase_que_contesta: '', responde: true, datos_no_pedidos: [] } }],
  });
}
module.exports = { isJudge, okVerdict };
