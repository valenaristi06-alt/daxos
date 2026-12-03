'use strict';

// "Solo anuncios": optional per-business switch (businesses.ads_only_mode), off by default.
//   off      → as always.
//   registro → answers as always, and logs whether each new contact arrived with Meta ad data.
//   on       → answers only contacts whose FIRST message arrived with Meta ad data. The rest
//              are left alone: no reply, no read mark, no notice to the owner.
// A contact that started from an ad is recorded for good (table ad_contacts), so its later
// messages are answered even though they no longer carry the ad data.
// Pure helpers only: nothing here reads or writes the database.

const MODES = ['off', 'registro', 'on'];

function modeOf(business) {
  const m = String((business && business.ads_only_mode) || 'off').toLowerCase();
  return MODES.includes(m) ? m : 'off';
}

// Click-to-WhatsApp ads: Meta adds a "referral" object to the message sent from the ad.
function hasAdData(msg) {
  const r = msg && msg.referral;
  if (!r || typeof r !== 'object') return false;
  return ['source_id', 'source_url', 'headline', 'body', 'ctwa_clid']
    .some((k) => r[k] != null && String(r[k]).trim() !== '');
}

// mode: off | registro | on
// firstContact: this contact has never written or been written to before (no conversation yet)
// adData: this message carries Meta ad data
// marked: this contact is already recorded as "started from an ad"
// → answer: handle the message as always; mark: record the contact now; log: text for the log
function decide({ mode, firstContact, adData, marked }) {
  if (mode !== 'registro' && mode !== 'on') return { answer: true, mark: false, log: null };
  const mark = !marked && !!firstContact && !!adData;
  const fromAd = !!marked || mark;
  let log = null;
  if (firstContact) log = `new_contact=1 ad_data=${adData ? 1 : 0}`;
  else if (adData && !marked) log = 'new_contact=0 ad_data=1 not_counted=not_first_message';
  return { answer: mode === 'registro' ? true : fromAd, mark, log };
}

module.exports = { MODES, modeOf, hasAdData, decide };
