#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
project="digitwace-e2e-$(date +%s)-$$-$RANDOM"
test_pattern="${1:-}"
compose=(docker compose --env-file /dev/null --project-name "$project" -f compose.yaml -f compose.test.yaml)
label="label=com.docker.compose.project=$project"
coverage_dir=''
lifecycle_log=''

resources() {
  docker ps -aq --filter "$label"
  docker network ls -q --filter "$label"
  docker volume ls -q --filter "$label"
}

if [[ -n $(resources) ]]; then
  echo "Compose project already exists: $project" >&2
  exit 1
fi

cleanup() {
  status=$?
  trap - EXIT
  if (( status != 0 )); then
    if [[ -n "$lifecycle_log" ]]; then cat "$lifecycle_log" >&2; fi
    "${compose[@]}" ps -a >&2 || true
    "${compose[@]}" logs --no-color --tail 25 api migrate >&2 || true
  fi

  while IFS= read -r volume; do
    if [[ -n "$volume" && "$volume" != "${project}_database-data" ]]; then
      echo "Unexpected volume in $project: $volume" >&2
      exit 1
    fi
  done < <(docker volume ls -q --filter "$label")

  if ! "${compose[@]}" down --volumes --rmi local --timeout 10 || [[ -n $(resources) ]]; then
    echo "Cleanup failed for $project" >&2
    if (( status == 0 )); then status=1; fi
  else
    echo "Removed isolated E2E resources for $project"
  fi
  if [[ -n "$coverage_dir" ]]; then rm -rf -- "$coverage_dir"; fi
  if [[ -n "$lifecycle_log" ]]; then rm -f -- "$lifecycle_log"; fi
  exit "$status"
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

start_lifecycle() {
  lifecycle_log="$(mktemp)"
  "${compose[@]}" run --rm --no-deps -T verify node test/lifecycle.e2e.cjs "$1" > "$lifecycle_log" 2>&1 &
  lifecycle_pid=$!
}

wait_for_lifecycle() {
  for ((attempt=0; attempt<150; attempt++)); do
    if grep -Fxq -- "$1" "$lifecycle_log"; then return 0; fi
    if ! kill -0 "$lifecycle_pid" 2>/dev/null; then break; fi
    sleep 0.1
  done
  echo "Did not observe lifecycle checkpoint: $1" >&2
  return 1
}

finish_lifecycle() {
  wait "$lifecycle_pid"
  cat "$lifecycle_log"
  rm -f -- "$lifecycle_log"
  lifecycle_log=''
}

echo "E2E project $project"
fingerprint="$(
  {
    find src prisma test -type f -not -path 'src/generated/*' -print0 | sort -z | xargs -0 sha256sum
    sha256sum Dockerfile compose.yaml compose.test.yaml tsconfig.json prisma.config.ts \
      package.json ci/e2e.sh ../../api/gateway.js ../../package.json ../../pnpm-lock.yaml ../../pnpm-workspace.yaml
  } | sha256sum
)"
echo "Source fingerprint ${fingerprint%% *}"
"${compose[@]}" build api migrate verify
if [[ -z "$test_pattern" || "$test_pattern" == *ACC-C* ]]; then
  "${compose[@]}" up -d --wait --wait-timeout 40 database
  # Apply the previous release, seed it, then let the normal startup run the upgrade.
  "${compose[@]}" run --rm --no-deps -T migrate sh -ec '
    mv prisma/migrations/20261202000100_replayable_account_creation /tmp/
    pnpm migrate
  '
  "${compose[@]}" exec -T database psql -v ON_ERROR_STOP=1 -U digitwace -d digitwace < test/seed-legacy.sql
fi
"${compose[@]}" up -d --wait --wait-timeout 60 api
test_files=(test/payments.e2e.test.cjs)
if [[ -z "$test_pattern" || "${E2E_EXTENDED:-}" == 1 ]]; then
  "${compose[@]}" build gateway database-proxy
  "${compose[@]}" up -d --wait --wait-timeout 40 gateway
  test_files+=(test/resilience.e2e.test.cjs)
fi
services=(api database migrate)
if [[ ${#test_files[@]} == 2 ]]; then services+=(gateway database-proxy); fi
for service in "${services[@]}"; do
  container="$("${compose[@]}" ps -a -q "$service")"
  docker inspect --format '{{.Name}} {{.Image}}' "$container"
done
"${compose[@]}" logs --no-color migrate

test_status=0
"${compose[@]}" run --rm --no-deps verify node --test --test-concurrency=1 \
  --test-name-pattern="${test_pattern:-.}" "${test_files[@]}" || test_status=$?
echo "E2E verify exit status $test_status"
if (( test_status != 0 )); then exit "$test_status"; fi

if [[ -z "$test_pattern" ]]; then
  fixture="$("${compose[@]}" run --rm --no-deps -T verify node test/restart.e2e.cjs seed)"
  runtime="$("${compose[@]}" ps -q api)"
  started="$(docker inspect --format '{{.State.StartedAt}}' "$runtime")"
  "${compose[@]}" restart --timeout 10 api
  "${compose[@]}" up -d --no-deps --no-recreate --wait --wait-timeout 40 api
  restarted="$(docker inspect --format '{{.State.StartedAt}}' "$runtime")"
  if [[ "$started" == "$restarted" ]]; then
    echo "PAY-K the API process did not restart" >&2
    exit 1
  fi
  printf '%s' "$fixture" | "${compose[@]}" run --rm --no-deps -T verify node test/restart.e2e.cjs verify
  unset fixture

  start_lifecycle databaseOutage
  wait_for_lifecycle 'PAY-K3 ready for database outage'
  "${compose[@]}" stop --timeout 10 database
  wait_for_lifecycle 'PAY-K3 observed database outage'
  "${compose[@]}" up -d --no-deps --no-recreate --wait --wait-timeout 20 database
  finish_lifecycle

  mkdir -p reports
  coverage_dir="$(mktemp -d reports/.v8.XXXXXX)"
  "${compose[@]}" stop --timeout 10 api
  docker cp "$("${compose[@]}" ps -a -q api):/tmp/digitwace-coverage/." "$coverage_dir"
  tar -C "$coverage_dir" -cf - . | "${compose[@]}" run --rm --no-deps -T verify sh -ec '
    mkdir /tmp/coverage
    tar -xf - -C /tmp/coverage
    exec pnpm exec c8 report --temp-directory /tmp/coverage --reporter text \
      --include "src/**/*.ts" --exclude "src/generated/**" --exclude-after-remap \
      --check-coverage --lines 90 --functions 90 --branches 80 --statements 90
  '

  "${compose[@]}" up -d --no-deps --no-recreate --wait --wait-timeout 20 api
  start_lifecycle interruptPayment
  wait_for_lifecycle 'PAY-K2 ready for API termination'
  docker kill --signal KILL "$runtime" >/dev/null
  test "$(docker inspect --format '{{.State.ExitCode}}' "$runtime")" = 137
  "${compose[@]}" up -d --no-deps --no-recreate --wait --wait-timeout 20 api
  finish_lifecycle
fi
