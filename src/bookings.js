'use strict';

const {
  getPendingBookingsByBusiness,
  createAppointment,
  rescheduleAppointmentByOwner,
  getAppointmentById,
  getAppointmentsForBusiness,
  confirmBooking,
  rejectBooking,
  expireBooking,
  markBookingNotified,
  markBookingReminderSent,
  getBookingsNeedingTimeout,
} = require('./db');
const { sendWhatsAppMessage } = require('./whatsapp');
const { sendBookingNotificationEmail } = require('./email');

// Build the WA message sent to the owner when a booking is created.
function buildOwnerMessage(booking, businessName) {
  const slotLines = booking.slots.map((s, i) => `  ${i + 1}️⃣ ${s}`).join('\n');
  const confirmCodes = booking.slots.map((_, i) => `*${booking.slot_code}-${i + 1}*`).join('  |  ');
  return [
    `📅 *Nuevo pedido de turno — ${businessName}*`,
    ``,
    `👤 Cliente: ${booking.client_name}`,
    `📋 Motivo: ${booking.reason}`,
    `📞 Teléfono: ${booking.customer_phone}`,
    ``,
    `Horarios propuestos:`,
    slotLines,
    ``,
    `Respondé con el código para confirmar:`,
    `${confirmCodes}  |  *${booking.slot_code}-NO*`,
  ].join('\n');
}

// Send booking notification to owner via WA and email in parallel. Both always fire independently.
// ⚠️ WA send requires business to have phone_number_id + wa_access_token (WhatsApp connected).
async function notifyOwnerOfBooking({ business, owner, booking, waCredentials }) {
  const ownerPhone = owner?.phone;
  const msg = buildOwnerMessage(booking, business.name);

  const waPromise = (async () => {
    if (!ownerPhone || !waCredentials?.phoneNumberId) {
      console.error(`[booking-notify] ⛔ CANNOT SEND WA: booking=${booking.id} ownerPhone=${ownerPhone || 'missing'} waCredentials=${waCredentials?.phoneNumberId ? 'ok' : 'missing'}`);
      return;
    }
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await sendWhatsAppMessage(ownerPhone, msg, waCredentials, { bypassPause: true }); // aviso al dueño
        console.log(`[booking-notify] WA ok attempt=${attempt} booking=${booking.id} code=${booking.slot_code} owner=${ownerPhone}`);
        return;
      } catch (err) {
        console.error(`[booking-notify] WA FAILED attempt=${attempt} booking=${booking.id}: ${err.message}`);
        if (attempt === 1) await new Promise(r => setTimeout(r, 4000));
      }
    }
    console.error(`[booking-notify] ⛔ BOTH WA ATTEMPTS FAILED booking=${booking.id} code=${booking.slot_code} customer=${booking.customer_phone}`);
  })();

  const emailPromise = owner?.email
    ? sendBookingNotificationEmail({
        to:            owner.email,
        businessName:  business.name,
        clientName:    booking.client_name,
        reason:        booking.reason,
        slots:         booking.slots,
        slotCode:      booking.slot_code,
        businessPhone: business.whatsapp_number || null,
        panelUrl:      'https://daxos.lat/conversations.html',
      })
        .then(() => console.log(`[booking-notify] email sent to ${owner.email} booking=${booking.id}`))
        .catch(emailErr => console.error(`[booking-notify] ⛔ EMAIL FAILED booking=${booking.id}: ${emailErr.message}`))
    : Promise.resolve();

  await Promise.all([waPromise, emailPromise]);
  markBookingNotified(booking.id);
}

// Parse owner reply. Expected format: "AB-2" (confirm slot 2) or "AB-NO" (reject).
// Returns { action: 'confirm'|'reject'|'out_of_range'|'unknown' }
// Never infers an action from ambiguous input — caller must re-ask on anything other than
// 'confirm' or 'reject'.
function parseOwnerReply(text, booking) {
  const clean = text.trim().toUpperCase().replace(/\s+/g, '');
  const match = clean.match(/^([A-Z]{2})-([0-9]+|NO)$/);
  if (!match) return { action: 'unknown' };

  const [, code, value] = match;
  if (code !== booking.slot_code.toUpperCase()) return { action: 'unknown' };
  if (value === 'NO') return { action: 'reject' };

  const idx = parseInt(value, 10) - 1;
  if (idx < 0 || idx >= booking.slots.length) {
    return { action: 'out_of_range', maxSlots: booking.slots.length };
  }
  return { action: 'confirm', slotIndex: idx, slot: booking.slots[idx] };
}

// A pending request that came from the agenda carries its slot (agenda_meta). When the owner
// confirms it, the appointment lands in the agenda — through the same functions as any other
// appointment, so capacity and blocked times still apply.
// Returns { ok: true, appointmentId } or { ok: false, error } (nothing was changed).
function _placeInAgenda(booking) {
  let meta = null;
  try { meta = booking.agenda_meta ? JSON.parse(booking.agenda_meta) : null; } catch (_) {}
  if (!meta || !meta.startsAt || !meta.endsAt) return { ok: true, appointmentId: null };
  if (new Date(meta.startsAt).getTime() < Date.now()) return { ok: false, error: 'Ese horario ya pasó. Rechazá el pedido o coordiná otro horario con el cliente.' };
  try {
    if (meta.kind === 'move' && meta.oldId) {
      const old = getAppointmentById(meta.oldId);
      if (!old || old.status !== 'confirmed') return { ok: false, error: 'El turno que el cliente quería cambiar ya no está activo.' };
      const apt = rescheduleAppointmentByOwner({ oldId: meta.oldId, businessId: booking.business_id, serviceId: old.service_id, startsAt: meta.startsAt, endsAt: meta.endsAt });
      return { ok: true, appointmentId: apt.id };
    }
    // El equipo ya cargó a mano ese mismo turno (mismo celular, misma hora): el pedido queda
    // resuelto con ese turno, sin duplicarlo ni dar "horario completo".
    const tail = (ph) => String(ph || '').replace(/\D/g, '').slice(-8);
    const same = getAppointmentsForBusiness(booking.business_id, meta.startsAt, meta.endsAt)
      .find((a) => a.status === 'confirmed' && a.starts_at === meta.startsAt && tail(a.customer_phone).length === 8 && tail(a.customer_phone) === tail(booking.customer_phone));
    if (same) return { ok: true, appointmentId: same.id };
    const apt = createAppointment({
      businessId: booking.business_id, conversationId: booking.conversation_id, serviceId: meta.serviceId ?? null,
      customerPhone: booking.customer_phone, clientName: booking.client_name, startsAt: meta.startsAt, endsAt: meta.endsAt,
      confirmedBy: 'owner',
    });
    return { ok: true, appointmentId: apt.id };
  } catch (err) {
    if (err.message === 'SLOT_TAKEN') return { ok: false, error: 'Ese horario ya está completo en la Agenda. Rechazá el pedido o cargá el turno a mano en otro horario.' };
    if (err.message === 'SLOT_BLOCKED') return { ok: false, error: 'Ese horario está bloqueado en la Agenda. Sacá el bloqueo o rechazá el pedido.' };
    return { ok: false, error: 'No se pudo cargar el turno en la Agenda.' };
  }
}

// Confirms or rejects a pending request and tells the customer. Used by the owner's WhatsApp
// reply (code) and by the Agenda screen. On confirm, a request with a slot becomes an appointment.
// Returns { ok, error?, appointmentId?, clientNotified }.
async function resolveBooking({ business, booking, action, slot, waCredentials }) {
  if (action === 'confirm') {
    const placed = _placeInAgenda(booking);
    if (!placed.ok) return { ok: false, error: placed.error, clientNotified: false };
    confirmBooking(booking.id, slot);
    let clientNotified = false;
    if (waCredentials) {
      await sendWhatsAppMessage(
        booking.customer_phone,
        `✅ Turno confirmado, ${booking.client_name}.\n\n📅 ${slot}\n📋 ${booking.reason}\n\nNos vemos entonces.`,
        waCredentials
      ).then(() => { clientNotified = true; })
       .catch(err => console.error(`[booking-confirm] send-to-client ${booking.customer_phone} failed: ${err.message}`));
    }
    console.log(`[booking-confirm] booking=${booking.id} slot="${slot}" apt=${placed.appointmentId || '-'} business=${business.id}`);
    return { ok: true, appointmentId: placed.appointmentId, clientNotified };
  }
  rejectBooking(booking.id);
  let clientNotified = false;
  if (waCredentials) {
    await sendWhatsAppMessage(
      booking.customer_phone,
      `Hola ${booking.client_name}, lamentablemente el dueño no puede atenderte en ninguno de los horarios propuestos. Escribile directamente para coordinar otro momento.`,
      waCredentials
    ).then(() => { clientNotified = true; })
     .catch(err => console.error(`[booking-reject] send-to-client ${booking.customer_phone} failed: ${err.message}`));
  }
  console.log(`[booking-reject] booking=${booking.id} business=${business.id}`);
  return { ok: true, clientNotified };
}

// Called from the webhook when an incoming message is from the owner's phone.
// Returns true if the message was consumed as a booking reply (caller should `continue`).
// Returns false if it doesn't look like a booking reply — caller falls through to normal flow.
async function handleOwnerBookingReply({ business, ownerPhone, text, waCredentials }) {
  const clean = text.trim().toUpperCase().replace(/\s+/g, '');
  const codeMatch = clean.match(/^([A-Z]{2})-/);
  if (!codeMatch) return false; // Not booking reply format — let normal flow handle it

  const code = codeMatch[1];
  const pending = getPendingBookingsByBusiness(business.id);
  const booking = pending.find(b => b.slot_code === code);

  if (!booking) {
    console.log(`[booking-owner-reply] business=${business.id} code=${code} — no pending booking`);
    await sendWhatsAppMessage(
      ownerPhone,
      `No encontré ningún turno pendiente con el código *${code}*. Revisá el código e intentá de nuevo.`,
      waCredentials
    ).catch(err => console.error('[booking-owner-reply] send error:', err.message));
    return true;
  }

  const parsed = parseOwnerReply(text, booking);
  console.log(`[booking-owner-reply] business=${business.id} booking=${booking.id} code=${code} action=${parsed.action} raw="${text}"`);

  if (parsed.action === 'unknown') {
    const hint = booking.slots.map((s, i) => `*${booking.slot_code}-${i + 1}*: ${s}`).join('\n');
    await sendWhatsAppMessage(
      ownerPhone,
      `No entendí tu respuesta para el turno *${booking.slot_code}*.\n\nPara confirmar:\n${hint}\n\nPara rechazar: *${booking.slot_code}-NO*`,
      waCredentials
    ).catch(err => console.error('[booking-owner-reply] re-ask failed:', err.message));
    return true;
  }

  if (parsed.action === 'out_of_range') {
    await sendWhatsAppMessage(
      ownerPhone,
      `El turno *${booking.slot_code}* tiene ${booking.slots.length} opciones. Respondé con *${booking.slot_code}-1* a *${booking.slot_code}-${booking.slots.length}*, o *${booking.slot_code}-NO* para rechazar.`,
      waCredentials
    ).catch(err => console.error('[booking-owner-reply] out-of-range send failed:', err.message));
    return true;
  }

  if (parsed.action === 'confirm') {
    const r = await resolveBooking({ business, booking, action: 'confirm', slot: parsed.slot, waCredentials });
    if (!r.ok) {
      await sendWhatsAppMessage(ownerPhone, `No pude confirmar el turno *${booking.slot_code}*: ${r.error}`, waCredentials)
        .catch(err => console.error(`[booking-confirm] not-placed-to-owner failed: ${err.message}`));
      return true;
    }
    await sendWhatsAppMessage(
      ownerPhone,
      `✅ Confirmado. Se le avisó a ${booking.client_name} para *${parsed.slot}*.`,
      waCredentials
    ).catch(err => console.error(`[booking-confirm] confirm-to-owner failed: ${err.message}`));
    return true;
  }

  if (parsed.action === 'reject') {
    await resolveBooking({ business, booking, action: 'reject', waCredentials });
    await sendWhatsAppMessage(
      ownerPhone,
      `❌ Turno ${booking.slot_code} rechazado. Se le notificó a ${booking.client_name}.`,
      waCredentials
    ).catch(err => console.error(`[booking-reject] confirm-to-owner failed: ${err.message}`));
    return true;
  }

  return false;
}

// Periodic job — call via setInterval every 30 minutes.
// getCredentialsForBusiness: async (businessId) => { business, owner, waCredentials }
// ⚠️ WA sends inside this function require credentials — logs error and skips if missing.
async function checkBookingTimeouts({ getCredentialsForBusiness }) {
  let timedOut;
  try {
    timedOut = getBookingsNeedingTimeout();
  } catch (err) {
    console.error('[booking-timeout] DB query failed:', err.message);
    return;
  }
  if (!timedOut.length) return;

  for (const booking of timedOut) {
    try {
      const { business, owner, waCredentials } = await getCredentialsForBusiness(booking.business_id);
      if (!business) {
        console.error(`[booking-timeout] booking=${booking.id} business=${booking.business_id} not found — skipping`);
        continue;
      }

      if (booking.reminder_sent_at) {
        // Reminder already sent and still no reply — expire
        expireBooking(booking.id);
        if (waCredentials?.phoneNumberId) {
          await sendWhatsAppMessage(
            booking.customer_phone,
            `Hola ${booking.client_name}, no pudimos confirmar tu turno a tiempo. Si querés intentarlo de nuevo, escribinos cuando quieras.`,
            waCredentials
          ).catch(err => console.error(`[booking-timeout] expire-client-notify failed booking=${booking.id}: ${err.message}`));
        }
        console.log(`[booking-timeout] expired booking=${booking.id} customer=${booking.customer_phone}`);
      } else {
        // First timeout — send reminder to owner
        let reminderWaSent = false;
        if (owner?.phone && waCredentials?.phoneNumberId) {
          const hint = booking.slots.map((s, i) => `  ${i + 1}️⃣ ${s}`).join('\n');
          await sendWhatsAppMessage(
            owner.phone,
            `⏰ *Recordatorio de turno pendiente (${booking.slot_code})*\n\nCliente: ${booking.client_name}\nMotivo: ${booking.reason}\n\n${hint}\n\nRespuesta pendiente: *${booking.slot_code}-1*, *${booking.slot_code}-2*, *${booking.slot_code}-3* o *${booking.slot_code}-NO*`,
            waCredentials
          ).then(() => { reminderWaSent = true; })
           .catch(err => console.error(`[booking-timeout] reminder-to-owner failed booking=${booking.id}: ${err.message}`));
        }
        if (!reminderWaSent && owner?.email) {
          sendBookingNotificationEmail({
            to:           owner.email,
            businessName: business.name,
            clientName:   booking.client_name,
            reason:       booking.reason,
            slots:        booking.slots,
            slotCode:     booking.slot_code,
            businessPhone: business.whatsapp_number || null,
            panelUrl:     'https://daxos.lat/conversations.html',
          }).catch(err => console.error(`[booking-timeout] reminder email fallback failed booking=${booking.id}: ${err.message}`));
        }
        markBookingReminderSent(booking.id);
        console.log(`[booking-timeout] reminder sent booking=${booking.id} owner=${owner?.phone}`);
      }
    } catch (err) {
      console.error(`[booking-timeout] error processing booking=${booking.id}: ${err.message}`);
    }
  }
}

module.exports = {
  notifyOwnerOfBooking,
  handleOwnerBookingReply,
  resolveBooking,
  checkBookingTimeouts,
  parseOwnerReply, // exported for unit testing
};
