#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
project="digitwace-ha-$$-$RANDOM"
compose=(docker compose --env-file /dev/null -p "$project" -f compose.yaml -f compose.test.yaml -f compose.ha-test.yaml)
previous=$(mktemp -d)
cleanup() {
  docker rm -f "$project-legacy" >/dev/null 2>&1 || true
  docker image rm "$project-legacy" >/dev/null 2>&1 || true
  rm -rf -- "$previous"
  "${compose[@]}" down -v --rmi local --timeout 3
}
trap cleanup EXIT
echo "$project"
sql() { "${compose[@]}" exec -T "$1" psql -U digitwace -d digitwace -Atqc "$2"; }
probe() { "${compose[@]}" run --rm -T --no-deps verify node test/ha.e2e.cjs "$@"; }
"${compose[@]}" build api verify standby-api restored-api migrate
"${compose[@]}" up -d --wait --wait-timeout 90 api
"${compose[@]}" exec -T database sh -ec 'echo "host replication digitwace samenet scram-sha-256" >> "$PGDATA/pg_hba.conf"'
sql database 'SELECT pg_reload_conf()'
"${compose[@]}" up -d --no-deps standby standby-api
wait_streaming() {
  local node=$1 predicate=$2
  for ((i=0; i<60; i++)); do
    if [[ $(sql "$node" "SELECT count(*) FROM pg_stat_replication WHERE application_name='wallet_standby' AND state='streaming' AND replay_lsn IS NOT NULL AND $predicate") == 1 ]]; then return; fi
    sleep 1
  done
  echo "Replication unavailable on $node" >&2
  return 1
}
wait_streaming database true
sql database "ALTER SYSTEM SET synchronous_standby_names = 'FIRST 1 (wallet_standby)'"
sql database 'SELECT pg_reload_conf()'
wait_streaming database "sync_state='sync'"
test "$(sql database 'SHOW synchronous_commit')" = remote_apply
# Exercise the actual release whose legacy POST ignored client-provided credentials.
git -C ../.. archive 5330f6ba5eb573ce282cc8d75f58df3c47fd6c30 | tar -x -C "$previous"
docker build --target runtime -t "$project-legacy" -f "$previous/apps/api/Dockerfile" "$previous"
docker run -d --name "$project-legacy" --network "${project}_default" --network-alias legacy \
  -e DATABASE_URL=postgresql://digitwace:digitwace-local@database:5432/digitwace "$project-legacy"
for ((i=0; i<30; i++)); do
  if docker exec "$project-legacy" node -e "fetch('http://localhost:3000/health/ready').then(r=>process.exit(r.ok?0:1))" 2>/dev/null; then break; fi
  sleep 1
done
probe mixed
fixture=$(probe seed)
sql standby 'SELECT pg_wal_replay_pause()'
# A second transaction may be locally visible before its synchronous acknowledgement.
probe partition "$fixture" &
pending=$!
for ((i=0; i<40; i++)); do
  waits=$(sql database "SELECT count(*) FROM pg_stat_activity WHERE wait_event='SyncRep'")
  if [[ $waits != 0 ]]; then break; fi
  sleep 0.1
done
test "$waits" != 0
kill -0 "$pending"
probe stale "$fixture"
sql standby 'SELECT pg_wal_replay_resume()'
wait "$pending"
"${compose[@]}" exec -T database pg_dump -U digitwace -Fc digitwace > "$previous/backup.dump"
# Remove the old writer from the service network before stopping it. The network
# exclusion survives a restart and must only be lifted after a controlled rejoin.
old_primary=$("${compose[@]}" ps -q database)
docker network disconnect "${project}_default" "$old_primary"
"${compose[@]}" kill -s KILL database
test "$(docker inspect -f '{{.State.Running}}' "$("${compose[@]}" ps -aq database)")" = false
sql standby 'SELECT pg_promote(true, 30)' | grep -qx t
probe degraded "$fixture"
"${compose[@]}" up -d --no-deps replacement
wait_streaming standby "sync_state='sync'"
test "$(sql standby 'SHOW synchronous_commit')" = remote_apply
docker start "$old_primary"
test "$(docker inspect -f '{{len .NetworkSettings.Networks}}' "$old_primary")" = 0
probe isolated "$fixture"
probe promoted "$fixture"
"${compose[@]}" stop --timeout 5 standby replacement
"${compose[@]}" up -d --wait --wait-timeout 40 restored
"${compose[@]}" exec -T restored pg_restore -U digitwace --exit-on-error -d digitwace < "$previous/backup.dump"
"${compose[@]}" up -d --no-deps --wait --wait-timeout 40 restored-api
probe restored "$fixture"
echo 'Verified restore of confirmed payments and replay keys on an independent database.'
echo 'Verified mixed versions, paused replication, fencing, promotion and restored redundancy.'
