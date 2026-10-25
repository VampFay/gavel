#!/usr/bin/env bash
# ==============================================================================
# GAVEL — Unified System Boot & Clean-Kill Orchestration Script
# ==============================================================================
# Single-file controller for the entire GAVEL lifecycle:
#   - Automatic environment & SQLite / PostgreSQL preparation
#   - Database schema push & demo data auto-seeding
#   - Safe port conflict detection & GAVEL process filtering
#   - Next.js server boot (dev or production mode)
#   - BullMQ background worker boot (when REDIS_URL is configured)
#   - Healthcheck polling with visual diagnostics
#   - Interactive foreground mode with Ctrl+C trap auto clean-kill
#   - Deterministic background daemon mode with PID tracking
#   - Guaranteed clean-kill: graceful SIGTERM -> forced SIGKILL fallback -> port release
#
# Usage:
#   ./system.sh                  # Interactive foreground boot (Ctrl+C = clean-kill)
#   ./system.sh boot | start     # Start system in background daemon mode
#   ./system.sh kill | stop      # Clean-kill all GAVEL processes & free ports
#   ./system.sh restart          # Clean-kill then boot
#   ./system.sh status           # Inspect system health, PIDs, and ports
#   ./system.sh logs             # Tail live application logs
#
# Environment Overrides:
#   PORT=3000                    # Default HTTP port (auto-picks 3005 if 3000 in use)
#   MODE=dev|prod                # Server mode (default: dev)
# ==============================================================================

set -uo pipefail

# --- Color & Formatting Palette ---
BOLD='\033[1m'
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
BLUE='\033[0;34m'
MAGENTA='\033[0;35m'
CYAN='\033[0;36m'
DIM='\033[2m'
RESET='\033[0m'

# --- Paths & Configuration ---
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "${SCRIPT_DIR}"
REPO_ROOT="${SCRIPT_DIR}"

PORT_EXPLICIT="${PORT:-}"
PORT="${PORT:-3000}"
MODE="${MODE:-standalone}"

RUN_DIR="${REPO_ROOT}/.run"
PID_APP="${RUN_DIR}/gavel-app.pid"
PID_WORKER="${RUN_DIR}/gavel-worker.pid"
LOG_APP="${RUN_DIR}/app.log"
LOG_WORKER="${RUN_DIR}/worker.log"

mkdir -p "${RUN_DIR}"
mkdir -p "${REPO_ROOT}/db"

log_info() {
  echo -e "${BLUE}${BOLD}[SYSTEM]${RESET} $1"
}

log_success() {
  echo -e "${GREEN}${BOLD}[  OK  ]${RESET} $1"
}

log_warn() {
  echo -e "${YELLOW}${BOLD}[ WARN ]${RESET} $1"
}

log_err() {
  echo -e "${RED}${BOLD}[ERROR ]${RESET} $1"
}

log_step() {
  echo -e "\n${CYAN}${BOLD}▶ $1${RESET}"
}

# --- Find Listening Port Process PIDs ---
get_port_pids() {
  local p="$1"
  lsof -iTCP:"$p" -sTCP:LISTEN -t 2>/dev/null || true
}

# --- Check If Process Belongs to GAVEL ---
is_gavel_process() {
  local pid="$1"
  [ -z "${pid}" ] && return 1

  # Match recorded PIDs
  if [ -f "${PID_APP}" ] && [ "$(cat "${PID_APP}" 2>/dev/null || true)" = "${pid}" ]; then
    return 0
  fi
  if [ -f "${PID_WORKER}" ] && [ "$(cat "${PID_WORKER}" 2>/dev/null || true)" = "${pid}" ]; then
    return 0
  fi

  # Match process working directory
  local cmd_cwd
  cmd_cwd=$(lsof -p "${pid}" 2>/dev/null | grep -E "cwd.*${REPO_ROOT}" || true)
  if [ -n "${cmd_cwd}" ]; then
    return 0
  fi

  # Match command line arguments
  local full_cmd
  full_cmd=$(ps -p "${pid}" -o command= 2>/dev/null || true)
  if [[ "${full_cmd}" == *"${REPO_ROOT}"* ]]; then
    return 0
  fi

  return 1
}

# --- Check If Port Is Serving GAVEL ---
is_gavel_healthy() {
  local p="$1"
  local res
  res=$(curl -s -m 2 "http://127.0.0.1:${p}/api/health" 2>/dev/null || true)
  if [[ "${res}" == *'"service":"gavel"'* ]]; then
    return 0
  fi
  return 1
}

# --- Resolve Target Port with Conflict Handling ---
resolve_target_port() {
  if [ -n "${PORT_EXPLICIT}" ]; then
    PORT="${PORT_EXPLICIT}"
    return
  fi

  local pids_3000
  pids_3000=$(get_port_pids 3000)
  if [ -n "${pids_3000}" ]; then
    local foreign=0
    for p in ${pids_3000}; do
      if ! is_gavel_process "${p}"; then
        foreign=1
        break
      fi
    done
    if [ "${foreign}" -eq 1 ]; then
      PORT=3005
      log_warn "Port 3000 is occupied by an external application. Defaulting to GAVEL port ${PORT}."
    else
      PORT=3000
    fi
  else
    PORT=3000
  fi
}

# --- Check Prerequisites ---
check_prereqs() {
  if ! command -v bun >/dev/null 2>&1; then
    log_err "bun runtime not found in PATH. Please install Bun (https://bun.sh)."
    exit 1
  fi
  if ! command -v curl >/dev/null 2>&1; then
    log_err "curl utility not found in PATH."
    exit 1
  fi
  if ! command -v lsof >/dev/null 2>&1; then
    log_err "lsof utility not found in PATH."
    exit 1
  fi
}

# --- Environment & Database Bootstrap ---
prepare_environment() {
  log_step "1. Verifying environment and database configuration"

  # 1. Setup .env if missing
  if [ ! -f "${REPO_ROOT}/.env" ]; then
    log_warn ".env file not found. Copying baseline from .env.example..."
    cp "${REPO_ROOT}/.env.example" "${REPO_ROOT}/.env"
    log_success "Created .env with default local SQLite configuration."
  else
    log_info "Using existing .env configuration."
  fi

  # 2. Check SQLite database file
  DATABASE_URL_VAL=$(grep -E '^DATABASE_URL=' "${REPO_ROOT}/.env" 2>/dev/null | cut -d '=' -f2- | tr -d '"' | tr -d "'" || true)
  if [ -z "${DATABASE_URL_VAL}" ]; then
    DATABASE_URL_VAL="file:${REPO_ROOT}/db/custom.db"
    echo "DATABASE_URL=\"${DATABASE_URL_VAL}\"" >> "${REPO_ROOT}/.env"
  fi

  # Ensure SQLite database URLs resolve to absolute paths so Next.js runtime chunks never fail to find the DB
  if [[ "${DATABASE_URL_VAL}" == file:* ]] && [[ "${DATABASE_URL_VAL}" != file:/* ]]; then
    DATABASE_URL_VAL="file:${REPO_ROOT}/db/custom.db"
    sed -i '' "s|^DATABASE_URL=.*|DATABASE_URL=\"${DATABASE_URL_VAL}\"|" "${REPO_ROOT}/.env" 2>/dev/null || \
      sed -i "s|^DATABASE_URL=.*|DATABASE_URL=\"${DATABASE_URL_VAL}\"|" "${REPO_ROOT}/.env" 2>/dev/null || true
  fi
  export DATABASE_URL="${DATABASE_URL_VAL}"

  # 3. Check Prisma Client & DB Schema
  DB_FILE="${REPO_ROOT}/db/custom.db"
  if [[ "${DATABASE_URL_VAL}" == *"custom.db"* ]] && [ ! -s "${DB_FILE}" ]; then
    log_info "Database file ${DB_FILE} is missing or empty. Running schema push & seed..."
    bun run db:push >/dev/null 2>&1 || bunx prisma db push --accept-data-loss >/dev/null 2>&1
    bun run seed:dev >/dev/null 2>&1 || true
    log_success "Database schema initialized and demo dataset seeded."
  else
    log_info "Database verified (${DATABASE_URL_VAL})."
  fi
}

# --- Clean-Kill Subroutine ---
do_clean_kill() {
  resolve_target_port
  echo -e "\n${RED}${BOLD}=======================================================${RESET}"
  echo -e "${RED}${BOLD}             CLEAN-KILL: STOPPING GAVEL SYSTEM         ${RESET}"
  echo -e "${RED}${BOLD}=======================================================${RESET}"

  local killed_something=0

  # 1. Stop background worker if PID recorded
  if [ -f "${PID_WORKER}" ]; then
    local wpid
    wpid=$(cat "${PID_WORKER}" 2>/dev/null || true)
    if [ -n "${wpid}" ] && kill -0 "${wpid}" 2>/dev/null; then
      log_info "Stopping worker process (PID: ${wpid})..."
      kill -TERM "${wpid}" 2>/dev/null || true
      killed_something=1
    fi
    rm -f "${PID_WORKER}"
  fi

  # 2. Stop application server if PID recorded
  if [ -f "${PID_APP}" ]; then
    local apid
    apid=$(cat "${PID_APP}" 2>/dev/null || true)
    if [ -n "${apid}" ] && kill -0 "${apid}" 2>/dev/null; then
      log_info "Stopping application process (PID: ${apid})..."
      kill -TERM "${apid}" 2>/dev/null || true
      killed_something=1
    fi
    rm -f "${PID_APP}"
  fi

  # 3. Terminate GAVEL processes listening on target ports
  for check_port in "${PORT}" 3000 3005; do
    local port_pids
    port_pids=$(get_port_pids "${check_port}")
    if [ -n "${port_pids}" ]; then
      for pid in ${port_pids}; do
        if is_gavel_process "${pid}"; then
          log_info "Stopping GAVEL server process (PID ${pid}) on port ${check_port}..."
          kill -TERM "${pid}" 2>/dev/null || true
          killed_something=1
        fi
      done
    fi
  done

  # 4. Grace period for graceful shutdown
  if [ "${killed_something}" -eq 1 ]; then
    log_info "Waiting for processes to shut down gracefully..."
    sleep 2
  fi

  # 5. Escalation to SIGKILL (-9) if anything still lingers
  for check_port in "${PORT}" 3000 3005; do
    local remaining_pids
    remaining_pids=$(get_port_pids "${check_port}")
    if [ -n "${remaining_pids}" ]; then
      for pid in ${remaining_pids}; do
        if is_gavel_process "${pid}"; then
          log_warn "Process ${pid} still running. Escalating to SIGKILL..."
          kill -9 "${pid}" 2>/dev/null || true
        fi
      done
    fi
  done

  # 6. Clean up tracking files
  rm -f "${PID_APP}" "${PID_WORKER}"
  log_success "All PID tracking records cleared."
  echo -e "${GREEN}${BOLD}✔ System clean-kill complete. All GAVEL services halted.${RESET}\n"
}

# --- System Status Inspection ---
do_status() {
  resolve_target_port
  echo -e "\n${CYAN}${BOLD}=======================================================${RESET}"
  echo -e "${CYAN}${BOLD}                 GAVEL SYSTEM STATUS                   ${RESET}"
  echo -e "${CYAN}${BOLD}=======================================================${RESET}"

  local port_pids
  port_pids=$(get_port_pids "${PORT}")
  local app_pid=""
  local worker_pid=""

  [ -f "${PID_APP}" ] && app_pid=$(cat "${PID_APP}" 2>/dev/null || true)
  [ -f "${PID_WORKER}" ] && worker_pid=$(cat "${PID_WORKER}" 2>/dev/null || true)

  echo -e "${BOLD}Target Port:${RESET}    ${PORT}"
  echo -e "${BOLD}Target Mode:${RESET}    ${MODE}"
  echo -e "${BOLD}Database URL:${RESET}   $(grep -E '^DATABASE_URL=' "${REPO_ROOT}/.env" 2>/dev/null | cut -d '=' -f2- || echo 'not set')"
  echo ""

  # Test HTTP health endpoint
  local health_code
  health_code=$(curl -s -o /dev/null -w "%{http_code}" -m 2 "http://127.0.0.1:${PORT}/api/health" 2>/dev/null || true)
  if [ "${health_code}" = "200" ] && is_gavel_healthy "${PORT}"; then
    local health_json
    health_json=$(curl -s -m 2 "http://127.0.0.1:${PORT}/api/health" 2>/dev/null || echo "{}")
    echo -e "${BOLD}Application Health:${RESET} ${GREEN}${BOLD}ONLINE (HTTP 200 OK — GAVEL Service)${RESET}"
    echo -e "${DIM}${health_json}${RESET}"
  elif [ -n "${health_code}" ] && [ "${health_code}" != "000" ]; then
    echo -e "${BOLD}Application Health:${RESET} ${YELLOW}${BOLD}OCCUPIED (HTTP ${health_code} — Non-GAVEL service or booting)${RESET}"
  else
    echo -e "${BOLD}Application Health:${RESET} ${RED}${BOLD}OFFLINE (No response on port ${PORT})${RESET}"
  fi

  echo ""
  echo -e "${BOLD}Process Tracking:${RESET}"
  if [ -n "${app_pid}" ] && kill -0 "${app_pid}" 2>/dev/null; then
    echo -e "  • Web Server:    ${GREEN}RUNNING${RESET} (PID: ${app_pid})"
  else
    echo -e "  • Web Server:    ${DIM}NOT RUNNING${RESET}"
  fi

  if [ -n "${worker_pid}" ] && kill -0 "${worker_pid}" 2>/dev/null; then
    echo -e "  • Sync Worker:   ${GREEN}RUNNING${RESET} (PID: ${worker_pid})"
  else
    echo -e "  • Sync Worker:   ${DIM}NOT RUNNING${RESET}"
  fi

  if [ -n "${port_pids}" ]; then
    echo -e "  • Port ${PORT} Listeners: ${CYAN}${port_pids}${RESET}"
  else
    echo -e "  • Port ${PORT} Listeners: ${DIM}None${RESET}"
  fi

  echo ""
}

# --- Wait for Healthcheck ---
wait_for_health() {
  local max_attempts=45
  local attempt=1
  log_info "Polling http://127.0.0.1:${PORT}/api/health for system readiness..."

  while [ "${attempt}" -le "${max_attempts}" ]; do
    if is_gavel_healthy "${PORT}"; then
      echo ""
      return 0
    fi
    # Check if app process died prematurely
    if [ -f "${PID_APP}" ]; then
      local apid
      apid=$(cat "${PID_APP}" 2>/dev/null || true)
      if [ -n "${apid}" ] && ! kill -0 "${apid}" 2>/dev/null; then
        log_err "Application process (PID ${apid}) exited unexpectedly."
        echo -e "\n${YELLOW}Last 20 lines of log (${LOG_APP}):${RESET}"
        tail -n 20 "${LOG_APP}" 2>/dev/null || true
        return 1
      fi
    fi
    sleep 1
    attempt=$((attempt + 1))
    echo -ne "\r${DIM}Waiting for server boot (${attempt}/${max_attempts}s)...${RESET}"
  done

  echo ""
  log_err "Healthcheck timed out after ${max_attempts} seconds."
  echo -e "\n${YELLOW}Last 20 lines of log (${LOG_APP}):${RESET}"
  tail -n 20 "${LOG_APP}" 2>/dev/null || true
  return 1
}

# --- Print Ready Banner ---
print_ready_banner() {
  echo -e "\n${GREEN}${BOLD}=======================================================${RESET}"
  echo -e "${GREEN}${BOLD}            GAVEL SYSTEM ONLINE AND HEALTHY            ${RESET}"
  echo -e "${GREEN}${BOLD}=======================================================${RESET}"
  echo -e "${BOLD}Portal URL:${RESET}         ${CYAN}http://localhost:${PORT}${RESET}"
  echo -e "${BOLD}Health Endpoint:${RESET}    ${CYAN}http://localhost:${PORT}/api/health${RESET}"
  echo -e "${BOLD}Environment Mode:${RESET}   ${MODE}"
  echo -e "${BOLD}Application PID:${RESET}    $(cat "${PID_APP}" 2>/dev/null || echo 'unknown')"
  if [ -f "${PID_WORKER}" ]; then
    echo -e "${BOLD}Sync Worker PID:${RESET}    $(cat "${PID_WORKER}" 2>/dev/null || echo 'none')"
  fi
  echo -e "${BOLD}Logs Location:${RESET}      ${LOG_APP}"
  echo ""
  echo -e "${BOLD}Demo Credentials:${RESET}"
  echo -e "  • ${BOLD}Admin Lead:${RESET}       admin@gavel.demo       / gavel-admin-demo"
  echo -e "  • ${BOLD}Senior Reviewer:${RESET}  reviewer@gavel.demo    / gavel-reviewer-demo"
  echo -e "  • ${BOLD}Delivery Lead:${RESET}    lead@gavel.demo        / gavel-lead-demo"
  echo -e "${GREEN}${BOLD}=======================================================${RESET}\n"
}

# --- Boot Services in Background ---
do_boot_daemon() {
  echo -e "\n${CYAN}${BOLD}=======================================================${RESET}"
  echo -e "${CYAN}${BOLD}             BOOTING GAVEL SYSTEM (DAEMON)             ${RESET}"
  echo -e "${CYAN}${BOLD}=======================================================${RESET}"

  check_prereqs
  resolve_target_port
  prepare_environment

  # Check if port is already running GAVEL
  if is_gavel_healthy "${PORT}"; then
    log_warn "Port ${PORT} is already serving a healthy GAVEL instance."
    print_ready_banner
    exit 0
  fi

  # If port is held by an unhealthy GAVEL process, clean it first
  local existing_pids
  existing_pids=$(get_port_pids "${PORT}")
  if [ -n "${existing_pids}" ]; then
    for ep in ${existing_pids}; do
      if is_gavel_process "${ep}"; then
        log_warn "Port ${PORT} is occupied by inactive GAVEL process (${ep}). Cleaning up..."
        do_clean_kill
        break
      fi
    done
  fi

  log_step "2. Launching background services"

  # Start Next.js App
  log_info "Starting GAVEL application on port ${PORT}..."
  if [ -f "${REPO_ROOT}/.next/standalone/server.js" ] && [ "${MODE}" != "dev" ]; then
    (
      export PORT="${PORT}" DATABASE_URL="${DATABASE_URL}"
      nohup bun "${REPO_ROOT}/.next/standalone/server.js" >> "${LOG_APP}" 2>&1 </dev/null &
      echo $! > "${PID_APP}"
    )
  else
    (
      export PORT="${PORT}" DATABASE_URL="${DATABASE_URL}"
      nohup bunx next dev -p "${PORT}" >> "${LOG_APP}" 2>&1 </dev/null &
      echo $! > "${PID_APP}"
    )
  fi
  APP_PID=$(cat "${PID_APP}")
  log_success "Spawned application process (PID: ${APP_PID})"

  # Start Worker if Redis is configured
  REDIS_URL_VAL=$(grep -E '^REDIS_URL=' "${REPO_ROOT}/.env" 2>/dev/null | cut -d '=' -f2- | tr -d '"' | tr -d "'" || true)
  if [ -n "${REDIS_URL_VAL}" ]; then
    log_info "Redis configuration detected (${REDIS_URL_VAL}). Launching sync worker..."
    (
      nohup bun "${REPO_ROOT}/scripts/run-worker.ts" >> "${LOG_WORKER}" 2>&1 </dev/null &
      echo $! > "${PID_WORKER}"
    )
    WORKER_PID=$(cat "${PID_WORKER}")
    log_success "Spawned sync worker process (PID: ${WORKER_PID})"
  fi

  log_step "3. Verifying system health"
  if wait_for_health; then
    print_ready_banner
  else
    log_err "System failed to become healthy. Executing clean-kill..."
    do_clean_kill
    exit 1
  fi
}

# --- Interactive Foreground Boot with Auto Clean-Kill Trap ---
do_boot_interactive() {
  echo -e "\n${CYAN}${BOLD}=======================================================${RESET}"
  echo -e "${CYAN}${BOLD}          BOOTING GAVEL SYSTEM (INTERACTIVE)           ${RESET}"
  echo -e "${CYAN}${BOLD}=======================================================${RESET}"
  echo -e "${DIM}Press Ctrl+C at any time to execute an immediate clean-kill.${RESET}\n"

  check_prereqs
  resolve_target_port
  prepare_environment

  # If port is held by an unhealthy GAVEL process, clean it first
  local existing_pids
  existing_pids=$(get_port_pids "${PORT}")
  if [ -n "${existing_pids}" ]; then
    for ep in ${existing_pids}; do
      if is_gavel_process "${ep}"; then
        log_warn "Port ${PORT} is occupied by previous GAVEL process (${ep}). Cleaning up..."
        do_clean_kill
        break
      fi
    done
  fi

  # Set trap for clean kill on Ctrl+C or termination
  trap 'echo -e "\n${YELLOW}Interrupt signal detected. Triggering clean-kill...${RESET}"; do_clean_kill; exit 0' INT TERM EXIT

  log_step "2. Launching application and services"

  # Start Next.js App
  if [ -f "${REPO_ROOT}/.next/standalone/server.js" ] && [ "${MODE}" != "dev" ]; then
    PORT="${PORT}" DATABASE_URL="${DATABASE_URL}" bun "${REPO_ROOT}/.next/standalone/server.js" >> "${LOG_APP}" 2>&1 &
    APP_PID=$!
  else
    PORT="${PORT}" DATABASE_URL="${DATABASE_URL}" bunx next dev -p "${PORT}" >> "${LOG_APP}" 2>&1 &
    APP_PID=$!
  fi
  echo "${APP_PID}" > "${PID_APP}"
  log_success "Spawned application process (PID: ${APP_PID})"

  # Start Worker if Redis is configured
  REDIS_URL_VAL=$(grep -E '^REDIS_URL=' "${REPO_ROOT}/.env" 2>/dev/null | cut -d '=' -f2- | tr -d '"' | tr -d "'" || true)
  if [ -n "${REDIS_URL_VAL}" ]; then
    bun "${REPO_ROOT}/scripts/run-worker.ts" >> "${LOG_WORKER}" 2>&1 &
    WORKER_PID=$!
    echo "${WORKER_PID}" > "${PID_WORKER}"
    log_success "Spawned sync worker process (PID: ${WORKER_PID})"
  fi

  log_step "3. Verifying system health"
  if wait_for_health; then
    print_ready_banner
  else
    log_err "Boot failed. Cleaning up..."
    exit 1
  fi

  echo -e "${CYAN}${BOLD}Streaming application logs (Press Ctrl+C to stop & clean-kill):${RESET}"
  echo -e "${DIM}-------------------------------------------------------${RESET}"
  tail -f "${LOG_APP}" &
  TAIL_PID=$!

  wait "${APP_PID}" 2>/dev/null || true
  kill "${TAIL_PID}" 2>/dev/null || true
}

# --- Live Log Streaming ---
do_logs() {
  if [ ! -f "${LOG_APP}" ]; then
    log_warn "No log file found at ${LOG_APP}."
    exit 0
  fi
  echo -e "${CYAN}${BOLD}Tailing live logs from ${LOG_APP} (Ctrl+C to exit):${RESET}"
  tail -f "${LOG_APP}"
}

# --- Command Dispatcher ---
COMMAND="${1:-foreground}"

case "${COMMAND}" in
  boot|start|up|daemon)
    do_boot_daemon
    ;;
  kill|stop|down|clean-kill)
    do_clean_kill
    ;;
  restart)
    do_clean_kill
    do_boot_daemon
    ;;
  status)
    do_status
    ;;
  logs|log)
    do_logs
    ;;
  foreground|run)
    do_boot_interactive
    ;;
  help|--help|-h)
    echo -e "${BOLD}GAVEL System Controller${RESET}"
    echo "Usage: ./system.sh [command]"
    echo ""
    echo "Commands:"
    echo "  (none) / run   Boot interactively in foreground (auto clean-kill on Ctrl+C)"
    echo "  boot / start   Boot entire system in background daemon mode"
    echo "  kill / stop    Clean-kill all processes, release ports, remove PID files"
    echo "  restart        Clean-kill and reboot"
    echo "  status         Inspect system health, port status, and active PIDs"
    echo "  logs           Tail live application logs"
    echo ""
    echo "Environment Variables:"
    echo "  PORT=3000      Override default port"
    echo "  MODE=dev|prod  Override execution mode (default: dev)"
    ;;
  *)
    log_err "Unknown command: ${COMMAND}"
    echo "Run './system.sh help' for usage instructions."
    exit 1
    ;;
esac
