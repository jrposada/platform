#!/usr/bin/env bash
# Tests deploy-backend.sh of the checkout it runs in: deploys to an empty
# server, failures that must leave the running version alone, an upgrade, and
# the restore steps of docs/deploy.md.
#
#   bash .github/scripts/deploy-backend.test.sh
#
# Needs Docker with privileged containers, and network access. Run it by hand
# after changing the deploy: CI only lints it. Everything runs in a
# Docker-in-Docker container, because the deploy removes and prunes images.
#
# $ in single quotes expands inside the container; check and trap call functions
# by name (SC2317 in shellcheck 0.9, which CI has; SC2329 in newer versions).
# shellcheck disable=SC2016,SC2317,SC2329
set -euo pipefail

root=$(git rev-parse --show-toplevel)
name=deploy-backend-test-$$
tmp=$(mktemp -d)
versions=(1.0.0 1.1.0 1.2.0)

cleanup() {
  docker rm -fv "$name" >/dev/null 2>&1 || true
  for v in "${versions[@]}"; do
    docker rmi "$name:$v" >/dev/null 2>&1 || true
  done
  rm -rf "$tmp"
}
trap cleanup EXIT

## ---- images ----------------------------------------------------------------

# Not the checkout itself: its ignored build output would end up in the image.
# No env file is ever copied, ignored or not: the server only gets the one below.
echo "# Building the backend images"
mkdir "$tmp/context"
(cd "$root" && git ls-files -z -co --exclude-standard -- ':(exclude,glob)**/.env*' |
  COPYFILE_DISABLE=1 tar --null -T - -cf -) | tar -xf - -C "$tmp/context"
docker build -q -t "$name:1.0.0" --build-arg APP_VERSION=1.0.0 --target production \
  -f "$tmp/context/apps/fit-log/backend/Dockerfile" "$tmp/context"

# build_with_migration <version> <migration id>, the migration's code on stdin
build_with_migration() {
  mkdir "$tmp/$1"
  cat > "$tmp/$1/index.js"
  cat > "$tmp/$1/Dockerfile" <<EOF
FROM $name:1.0.0
ENV APP_VERSION=$1
COPY index.js src/migrations/files/$2/index.ts
COPY index.js dist/migrations/files/$2/index.js
RUN node_modules/.bin/migrate manifest src/migrations/files dist/migrations/files
EOF
  docker build -q -t "$name:$1" "$tmp/$1"
}

build_with_migration 1.1.0 29990101000000-always-fails <<'EOF'
export default {
  type: 'data',
  async up() {
    throw new Error('fails on purpose');
  },
  async down() {},
};
EOF

build_with_migration 1.2.0 29990101000000-add-marker <<'EOF'
export default {
  type: 'data',
  async up({ db, session }) {
    await db.collection('deploy_test').insertOne({ _id: 'marker' }, { session });
  },
  async down({ db, session }) {
    await db.collection('deploy_test').deleteOne({ _id: 'marker' }, { session });
  },
};
EOF

## ---- server ----------------------------------------------------------------

echo "# Starting the server"
docker run -d --privileged --name "$name" docker:28-dind >/dev/null
for _ in $(seq 60); do
  docker exec "$name" docker info >/dev/null 2>&1 && break
  sleep 1
done
docker exec "$name" docker info >/dev/null
docker exec "$name" apk add -q bash coreutils

services=(mongo:9 redis:8 caddy:2)
for image in "${services[@]}"; do
  docker image inspect "$image" >/dev/null 2>&1 || docker pull -q "$image"
done
docker save "${services[@]}" "${versions[@]/#/$name:}" | docker exec -i "$name" docker load -q
for v in "${versions[@]}"; do
  docker exec "$name" docker tag "$name:$v" "ghcr.io/jrposada/fit-log-backend:$v"
done

mkdir -p "$tmp/stack/caddy"
cp "$root/infra/caddy/Caddyfile" "$tmp/stack/caddy/"
cp "$root/infra/docker-compose.prod.yml" "$tmp/stack/real.yml"
cat > "$tmp/stack/.env.prod" <<'EOF'
FITLOG_HOST=localhost
KEYCLOAK_ENDPOINT=https://localhost/auth
KEYCLOAK_INTERNAL_ENDPOINT=http://keycloak:8080/auth
KEYCLOAK_REALM=test
KEYCLOAK_ADMIN=test
KEYCLOAK_ADMIN_PASSWORD=test
KEYCLOAK_DB_PASSWORD=test
PUBLIC_FILES_BASE_URL=https://localhost/files
DATABASE_ENDPOINT=mongodb://database:27017/fit-log?replicaSet=rs0
REDIS_ENDPOINT=redis://redis:6379
DATA_DIR=/data
EOF
# The production stack without Keycloak, using the images loaded above.
cat > "$tmp/stack/override.yml" <<'EOF'
services:
  caddy:
    ports: !reset []
    pull_policy: never
    depends_on: !override [fit-log-backend]
  fit-log-backend:
    # Overridden by the missing image scenario.
    pull_policy: ${BACKEND_PULL_POLICY:-never}
    depends_on: !override
      database:
        condition: service_healthy
      redis:
        condition: service_started
  database:
    pull_policy: never
  redis:
    pull_policy: never
  keycloak: !reset null
  keycloak-db: !reset null
EOF
docker cp -q "$tmp/stack" "$name:/stack"
docker exec -w /stack "$name" sh -c '
  docker compose -f real.yml -f override.yml config --no-interpolate --no-env-resolution > docker-compose.prod.yml
  rm real.yml override.yml'

## ---- helpers ---------------------------------------------------------------

scenario=''
failed=0
dumps_before=''
output=''
code=0

# check <description> <command...>
check() {
  if "${@:2}"; then
    echo "ok - $scenario: $1"
  else
    echo "not ok - $scenario: $1"
    failed=1
  fi
}

equals() {
  [[ $1 == "$2" ]] || { echo "# expected '$2', got '$1'"; return 1; }
}

contains() { [[ $1 == *"$2"* ]]; }

# Runs a script on the server, with the functions docs/deploy.md defines.
on_server() {
  docker exec -i -w /stack "$name" bash -c '
    compose() { docker compose -f docker-compose.prod.yml --env-file .env.prod --env-file release.env "$@"; }
    migrate() { compose run --rm --no-deps fit-log-backend node_modules/.bin/migrate --dir dist/migrations/files "$@"; }
    '"$1" </dev/null
}

# deploy <version> [docker exec options...]: sets $output and $code. The script
# arrives on stdin, as in release.yml.
deploy() {
  dumps_before=$(dump_names)
  echo "# deploy $1"
  code=0
  output=$(docker exec -i "${@:2}" "$name" bash -s -- "$1" /stack \
    < "$root/.github/scripts/deploy-backend.sh" 2>&1) || code=$?
  printf '%s\n' "$output" | sed 's/^/#   /'
  echo "#   exit $code"
}

query() {
  docker exec -w /stack "$name" docker compose -f docker-compose.prod.yml \
    --env-file .env.prod --env-file release.env \
    exec -T database mongosh --quiet fit-log --eval "print($1)" </dev/null 2>/dev/null || true
}

container_id() { on_server "compose ps -q $1" 2>/dev/null || true; }
release_env() { on_server 'cat release.env' 2>/dev/null || true; }
dump_names() { on_server 'ls mongo-dumps' 2>/dev/null || true; }
dump_count() { on_server 'ls mongo-dumps 2>/dev/null | wc -l' | tr -d ' '; }

backend_version() {
  on_server 'for _ in $(seq 30); do
    compose exec -T fit-log-backend node -e "
      fetch(\"http://localhost:3100/health\").then((r) => r.json()).then((b) => console.log(b.version))
    " 2>/dev/null && exit
    sleep 2
  done' || true
}

check_no_leftovers() {
  check 'no temporary files left' \
    equals "$(on_server 'ls -d release.env.next mongo-dumps/*.partial 2>/dev/null')" ''
}

check_deletes_no_dump() {
  check 'deletes no dump' equals \
    "$(printf '%s\n' "$dumps_before" | grep -vxF -f <(dump_names))" ''
}

# add_old_dumps <count>: dumps of early 2020, older than any real one.
add_old_dumps() {
  on_server "mkdir -p mongo-dumps
    for day in \$(seq $1); do touch mongo-dumps/2020010\${day}T000000Z-before-0.9.0.archive.gz; done"
}

# The failed deploy left version 1.0.0 as it was: container $1, still serving.
check_untouched() {
  check 'the deploy fails' test "$code" -ne 0
  check 'same backend container' equals "$(container_id fit-log-backend)" "$1"
  check 'still serves 1.0.0' equals "$(backend_version)" 1.0.0
  check 'release.env still names 1.0.0' equals "$(release_env)" BACKEND_TAG=1.0.0
  check_no_leftovers
}

plan_count='db.trainingplans.countDocuments({ id: "boulder-v6-v7-12wk" })'
migration_count='db.getCollection("_migrations").countDocuments()'
marker_count='db.deploy_test.countDocuments()'

## ---- scenarios -------------------------------------------------------------

set +e

scenario='first deploy'
deploy 1.0.0
check 'the deploy succeeds' equals "$code" 0
check 'release.env names 1.0.0' equals "$(release_env)" BACKEND_TAG=1.0.0
check 'serves 1.0.0' equals "$(backend_version)" 1.0.0
check 'the plan is in the database' equals "$(query "$plan_count")" 1
check 'one migration is recorded' equals "$(query "$migration_count")" 1
check 'one dump, named after the version' equals \
  "$(on_server 'ls mongo-dumps | grep -cE "^[0-9]{8}T[0-9]{6}Z-before-1\.0\.0\.archive\.gz$"')" 1
check 'the dump is readable' on_server 'gzip -t mongo-dumps/*-before-1.0.0.archive.gz'
check 'only the deploy user can open the dumps' equals "$(on_server 'stat -c %a mongo-dumps')" 700
check_no_leftovers

backend=$(container_id fit-log-backend)
database=$(container_id database)

# With these there are more than 5 dumps: only a deploy that succeeds trims them.
add_old_dumps 6

# The release also changes Mongo, which must wait until the dump is taken.
scenario='failing migration'
on_server "sed -i 's/--bind_ip_all/--bind_ip_all --quiet/' docker-compose.prod.yml"
deploy 1.1.0
check_untouched "$backend"
check 'names the migration' contains "$output" 'Migration 29990101000000-always-fails failed'
check 'still one migration recorded' equals "$(query "$migration_count")" 1
check 'a new dump' equals "$(dump_count)" 8
check_deletes_no_dump
check 'Mongo is not recreated' equals "$(container_id database)" "$database"
check 'BACKEND_TAG selects the failed version' contains \
  "$(on_server 'export BACKEND_TAG=1.1.0; migrate status 2>&1 | grep always-fails')" pending

scenario='missing image'
deploy 0.0.0-missing -e BACKEND_PULL_POLICY=always
check_untouched "$backend"
check 'no new dump' equals "$(dump_count)" 8
check_deletes_no_dump

scenario='failing dump'
on_server 'compose exec -T database sh -c "
  printf \"#!/bin/sh\necho partial\nexit 1\n\" > /usr/local/bin/mongodump
  chmod +x /usr/local/bin/mongodump"'
deploy 1.2.0
check_untouched "$backend"
check 'no new dump' equals "$(dump_count)" 8
check_deletes_no_dump
check 'nothing is migrated' equals "$(query "$marker_count")" 0
on_server 'compose exec -T database rm -f /usr/local/bin/mongodump'

scenario='upgrade'
on_server 'compose stop database 2>/dev/null
  mkdir -p mongo-dumps
  touch release.env.next mongo-dumps/stale.partial'
deploy 1.2.0
check 'the deploy succeeds' equals "$code" 0
check 'release.env names 1.2.0' equals "$(release_env)" BACKEND_TAG=1.2.0
check 'serves 1.2.0' equals "$(backend_version)" 1.2.0
check 'the new migration is applied' equals "$(query "$marker_count")" 1
check 'keeps the newest 5 dumps' equals \
  "$(dump_names | sed -E 's/^(2020[0-9]{4}).*/\1/; s/^.*-before-(.*)\.archive\.gz$/\1/' | tr '\n' ' ')" \
  '20200105 20200106 1.0.0 1.1.0 1.2.0 '
check_no_leftovers

# The commands of "Restore a dump" in docs/deploy.md: keep them the same.
scenario='restore'
restored=$(on_server '
  dump=$(ls mongo-dumps/*-before-1.2.0.archive.gz)
  gzip -t "$dump" || exit
  compose stop fit-log-backend
  mongo() { compose exec -T database mongosh --quiet --eval "$1" </dev/null; }
  list_databases() { mongo "db.adminCommand({ listDatabases: 1, nameOnly: true }).databases.forEach((d) => print(d.name))"; }
  name=$(list_databases | grep -vxE "admin|config|local")
  echo "before the drop: $name."
  mongo "db.getSiblingDB(\"$name\").dropDatabase()"
  echo "after the drop: $(list_databases | grep -vxE "admin|config|local")."
  compose exec -T database mongorestore --archive --gzip --oplogReplay --drop < "$dump"
  echo "mongorestore exit $?"' 2>&1)
printf '%s\n' "$restored" | sed 's/^/#   /'
check 'lists the database before the drop' contains "$restored" 'before the drop: fit-log.'
check 'no longer lists it after the drop' contains "$restored" 'after the drop: .'
check 'mongorestore succeeds' contains "$restored" 'mongorestore exit 0'
check 'the later migration is undone' equals "$(query "$marker_count")" 0
check 'the plan is still there' equals "$(query "$plan_count")" 1
check 'one migration is recorded' equals "$(query "$migration_count")" 1
# A folder, which the cleanup can't remove.
undeletable=mongo-dumps/20190101T000000Z-before-0.8.0.archive.gz
on_server "mkdir $undeletable"
deploy 1.0.0
check 'the older version deploys' equals "$code" 0
check 'serves 1.0.0' equals "$(backend_version)" 1.0.0
check 'a dump that cannot be deleted is a warning' contains "$output" 'Could not remove old dumps.'
on_server "rmdir $undeletable"

# Fails at the very end, after the dump and the migrations.
scenario='failing start'
add_old_dumps 3
on_server "sed -i 's/image: redis:8/image: redis:missing/' docker-compose.prod.yml"
deploy 1.0.0
check 'the deploy fails' test "$code" -ne 0
check_deletes_no_dump
on_server "sed -i 's/image: redis:missing/image: redis:8/' docker-compose.prod.yml"
# The commands of "The dump failed" in docs/deploy.md: keep them the same.
on_server 'export BACKEND_TAG=1.2.0
  compose up -d --no-deps fit-log-backend' 2>/dev/null
check 'another version can be started by hand' equals "$(backend_version)" 1.2.0

# As when the runner loses its connection: the first script lives on, and
# someone starts another deploy.
scenario='overlap'
on_server 'compose exec -T database sh -c "
  printf \"#!/bin/sh\nsleep 15\nexec /usr/bin/mongodump --oplog --archive --gzip\n\" > /usr/local/bin/mongodump
  chmod +x /usr/local/bin/mongodump"'
(
  deploy 1.0.0
  exit "$code"
) > "$tmp/first.log" &
first=$!
on_server 'for _ in $(seq 60); do ls mongo-dumps/*.partial >/dev/null 2>&1 && exit; sleep 0.5; done; exit 1'
check 'the first deploy is taking its dump' equals "$?" 0
deploy 1.2.0
check 'the second deploy is refused' test "$code" -ne 0
check 'says why' contains "$output" 'Another deploy is still running'
check 'leaves the files of the first alone' equals \
  "$(on_server 'cat release.env.next; ls mongo-dumps/*.partial | wc -l' 2>&1 | tr -d ' ')" $'BACKEND_TAG=1.0.0\n1'
wait "$first"
check 'the first deploy succeeds' equals "$?" 0
cat "$tmp/first.log"
check 'serves the version of the first' equals "$(backend_version)" 1.0.0
check 'release.env names it' equals "$(release_env)" BACKEND_TAG=1.0.0
on_server 'compose exec -T database rm -f /usr/local/bin/mongodump'

# An image that starts but reports another version. Tagged only now: with a
# fourth version, the image cleanup would have removed one of the others.
scenario='unhealthy'
add_old_dumps 3
docker exec "$name" docker tag "$name:1.0.0" ghcr.io/jrposada/fit-log-backend:1.3.0
deploy 1.3.0 -e HEALTH_TIMEOUT=10
check 'the script leaves the verdict to the workflow' equals "$code" 0
check 'warns' contains "$output" 'did not report version 1.3.0'
check_deletes_no_dump

exit "$failed"
