#!/usr/bin/env bash
# Runs on the VPS, piped over ssh by .github/workflows/release.yml:
#
#   ssh vps "bash -s -- <version>" < .github/scripts/deploy-backend.sh
#
# Dumps Mongo and applies pending migrations before it replaces the backend.
#
# Expects the deploy files already copied into <dir>, next to a hand-made
# .env.prod. Usage: deploy-backend.sh <version> [dir]
set -euo pipefail

version=${1:-}
dir=${2:-/opt/fit-log/backend}

if [[ ! $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
  echo "Invalid version '$version': expected X.Y.Z or X.Y.Z-beta.N." >&2
  exit 1
fi

cd "$dir"

# One deploy at a time. release.yml queues its jobs, but a script whose runner
# lost the connection lives on. The lock ends with the script and the commands
# it started.
exec 9> .deploy.lock
if ! flock -n 9; then
  echo "Another deploy is still running in $dir: wait for it to end, then try again." >&2
  exit 1
fi

if [[ ! -f .env.prod ]]; then
  echo ".env.prod is missing in $dir: create it as in docs/server-setup.md step 4." >&2
  exit 1
fi

compose_with() {
  docker compose -f docker-compose.prod.yml --env-file .env.prod --env-file "$1" "${@:2}"
}

# release.env keeps naming the running version until the new one is ready to
# start: a failure before that leaves the old backend as it was.
next=release.env.next
dumps=mongo-dumps
trap 'rm -f "$next" "$dumps"/*.partial' EXIT
printf 'BACKEND_TAG=%s\n' "$version" > "$next"

compose_with "$next" pull

# --no-recreate: a release that also changes Mongo must be dumped before the
# new Mongo opens the data.
compose_with "$next" up -d --wait --wait-timeout 120 --no-recreate database

# exec and run read </dev/null throughout: this script itself arrives on stdin,
# and they would swallow the rest of it.
install -d -m 700 "$dumps"
rm -f "$dumps"/*.partial
dump="$dumps/$(date -u +%Y%m%dT%H%M%SZ)-before-$version.archive.gz"
compose_with "$next" exec -T database mongodump --oplog --archive --gzip </dev/null > "$dump.partial"
mv "$dump.partial" "$dump"

compose_with "$next" run --rm --no-deps -T fit-log-backend node_modules/.bin/migrate --dir dist/migrations/files up </dev/null

mv "$next" release.env
compose_with release.env up -d --remove-orphans

# The Caddyfile is a single-file bind mount: the copy step replaces the file,
# so a running container can still see the old one.
if ! compose_with release.env exec -T caddy cat /etc/caddy/Caddyfile </dev/null | cmp -s - caddy/Caddyfile; then
  compose_with release.env up -d --force-recreate --no-deps caddy
fi

# Keep the deployed version and the 2 newest others. By creation date, not
# semver: after a rollback the deployed version is an old one. Cleanup never
# fails the deploy.
image=ghcr.io/jrposada/fit-log-backend
mapfile -t old < <(
  TZ=UTC docker image ls "$image" --format '{{.CreatedAt}}|{{.Tag}}' | sort -r |
    awk -F'|' -v keep="$version" '$2 != keep && $2 ~ /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/ && ++n > 2 { print $2 }'
)
for tag in "${old[@]}"; do
  docker rmi "$image:$tag" || echo "Could not remove $image:$tag." >&2
done
docker image prune -f || echo "Could not prune dangling images." >&2

is_healthy() {
  compose_with release.env exec -T fit-log-backend node -e '
    fetch("http://localhost:3100/health", { signal: AbortSignal.timeout(5000) })
      .then((response) => response.json())
      .then(({ version }) => process.exit(version === process.argv[1] ? 0 : 1))
      .catch(() => process.exit(1));
  ' "$version" </dev/null >/dev/null 2>&1
}

# Dumps are deleted last, and only once the new version is healthy: a failed
# deploy must not delete the dump taken before its first attempt. An unhealthy
# one doesn't fail here: release.yml's health check decides that.
timeout=${HEALTH_TIMEOUT:-120}
deadline=$((SECONDS + timeout))
until is_healthy; do
  if ((SECONDS >= deadline)); then
    echo "The backend did not report version $version within $timeout seconds: keeping every dump." >&2
    exit 0
  fi
  sleep 2
done

# Keep the newest 5: the names start with the date.
find "$dumps" -name '*.archive.gz' | sort -r | tail -n +6 | xargs -r rm -f -- ||
  echo "Could not remove old dumps." >&2
