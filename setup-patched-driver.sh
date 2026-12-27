#!/usr/bin/env bash
# Creates the patched cassandra-driver used by `DRIVER=patched npx tsx test.ts`:
# clones apache/cassandra-nodejs-driver at v4.10.0 into vendor/, applies patches/*.patch on branch
# fix/control-connection-reconnect and installs the runtime dependencies.
#
# Safe to re-run: an existing clone that already has the branch is left as is.
# --force deletes the clone and starts again.
set -euo pipefail

cd "$(dirname "$0")"
REPO_URL=${DRIVER_REPO_URL:-https://github.com/apache/cassandra-nodejs-driver.git}
TAG=v4.10.0
BRANCH=fix/control-connection-reconnect
DIR=vendor/cassandra-nodejs-driver
PATCHES=$PWD/patches

if [[ ${1:-} == --force ]]; then
  rm -rf "$DIR"
fi

if [[ ! -d $DIR/.git ]]; then
  git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$TAG" "$REPO_URL" "$DIR"
fi

cd "$DIR"
if git rev-parse --verify --quiet "refs/heads/$BRANCH" >/dev/null; then
  git switch --quiet "$BRANCH"
  echo "Branch $BRANCH already exists; not re-applying patches (use --force to start again)."
else
  git switch --quiet -c "$BRANCH" "$TAG"
  # git am needs an identity for the committer; use a local one if none is configured.
  ident=()
  git config user.name >/dev/null || ident+=(-c user.name=test)
  git config user.email >/dev/null || ident+=(-c user.email=test@localhost)
  git "${ident[@]}" am --quiet "$PATCHES"/*.patch
fi

if [[ ! -d node_modules/long || ! -d node_modules/adm-zip ]]; then
  npm install --omit=dev --ignore-scripts --no-audit --no-fund --silent
fi

echo "Patched driver ready in $PWD:"
git --no-pager log --oneline "$TAG..HEAD"
