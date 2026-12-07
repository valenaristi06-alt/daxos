#!/bin/bash
# Runs all test suites sequentially, kills ports between each, prints summary table.
# Usage: bash scripts/run-all-suites.sh
# Does NOT include test-claude or test-whatsapp (require live API keys/numbers).

PROJ="$(cd "$(dirname "$0")/.." && pwd)"
cd "$PROJ"

kill_ports() {
  for port in 3000 3142 3143 3132 3133 3134 3135 3136 3137 3138 3139 3140 3141 3091 3095 3096 3097 3098 3099 3100 3105 3106 3107 3108 3109 3110 3119 3215 3216 3222 3225 3230 3240 3241 3242 3271 3272 3273 3274 3275 3276 3277 3278 3279 3280 3281 3282 3283 3284 3285 3286 3287 3288 3131 3290 3291 3292 3293 3296 3297 3298 3299 3305 3306 3307 3421 3422 3423 3431 3432 3433 3441; do
    pids=$(lsof -ti tcp:$port 2>/dev/null)
    [ -n "$pids" ] && kill -9 $pids 2>/dev/null
  done
  sleep 1
}

cleanup_dbs() {
  rm -rf /tmp/test-agenda-access /tmp/test-agenda-activation /tmp/test-agenda-api \
         /tmp/test-agenda-assistant /tmp/test-agenda-auto /tmp/test-agenda-booking-direct /tmp/test-agenda-booking-e2e \
         /tmp/test-agenda-booking-server /tmp/test-agenda-db /tmp/test-agenda-db-partial /tmp/test-agenda-overlap /tmp/test-agenda-overlap-legacy \
         /tmp/test-agenda-panel /tmp/test-agenda-slots /tmp/test-billing /tmp/test-cortes-bot \
         /tmp/test-excluded-contacts /tmp/test-harness-sec /tmp/test-kapso-image /tmp/test-lote3 \
         /tmp/test-mailtest-a /tmp/test-mailtest-b /tmp/test-mailtest-c /tmp/test-mark-read \
         /tmp/test-owner-view /tmp/test-panel-send /tmp/test-pause-keyword /tmp/test-reset-conv \
         /tmp/test-runtime-config /tmp/test-sale-intent-booking /tmp/test-sale-intent-db \
         /tmp/test-partner /tmp/test-partner-catalog /tmp/test-partner-cards /tmp/test-embed /tmp/test-embed-convs-ui /tmp/test-embed-parent /tmp/test-disk-usage /tmp/test-agenda-notice /tmp/test-security /tmp/test-security-prod /tmp/test-silent-window /tmp/test-spending-cap \
         /tmp/test-trial-grace /tmp/test-wa-disconnect /tmp/test-wa-health-check \
         /tmp/test-perf-static /tmp/test-agenda-form /tmp/test-config-mic /tmp/test-demo-publica /tmp/test-aviso-al-cliente /tmp/test-reply-guards /tmp/test-relevance /tmp/test-trial-crecimiento /tmp/test-trial-crecimiento-unit /tmp/test-demo-aislamiento /tmp/test-config-chat-new-user /tmp/test-config-chat /tmp/test-config-sync /tmp/test-config-sync-mig /tmp/test-config-panel-sync /tmp/test-elevenlabs \
         /tmp/test-grounding /tmp/test-incoming-media /tmp/test-voice-note /tmp/test-trial-emails /tmp/test-trial-emails-history /tmp/test-pending-data-alert /tmp/test-plan-screen /tmp/test-flyers /tmp/test-ads-only /tmp/test-owner-rules-limit \
         2>/dev/null || true
}

run_suite() {
  local name="$1"
  local script="$2"
  kill_ports
  cleanup_dbs
  result=$(node "$script" 2>&1)
  exit_code=$?
  # Extract final results line
  summary=$(echo "$result" | grep -E "passed|failed|tests —" | tail -1)
  # Determine status: rely on exit code + explicit failure markers
  if [ $exit_code -ne 0 ]; then
    status="FAIL"
  elif echo "$result" | grep -qiE "[1-9][0-9]* failed"; then
    status="FAIL"
  else
    status="PASS"
  fi
  printf "%-22s %-6s %s\n" "$name" "$status" "$summary"
}

echo ""
echo "Running all test suites..."
echo "================================================================"
printf "%-22s %-6s %s\n" "Suite" "Status" "Summary"
echo "----------------------------------------------------------------"

run_suite "test-db"              "scripts/test-db.js"
run_suite "test-billing"         "scripts/test-billing.js"
run_suite "test-spending-cap"    "scripts/test-spending-cap.js"
run_suite "test-trial-grace"     "scripts/test-trial-grace.js"
run_suite "test-wa-disconnect"   "scripts/test-wa-disconnect.js"
run_suite "test-pause-keyword"   "scripts/test-pause-keyword.js"
run_suite "test-silent-window"   "scripts/test-silent-window.js"
run_suite "test-kapso-image"     "scripts/test-kapso-image.js"
run_suite "test-wa-health"       "scripts/test-wa-health-check.js"
run_suite "test-owner-view"      "scripts/test-owner-view.js"
run_suite "test-security"        "scripts/test-security.js"
run_suite "test-partner"         "scripts/test-partner.js"
run_suite "test-partner-catalog" "scripts/test-partner-catalog.js"
run_suite "test-partner-cards"   "scripts/test-partner-cards.js"
run_suite "test-embed"           "scripts/test-embed.js"
run_suite "test-embed-convs-ui"  "scripts/test-embed-convs-ui.js"
run_suite "test-embed-parent"    "scripts/test-embed-parent.js"
run_suite "test-disk-usage"      "scripts/test-disk-usage.js"
run_suite "test-agenda-notice"   "scripts/test-agenda-notice.js"
run_suite "test-non-crm-parity"  "scripts/test-non-crm-parity.js"
run_suite "test-lote3"           "scripts/test-lote3.js"
run_suite "test-baileys"         "scripts/test-baileys.js"
run_suite "test-bh-real"         "scripts/test-bh-real.js"
run_suite "test-business-hours"  "scripts/test-business-hours.js"
run_suite "test-excluded"        "scripts/test-excluded-contacts.js"
run_suite "test-horario"         "scripts/test-horario.js"
run_suite "test-inicio-estados"  "scripts/test-inicio-estados.js"
run_suite "test-mark-read"       "scripts/test-mark-read.js"
run_suite "test-partial-put"     "scripts/test-partial-put.js"
run_suite "test-reset-conv"      "scripts/test-reset-conv.js"
run_suite "test-urgent-alert"    "scripts/test-urgent-alert.js"
run_suite "test-urgent-keywords" "scripts/test-urgent-keywords.js"
run_suite "test-urgent-toggle"   "scripts/test-urgent-toggle.js"
run_suite "test-split-messages"      "scripts/test-split-messages.js"
run_suite "test-client-queue"        "scripts/test-client-queue.js"
run_suite "test-mark-read-typing"    "scripts/test-mark-read-typing.js"
run_suite "test-panel-send"          "scripts/test-panel-send.js"
run_suite "test-cortes-bot"          "scripts/test-cortes-bot.js"
run_suite "test-runtime-config"      "scripts/test-runtime-config.js"
run_suite "test-sale-intent"         "scripts/test-sale-intent.js"
run_suite "test-mail-prueba"         "scripts/test-mail-prueba.js"
run_suite "test-cancel-booking"      "scripts/test-cancel-booking.js"
run_suite "test-agenda-db"           "scripts/test-agenda-db.js"
run_suite "test-agenda-slots"        "scripts/test-agenda-slots.js"
run_suite "test-agenda-overlap"      "scripts/test-agenda-overlap.js"
run_suite "test-agenda-assistant"    "scripts/test-agenda-assistant.js"
run_suite "test-agenda-auto"         "scripts/test-agenda-auto.js"
run_suite "test-agenda-panel"        "scripts/test-agenda-panel.js"
run_suite "test-agenda-api"          "scripts/test-agenda-api.js"
run_suite "test-agenda-booking"      "scripts/test-agenda-booking.js"
run_suite "test-agenda-access"       "scripts/test-agenda-access.js"
run_suite "test-agenda-activation"   "scripts/test-agenda-activation.js"
run_suite "test-perf-static"         "scripts/test-perf-static.js"
run_suite "test-agenda-form"         "scripts/test-agenda-form.js"
run_suite "test-config-mic"          "scripts/test-config-mic.js"
run_suite "test-config-chat-new-user" "scripts/test-config-chat-new-user.js"
run_suite "test-config-chat"       "scripts/test-config-chat.js"
run_suite "test-reader"            "scripts/test-reader.js"
run_suite "test-config-sync"       "scripts/test-config-sync.js"
run_suite "test-config-panel-sync" "scripts/test-config-panel-sync.js"
run_suite "test-elevenlabs"          "scripts/test-elevenlabs.js"
run_suite "test-grounding"           "scripts/test-grounding.js"
run_suite "test-relevance"           "scripts/test-relevance.js"
run_suite "test-incoming-media"      "scripts/test-incoming-media.js"
run_suite "test-voice-note"          "scripts/test-voice-note.js"
run_suite "test-trial-emails"        "scripts/test-trial-emails.js"
run_suite "test-trial-crecimiento" "scripts/test-trial-crecimiento.js"
run_suite "test-pending-data"        "scripts/test-pending-data-alert.js"
run_suite "test-plan-screen"         "scripts/test-plan-screen.js"
run_suite "test-demo-publica"     "scripts/test-demo-publica.js"
run_suite "test-demo-aislamiento" "scripts/test-demo-aislamiento.js"
run_suite "test-reply-guards"     "scripts/test-reply-guards.js"
run_suite "test-aviso-al-cliente" "scripts/test-aviso-al-cliente.js"
run_suite "test-mp-payments"      "scripts/test-mp-payments.js"
run_suite "test-watch"            "scripts/test-watch.js"
run_suite "test-flyers"           "scripts/test-flyers.js"
run_suite "test-ads-only"         "scripts/test-ads-only.js"
run_suite "test-owner-rules-limit" "scripts/test-owner-rules-limit.js"

echo "================================================================"
echo "Done."
