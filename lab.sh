#!/usr/bin/env bash
# ./lab.sh start | stop | status | worker <n>
set -euo pipefail
export LC_ALL=C
cd "$(dirname "$0")"
ROOT=$PWD
LAB=$ROOT/.lab
PGBIN=${PGBIN:-$(brew --prefix postgresql@15)/bin}
mkdir -p "$LAB/n8n" "$LAB/redis"
# n8n 2.38 needs Node 24. A copy in .lab/node is used if there is one.
[ -x "$LAB/node/bin/node" ] && PATH="$LAB/node/bin:$PATH"
[ -f .env ] || (umask 077; echo "N8N_ENCRYPTION_KEY=$(openssl rand -hex 24)" > .env)

set -a
. ./.env
# Queue mode: main takes webhooks and schedules, Redis holds the jobs, workers run them.
EXECUTIONS_MODE=queue
QUEUE_BULL_REDIS_HOST=127.0.0.1
QUEUE_BULL_REDIS_PORT=6390
DB_TYPE=postgresdb
DB_POSTGRESDB_HOST=127.0.0.1
DB_POSTGRESDB_PORT=5440
DB_POSTGRESDB_DATABASE=n8n
DB_POSTGRESDB_USER=lab
DB_POSTGRESDB_PASSWORD=lab
N8N_PORT=5690
N8N_LISTEN_ADDRESS=127.0.0.1
N8N_USER_FOLDER=$LAB/n8n
N8N_DIAGNOSTICS_ENABLED=false
N8N_VERSION_NOTIFICATIONS_ENABLED=false
N8N_TEMPLATES_ENABLED=false
set +a

N8N=$ROOT/node_modules/.bin/n8n
pgq() { "$PGBIN/psql" -h 127.0.0.1 -p 5440 -U lab "$@"; }

# macOS has no setsid, so perl gives each process its own group. The crash test kills a whole group.
bg() {
  local name=$1; shift
  perl -e 'use POSIX; setsid(); exec @ARGV' -- "$@" > "$LAB/$name.log" 2>&1 < /dev/null &
  echo $! > "$LAB/$name.pid"
}
alive() { [ -s "$LAB/$1.pid" ] && kill -0 "$(cat "$LAB/$1.pid")" 2>/dev/null; }
wait_for() {
  for _ in $(seq 120); do curl -sf "$2" >/dev/null 2>&1 && { echo "$1 ready"; return; }; sleep 1; done
  echo "$1 did not start, see $LAB"; exit 1
}
worker() {
  alive "worker$1" || N8N_RUNNERS_BROKER_PORT=$((5700 + $1)) QUEUE_HEALTH_CHECK_ACTIVE=true \
    QUEUE_HEALTH_CHECK_PORT=$((5710 + $1)) bg "worker$1" "$N8N" worker --concurrency=10
  wait_for "worker $1" "http://127.0.0.1:$((5710 + $1))/healthz/readiness"
}

case ${1:-} in
  start)
    [ -d "$LAB/pg" ] || "$PGBIN/initdb" -D "$LAB/pg" -U lab -A trust -E UTF8 --locale=C > "$LAB/initdb.log"
    "$PGBIN/pg_ctl" -D "$LAB/pg" status >/dev/null ||
      "$PGBIN/pg_ctl" -D "$LAB/pg" -w -l "$LAB/pg.log" -o "-p 5440 -h 127.0.0.1 -c unix_socket_directories=" start >/dev/null
    for d in n8n shop; do
      pgq -d postgres -Atc "SELECT 1 FROM pg_database WHERE datname = '$d'" | grep -q 1 || "$PGBIN/createdb" -h 127.0.0.1 -p 5440 -U lab "$d"
    done
    PGOPTIONS="-c client_min_messages=warning" pgq -d shop -q -f schema.sql
    redis-cli -p 6390 ping >/dev/null 2>&1 ||
      redis-server --port 6390 --bind 127.0.0.1 --dir "$LAB/redis" --appendonly yes --daemonize yes --logfile "$LAB/redis.log" >/dev/null
    alive api || bg api node scripts/fake-course-api.mjs
    if ! alive main; then
      node scripts/build-workflows.mjs
      echo '[{"id":"labPostgres00001","name":"Lab Postgres","type":"postgres","data":{"host":"127.0.0.1","port":5440,"database":"shop","user":"lab","password":"lab","ssl":"disable"}}]' > "$LAB/cred.json"
      "$N8N" import:credentials --input="$LAB/cred.json" > "$LAB/import.log" 2>&1
      for w in workflows/*.json; do
        "$N8N" import:workflow --input="$w" >> "$LAB/import.log" 2>&1
        "$N8N" publish:workflow --id="$(basename "$w" .json)" >> "$LAB/import.log" 2>&1
      done
      bg main "$N8N" start
    fi
    wait_for "n8n main" http://127.0.0.1:5690/healthz/readiness
    worker 1
    worker 2 ;;
  worker) worker "$2" ;;
  stop)
    for p in main worker1 worker2 api; do
      if alive "$p"; then kill -TERM -- "-$(cat "$LAB/$p.pid")"; fi
      : > "$LAB/$p.pid"
    done
    sleep 3
    redis-cli -p 6390 shutdown 2>/dev/null || true
    "$PGBIN/pg_ctl" -D "$LAB/pg" -m fast stop >/dev/null || true
    echo stopped ;;
  status)
    for p in main worker1 worker2 api; do alive "$p" && echo "$p up" || echo "$p down"; done
    echo "jobs waiting in Redis: $(redis-cli -p 6390 llen bull:jobs:wait)" ;;
  *) sed -n 2p "$0"; exit 1 ;;
esac
