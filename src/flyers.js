'use strict';

// Flyers: optional per-business feature (businesses.flyers_enabled, off by default).
// With the switch on, the assistant may send up to FLYERS_MAX_PER_REPLY images per reply and
// each image only once per conversation. With the switch off nothing here is used.

// Reads every [ENVIAR_IMAGEN: label] tag in a reply.
// Returns the text without tags and the images to send: known labels only, no image already
// sent in this conversation, no duplicates, at most `max`.
const FLYERS_MAX_PER_REPLY = 3;
function pickFlyers(reply, images, sentIds, max = FLYERS_MAX_PER_REPLY) {
  const out = { text: String(reply || ''), images: [], unknown: [], repeated: [], overLimit: [] };
  const sent = new Set(sentIds || []);
  const re = /\[ENVIAR_IMAGEN:\s*\[?([^\[\]]+?)\]?\s*\]/g;
  let m;
  while ((m = re.exec(out.text)) !== null) {
    const label = m[1].trim();
    const img = (images || []).find(i => String(i.label).toLowerCase() === label.toLowerCase());
    if (!img) { out.unknown.push(label); continue; }
    if (sent.has(img.id) || out.images.some(i => i.id === img.id)) { out.repeated.push(img.label); continue; }
    if (out.images.length >= max) { out.overLimit.push(img.label); continue; }
    out.images.push(img);
  }
  out.text = out.text.replace(re, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return out;
}

// Click-to-WhatsApp ads: Meta adds a "referral" object to the first message. Only the ad's own
// text is kept (headline and body), trimmed; no ids, no links.
function parseAdReferral(msg) {
  const r = msg && msg.referral;
  if (!r || typeof r !== 'object') return null;
  const clean = (v) => String(v == null ? '' : v).replace(/[\u0000-\u001f«»]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
  const headline = clean(r.headline), body = clean(r.body);
  if (!headline && !body) return null;
  return { headline, body };
}

// Note added after the person's message (for the model and the reviewers only; never stored).
function adContextNote(ad) {
  return `[Contexto: esta persona escribió tocando un anuncio del negocio. Título del anuncio: «${ad.headline || ''}». Texto del anuncio: «${ad.body || ''}». Su mensaje es sobre lo que ofrece ese anuncio.]`;
}

// The customer never hears about "el anuncio": the ad text is context for the assistant, and
// often it is only the business name. A sentence like "El anuncio no especifica una promo en
// particular." is dropped from the reply, unless the customer brought up the ad first or nothing
// usable would be left.
const AD_WORD_RE = /\b(anuncio|anuncios|publicidad|publicidades)\b/;
function stripAdMentions(reply, userText = '') {
  const norm = (v) => String(v || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const src = String(reply || '');
  if (!AD_WORD_RE.test(norm(src)) || AD_WORD_RE.test(norm(userText))) return { text: src, removed: 0 };
  const sentences = src.split(/(?<=[.!?\n])/);
  const kept = sentences.filter((sn) => !AD_WORD_RE.test(norm(sn)));
  const text = kept.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim();
  if (text.replace(/[^\p{L}]/gu, '').length < 12) return { text: src, removed: 0 };
  return { text, removed: sentences.length - kept.length };
}

module.exports = { pickFlyers, parseAdReferral, adContextNote, stripAdMentions, FLYERS_MAX_PER_REPLY };
