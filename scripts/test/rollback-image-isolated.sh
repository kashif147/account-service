#!/bin/sh
# Isolated rollback test against the EXACT deployed rollback image (owner 2026-12-30, before financial release
# acceptance). PREPARED ONLY: running it needs owner approval and coordination with the maintenance window.
#
# What it runs: src/tests/batchRollbackCompat.test.mjs of a candidate source tree (the change being released),
# with the rollback probe executed by the image's own /app (its source, verified file by file against the
# rollback commit's tree listing, and its own node_modules and node runtime).
#
# Isolation (never live databases, credentials or brokers):
#   - every container is on a new docker network created with --internal: no route out of it, no published port;
#   - the database is a throwaway mongod replica set on that network, data on tmpfs, removed at the end;
#   - the test container gets no env_file, only the variables set below, all capabilities dropped,
#     no-new-privileges; the image is never started with its own entrypoint or configuration;
#   - the run stops if the image contains any env-like file (names are printed, never contents);
#   - nothing is pulled: the mongo image must already be present (pulling one is a separate approval).
#
# Usage (on a docker host, as an operator):
#   rollback-image-isolated.sh --image <image id> --mongo-image <local image ref> \
#     --candidate <dir: git archive of the candidate commit> --manifest <file: git ls-tree -r <rollback commit>> \
#     --out <evidence dir> [--expect-container <name of the container that must run this image>]
#
# Prepare the inputs on a checkout:  git archive <candidate sha> | tar -x -C <dir>
#                                    git ls-tree -r 1dcceb0 > rollback-tree.manifest
set -eu

IMAGE="" MONGO_IMAGE="" CANDIDATE="" MANIFEST="" OUT="" EXPECT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --image) IMAGE="$2"; shift 2 ;;
    --mongo-image) MONGO_IMAGE="$2"; shift 2 ;;
    --candidate) CANDIDATE="$2"; shift 2 ;;
    --manifest) MANIFEST="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --expect-container) EXPECT="$2"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -n "$IMAGE" ] && [ -n "$MONGO_IMAGE" ] && [ -n "$CANDIDATE" ] && [ -n "$MANIFEST" ] && [ -n "$OUT" ] || { echo "missing argument (see the header)" >&2; exit 2; }
[ -f "$CANDIDATE/src/tests/batchRollbackCompat.test.mjs" ] || { echo "candidate has no batchRollbackCompat.test.mjs" >&2; exit 2; }
[ -f "$MANIFEST" ] || { echo "manifest not found" >&2; exit 2; }
mkdir -p "$OUT"

# 0. what exactly is tested (ids only; never the image's environment)
IMAGE_ID=$(docker image inspect --format '{{.Id}}' "$IMAGE")
MONGO_ID=$(docker image inspect --format '{{.Id}}' "$MONGO_IMAGE") || { echo "mongo image not present locally; pulling it needs approval" >&2; exit 2; }
echo "image: $IMAGE_ID" | tee "$OUT/run.txt"
echo "mongo image: $MONGO_ID" | tee -a "$OUT/run.txt"
if [ -n "$EXPECT" ]; then
  RUNNING=$(docker inspect --format '{{.Image}}' "$EXPECT")
  echo "container $EXPECT runs: $RUNNING" | tee -a "$OUT/run.txt"
  [ "$RUNNING" = "$IMAGE_ID" ] || { echo "REFUSED: $EXPECT does not run the image under test" >&2; exit 3; }
fi
# env-like files in the image (names only): .dockerignore excludes them; their presence stops the run
ENVFILES=$(docker run --rm --network none --entrypoint sh "$IMAGE" -c 'find /app -path /app/node_modules -prune -o \( -name ".env*" -o -name "*.env" \) -print' || true)
if [ -n "$ENVFILES" ]; then echo "REFUSED: env-like files in the image: $ENVFILES" >&2; exit 3; fi
echo "env-like files in image: none" | tee -a "$OUT/run.txt"

NET="rbtest-$(date +%s)-$$"
cleanup() {
  docker rm -f "$NET-mongo" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

# 1. internal network: verified before anything joins it
docker network create --internal "$NET" >/dev/null
[ "$(docker network inspect --format '{{.Internal}}' "$NET")" = "true" ] || { echo "REFUSED: network is not internal" >&2; exit 3; }
echo "network: internal" | tee -a "$OUT/run.txt"

# 2. throwaway replica set (tmpfs data, no published port)
docker run -d --name "$NET-mongo" --network "$NET" --tmpfs /data/db "$MONGO_IMAGE" --replSet rs0 --bind_ip_all >/dev/null
i=0
until docker exec "$NET-mongo" mongosh --quiet --eval 'db.adminCommand({ping:1}).ok' >/dev/null 2>&1; do
  i=$((i + 1)); [ $i -lt 60 ] || { echo "mongod did not start" >&2; exit 2; }; sleep 1
done
docker exec "$NET-mongo" mongosh --quiet --eval "rs.initiate({_id:'rs0',members:[{_id:0,host:'$NET-mongo:27017'}]})" >/dev/null
i=0
until [ "$(docker exec "$NET-mongo" mongosh --quiet --eval 'db.hello().isWritablePrimary')" = "true" ]; do
  i=$((i + 1)); [ $i -lt 60 ] || { echo "replica set not ready" >&2; exit 2; }; sleep 1
done

# 3. the test, inside the image: the candidate's tests, the image's /app as the rollback code. The candidate
#    uses the image's node_modules, so its package files must equal the image's (checked first).
set +e
docker run --rm --name "$NET-runner" --network "$NET" --cap-drop ALL --security-opt no-new-privileges \
  -v "$CANDIDATE:/candidate-src:ro" -v "$MANIFEST:/rb/manifest.txt:ro" \
  -e NODE_ENV=test -e ROLLBACK_SRC_DIR=/app -e ROLLBACK_TREE_MANIFEST=/rb/manifest.txt \
  -e "ROLLBACK_IMAGE_TEST_DB_URL=mongodb://$NET-mongo:27017/?replicaSet=rs0" \
  --entrypoint sh "$IMAGE" -c '
    cmp -s /candidate-src/package.json /app/package.json && cmp -s /candidate-src/package-lock.json /app/package-lock.json \
      || { echo "REFUSED: candidate package files differ from the image (node_modules would not match)"; exit 3; }
    cp -r /candidate-src /candidate && ln -s /app/node_modules /candidate/node_modules && cd /candidate \
      && node --version && node scripts/test-node-complete.mjs src/tests/batchRollbackCompat.test.mjs' > "$OUT/test.log" 2>&1
STATUS=$?
set -e
grep -E "^(pass [0-9]+|verdict)|REFUSED|^v[0-9]+\." "$OUT/test.log" | tee -a "$OUT/run.txt"
echo "exit: $STATUS" | tee -a "$OUT/run.txt"
exit $STATUS
