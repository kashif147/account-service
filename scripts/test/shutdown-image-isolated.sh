#!/bin/sh
# Isolated shutdown test of an EXACT image (owner 2026-12-30: verify the actual container entry point and stop grace
# period before release acceptance). PREPARED ONLY: running it on the VM needs owner approval and coordination with
# the maintenance window. It changes no running container and no container setting.
#
# What it checks, with the image's OWN entrypoint and command (the thing under test):
#   - which process is PID 1 and how the command reaches node (npm -> sh -> node), from the image config and ps;
#   - that `docker stop` (SIGTERM, then SIGKILL after the grace period) reaches the service: the shutdown
#     coordinator's steps through "exit" are logged, the exit code is 0, and the elapsed time stays inside the grace
#     period (exit 137 = killed after the grace period: FAIL);
#   - the grace period used is the one the given container runs with (--expect-container: read-only inspect of its
#     StopTimeout / StopSignal), else Docker's default 10 s.
#
# Isolation (never live databases, credentials or brokers):
#   - every container is on a new docker network created with --internal: no route out, no published port;
#   - the database is a throwaway mongod replica set on that network, data on tmpfs, removed at the end;
#   - the service container gets no env_file, only the variables below (no broker URL: it starts without
#     messaging), all capabilities dropped, no-new-privileges;
#   - the run stops if the image contains any env-like file (names are printed, never contents);
#   - only "[Shutdown]" / listening lines of the service log are kept; nothing is pulled.
#
# Usage: shutdown-image-isolated.sh --image <image id> --mongo-image <local image ref> --out <evidence dir>
#                                   [--expect-container <name of the container whose stop settings apply>]
set -eu

IMAGE="" MONGO_IMAGE="" OUT="" EXPECT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --image) IMAGE="$2"; shift 2 ;;
    --mongo-image) MONGO_IMAGE="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --expect-container) EXPECT="$2"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -n "$IMAGE" ] && [ -n "$MONGO_IMAGE" ] && [ -n "$OUT" ] || { echo "missing argument (see the header)" >&2; exit 2; }
mkdir -p "$OUT"

IMAGE_ID=$(docker image inspect --format '{{.Id}}' "$IMAGE")
MONGO_ID=$(docker image inspect --format '{{.Id}}' "$MONGO_IMAGE") || { echo "mongo image not present locally; pulling it needs approval" >&2; exit 2; }
echo "image: $IMAGE_ID" | tee "$OUT/run.txt"
echo "mongo image: $MONGO_ID" | tee -a "$OUT/run.txt"
echo "image entrypoint/cmd/stopsignal: $(docker image inspect --format '{{json .Config.Entrypoint}} {{json .Config.Cmd}} {{json .Config.StopSignal}}' "$IMAGE")" | tee -a "$OUT/run.txt"
GRACE=10
if [ -n "$EXPECT" ]; then
  RUNNING=$(docker inspect --format '{{.Image}}' "$EXPECT")
  echo "container $EXPECT runs: $RUNNING" | tee -a "$OUT/run.txt"
  [ "$RUNNING" = "$IMAGE_ID" ] || { echo "REFUSED: $EXPECT does not run the image under test" >&2; exit 3; }
  T=$(docker inspect --format '{{if .Config.StopTimeout}}{{.Config.StopTimeout}}{{end}}' "$EXPECT")
  S=$(docker inspect --format '{{.Config.StopSignal}}' "$EXPECT")
  echo "container $EXPECT stop timeout: ${T:-default (10)}; stop signal: ${S:-default (SIGTERM)}" | tee -a "$OUT/run.txt"
  [ -n "$T" ] && GRACE="$T"
fi
echo "grace period under test: ${GRACE}s" | tee -a "$OUT/run.txt"
ENVFILES=$(docker run --rm --network none --entrypoint sh "$IMAGE" -c 'find /app -path /app/node_modules -prune -o \( -name ".env*" -o -name "*.env" \) -print' || true)
if [ -n "$ENVFILES" ]; then echo "REFUSED: env-like files in the image: $ENVFILES" >&2; exit 3; fi
echo "env-like files in image: none" | tee -a "$OUT/run.txt"

NET="sdtest-$(date +%s)-$$"
cleanup() {
  docker rm -f "$NET-svc" >/dev/null 2>&1 || true
  docker rm -f "$NET-mongo" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

docker network create --internal "$NET" >/dev/null
[ "$(docker network inspect --format '{{.Internal}}' "$NET")" = "true" ] || { echo "REFUSED: network is not internal" >&2; exit 3; }
echo "network: internal" | tee -a "$OUT/run.txt"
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

# the service with the image's own entrypoint and command; throwaway database only, no broker
DBURL="mongodb://$NET-mongo:27017/account-shutdown-test?replicaSet=rs0"
docker run -d --name "$NET-svc" --network "$NET" --cap-drop ALL --security-opt no-new-privileges \
  --stop-timeout "$GRACE" \
  -e NODE_ENV=production -e PORT=4000 -e LOG_ROOT=/tmp/ps-logs \
  -e "MONGODB_URI=$DBURL" -e "MONGO_URI=$DBURL" \
  "$IMAGE" >/dev/null
i=0
until docker logs "$NET-svc" 2>&1 | grep -q "API listening"; do
  i=$((i + 1)); [ $i -lt 120 ] || { echo "service did not listen" >&2; docker logs "$NET-svc" 2>&1 | grep -E "Shutdown|listening|Failed to start" | tail -5 >&2; exit 2; }; sleep 1
done
echo "processes before stop:" | tee -a "$OUT/run.txt"
docker exec "$NET-svc" ps -o pid,ppid,comm 2>/dev/null | tee -a "$OUT/run.txt" || echo "(ps not available)" | tee -a "$OUT/run.txt"

T0=$(date +%s)
docker stop --time "$GRACE" "$NET-svc" >/dev/null
T1=$(date +%s)
CODE=$(docker inspect --format '{{.State.ExitCode}}' "$NET-svc")
docker logs "$NET-svc" 2>&1 | grep -E "\[Shutdown\]|API listening" > "$OUT/service-shutdown.log" || true
STEPS=$(grep -oE "\[Shutdown\] step [a-z-]+" "$OUT/service-shutdown.log" | sed 's/.*step //' | tr '\n' ' ')
echo "stop took: $((T1 - T0))s (grace ${GRACE}s); exit code: $CODE" | tee -a "$OUT/run.txt"
echo "coordinator steps: $STEPS" | tee -a "$OUT/run.txt"
EXPECTED="stop-accepting stop-schedulers drain drained stop-relay close-broker close-database exit "
if [ "$CODE" = "0" ] && [ "$STEPS" = "$EXPECTED" ] && [ $((T1 - T0)) -lt "$GRACE" ]; then
  echo "verdict: PASS (SIGTERM reached node through the image's entry point; coordinator completed inside the grace period)" | tee -a "$OUT/run.txt"
  exit 0
fi
echo "verdict: FAIL" | tee -a "$OUT/run.txt"
exit 1
