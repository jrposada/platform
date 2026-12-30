# Deploying a new version

Feature PRs are squash-merged into `beta`, which publishes prereleases without deploying. Merging `beta` into `main` releases and deploys to production.

Only the backend is released, as GitHub Release and git tag `fit-log-backend@X.Y.Z` (`fit-log-backend@X.Y.Z-beta.N` on `beta`). multi-semantic-release decides by commit type and path:

- Commits under `apps/fit-log/backend` release by type: `feat` → minor, `fix` → patch, a breaking change → major. `docs`, `chore`, `ci` and the like release nothing.
- Any commit that touches `apps/fit-log/shared`, `infra`, the backend's packages under `packages/` (listed in `.multi-releaserc.json`), `.github/scripts/deploy-backend.sh` or `pnpm-workspace.yaml`, **whatever its type** (`chore` and `docs` included), releases a backend **patch**. A `feat` touching only shared is a patch too. A `pnpm-lock.yaml` change does the same, but only when it changes the backend's production dependencies.
- Commits that touch only other paths release nothing.

## 1. Before you start

Merging to `main` deploys immediately; there is no approval step. The deploy dumps Mongo and applies pending [migrations](#migrations) before it replaces the backend, so a slow migration makes it that much longer. If the release needs any of these, do them first:

- New or changed variables: edit `/opt/fit-log/backend/.env.prod` on the server ([variables](infrastructure.md#environment-variables)).
- Realm changes: make them in the admin console. Don't reset Keycloak's database yet: until the deploy, the server still has the old export file ([change the realm](infrastructure.md#change-the-realm)).
- A new Mongo or Redis major: take a snapshot ([runbook](infrastructure.md#upgrade-mongo-or-redis)).

## 2. Deploy

1. Check that `beta` has a change that releases the backend, by the rules above.

   ```bash
   git fetch origin
   git log --oneline origin/main..origin/beta
   ```

2. Open the release PR. Keep this title: multi-semantic-release reads it too, so a `feat` or `fix` title would count towards the version.

   ```bash
   gh pr create --base main --head beta --title 'chore: release' --body ''
   ```

3. Merge it with a merge commit. Never squash: the title alone would then decide the version.

   ```bash
   gh pr merge <number> --merge
   ```

## 3. Check it worked

```bash
gh run list --workflow release.yml --branch main --limit 1   # completed, success
gh release view                                              # the new fit-log-backend@X.Y.Z
curl https://api.jrposada.dev/health                         # {"status":"ok","version":"X.Y.Z"}
```

`/health` reports the running version; the Release run's Health check already requires it to match. If the run is green but skipped its `image` and `deploy` jobs, nothing was released and the old version is still running.

To check login and the API too, see [detailed checks](infrastructure.md#detailed-checks).

## 4. If it fails, roll back or redeploy

- **The `deploy` job failed:** the release and its image exist. Fix forward with a new `fix`, or roll back. If the pull, the dump or a migration failed, the old version is still running and `release.env` still names it:
  - A failed `data` migration changed nothing. Migrations that the same deploy applied before it stay applied.
  - A failed `schema` migration may be half done. Deploy a fix, which runs it again, or [revert it](#revert-migrations).
  - If another deploy is still running on the server, for example because its job lost the connection, wait for it to end and re-run the job.
  - If another runner holds the migration lock, for example after a crash, wait until the expiry in the error (at most 5 minutes) and re-run the job.
- **The dump failed:** every deploy needs one, a rollback included (only versions from before the dumps existed deploy without). If the disk is full, check it on the server with `df -h /` and `docker system df`. Free space with `docker image prune -a`, which removes images no container uses (a deploy pulls what it needs again), or by deleting old dumps by hand. Keep the dump you would [restore](#restore-a-dump) to go back to the last release that worked. Then re-run the job.

  If the running version is broken and can't wait for that, start an older one by hand, with the functions from [Migrations](#migrations):

  ```bash
  export BACKEND_TAG=<older version>
  compose up -d --no-deps fit-log-backend
  unset BACKEND_TAG
  ```

  This takes no dump and touches no migration. `release.env` still names the other version, and any later `compose up` brings it back, so deploy the older version properly once dumps work.
- **The `image` job failed:** there is no image to deploy yet. Use **Re-run failed jobs** on that run.
- **Roll back, redeploy, or deploy a prerelease:** run **Release** by hand with an existing version, without the `fit-log-backend@` prefix (e.g. `1.2.0` or `1.3.0-beta.1`). It checks out tag `fit-log-backend@<version>`, so only those tags can be deployed: the two continuity tags from the [switch to per-app tags](infrastructure.md#switch-to-per-app-release-tags-one-time) (`0.1.0`, `0.1.1-beta.1`) and every later release. Older `vX.Y.Z` releases can't.

  ```bash
  gh release list
  gh run list --workflow release.yml   # a release still queued would deploy over a rollback
  gh workflow run release.yml --ref main -f version=<version>
  ```

  A rollback does not restore data or `.env.prod`, and it never reverts migrations: if they must go too, [revert them](#revert-migrations) first. Prerelease numbers can lag behind: `0.1.1-beta.2` may be newer than `0.1.1`.

## 5. Hotfix

For a fix that can't wait for what is on `beta`. This is the only time anything goes from `main` to `beta`.

1. Branch from `main` and commit the fix.

   ```bash
   git fetch origin
   git switch --no-track -c fix/<name> origin/main
   ```

2. Open a `fix` PR into `main` and squash-merge it. This deploys immediately.

   ```bash
   git push -u origin fix/<name>
   gh pr create --base main --title 'fix: <description>' --body ''
   gh pr merge <number> --squash
   ```

3. [Check it worked](#3-check-it-worked).
4. Merge `main` into `beta`, which otherwise lacks the fix. Use a `chore/` branch: the commit hook rejects commits on `beta` if you have conflicts to resolve.

   ```bash
   git fetch origin
   git switch --no-track -c chore/merge-<name> origin/beta
   git merge origin/main
   git push origin HEAD:beta
   ```

## Migrations

Every deploy applies the pending migrations as one batch. Reverting is always manual. On the server, the commands below need these two functions:

```bash
cd /opt/fit-log/backend
compose() { docker compose -f docker-compose.prod.yml --env-file .env.prod --env-file release.env "$@"; }
migrate() { compose run --rm --no-deps fit-log-backend node_modules/.bin/migrate --dir dist/migrations/files "$@"; }
```

`migrate status` changes nothing and lists every migration as `applied`, `pending`, `applying` (a `schema` migration that didn't finish) or `reverting` (a revert that didn't finish). It also marks the ones whose files `changed` since, and the ones `not on disk` in this version.

### Revert migrations

1. Revert **before** redeploying the older version, which doesn't have the migrations' files.

   ```bash
   migrate rollback         # prints what it would revert: the last batch, normally the last deploy
   ```

   Check that the migrations it lists belong to the release you are undoing. If that release applied none, for example because its first migration failed, the last batch is an earlier release's, which the running version may need: there is nothing to revert, so stop here. `migrate status` shows each migration's batch and date.

   ```bash
   migrate rollback --yes   # reverts them
   ```

   `migrate down --yes` reverts only the last applied migration.

2. Redeploy the older version ([step 4](#4-if-it-fails-roll-back-or-redeploy)). Redeploying the same version applies the migrations again.

- **After a failed deploy**, `release.env` names the old version, which can't revert the new migrations. Run `export BACKEND_TAG=<failed version>` first, which overrides it, and `unset BACKEND_TAG` afterwards.
- **The training plan** (`20261227120000-add-boulder-v6-v7-plan`): run `compose stop fit-log-backend` first, because an enrollment in progress can slip past its check. It refuses to revert while any user is enrolled.
- **If a revert is refused**, that migration stays as it was. If it fails for another reason, a `schema` migration stays `reverting` and blocks the next deploy until `migrate down --yes` or `migrate rollback --yes` finishes it.

### Restore a dump

The last resort: it loses everything written since the dump, by every user. A dump holds all of Mongo's databases, and restoring replaces them all.

1. Pick the dump and stop the backend. To go back to a release, take the **last dump from when the database had none of the newer migrations**, not even a half-finished one. Go by what happened, not by the version in the name. For example, to go back to `1.0.0`:

   | What happened after `1.0.0` | Restore |
   | --- | --- |
   | `1.1.0` applied a migration and failed, then its fix `1.1.1` was deployed | `before-1.1.0`: the `1.1.1` dump already has that migration |
   | The same, but `1.0.0` was redeployed in between without reverting | `before-1.1.0`: redeploying leaves the migration in the database |
   | `1.1.0` was deployed, all its migrations were reverted, `1.0.0` was redeployed, and later `1.2.0` was deployed | `before-1.2.0`: an older dump would lose what users wrote in between |

   Each deploy takes its dump just before it migrates, and its log (`gh run list --workflow release.yml`, then `gh run view <id> --log`) has an `Applying <migration>` line for every migration it started.

   ```bash
   ls -l mongo-dumps                # <UTC date>-before-<version>.archive.gz
   dump=mongo-dumps/<file>
   gzip -t "$dump"                  # must print nothing
   compose stop fit-log-backend
   ```

2. Drop the backend's database. Its name comes from `DATABASE_ENDPOINT` on the server. Dropping a name that doesn't exist reports success too, so check the list again afterwards.

   ```bash
   mongo() { compose exec -T database mongosh --quiet --eval "$1" </dev/null; }
   list_databases() { mongo 'db.adminCommand({ listDatabases: 1, nameOnly: true }).databases.forEach((d) => print(d.name))'; }
   list_databases                   # the backend's is the one that isn't admin, config or local
   name=<database>
   mongo "db.getSiblingDB('$name').dropDatabase()"
   list_databases                   # must no longer list it: if it does, stop here
   ```

   Don't skip this. The restore replaces only the collections that are in the dump: a newer one would survive, and a newer `_migrations` would claim migrations whose data is gone.

3. Restore.

   ```bash
   compose exec -T database mongorestore --archive --gzip --oplogReplay --drop < "$dump"
   ```

4. Deploy the version to run ([step 4](#4-if-it-fails-roll-back-or-redeploy)): the one that ran before the dump's `<version>`, or a fixed one. Deploying `<version>` itself applies its migrations again.

### Write a migration

Add a folder `apps/fit-log/backend/src/migrations/files/<YYYYMMDDHHmmss>-<kebab-name>/`, whose `index.ts` default-exports `defineMigration({ type, up, down })`. `20261227120000-add-boulder-v6-v7-plan` is an example. It may import only `@jrposada/server-migrations/migration`, the driver's types and its own folder.

| | `data` | `schema` |
| --- | --- | --- |
| For | Adding, changing or removing documents without changing their shape | Adding an entity (collection, indexes) or changing its shape (fields, indexes) |
| Runs in | One transaction: a failure changes nothing | No transaction: a failure may leave it half done |
| You must | Pass `session` to every operation, and finish within 60 seconds: split larger changes | Make `up` and `down` safe to run again from any partial state |

- A change that needs both types is two migrations.
- The old backend serves while a migration runs, so it must work with both versions: add first, remove in a later release. Renaming a field takes two releases.
- A new entity comes with a `schema` migration that creates its collection and the indexes its Mongoose model declares.
- `up` and `down` touch only the database: they may run more than once.
- `up` may return a small serializable `state`, which `down` receives. In a `schema` migration it must not depend on what that attempt found or changed, such as "I created the collection": an earlier attempt that failed may have done it.
- `down` is required. To refuse, throw `RevertRefusedError` before writing anything: when the migration can't be reverted, or when a `schema` one would drop a non-empty collection.
- Never edit an applied migration, not even its formatting: the next `up` would refuse to run. Write a new one.

Add a spec next to it, and try it on the dev database from `apps/fit-log/backend`: `pnpm migrate up`, `pnpm migrate down --yes`, `pnpm migrate up`.

After changing `deploy-backend.sh`, run `bash .github/scripts/deploy-backend.test.sh` (it needs Docker): CI only lints it.

## Not covered by a deploy

The mobile app. See [mobile app build](infrastructure.md#mobile-app-build).

## See also

- [Server setup](server-setup.md): one-time setup of a new server.
- [Infrastructure](infrastructure.md): what runs where, variables, backups and runbooks.
