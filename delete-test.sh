#!/usr/bin/env bash
# Exercise the new delete surface end-to-end:
#   1. deploy a throwaway app  2. delete a build's artifacts  3. delete a build
#   4. cascade-delete the whole app  5. verify nothing is left in KeyDB
set -uo pipefail
API=https://api.spinforge.dev
BUILD=https://build.spinforge.dev
CID=partner_prt_17f3102d4d8eb211_localhost
DOMAIN="del-$(date +%s).spinforge.dev"
jqpy() { python3 -c "import sys,json;d=json.load(sys.stdin);print($1)" 2>/dev/null; }

TOKEN=$(curl -s -X POST $API/_admin/login -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"admin123"}' | jqpy 'd["token"]')
AUTH="Authorization: Bearer $TOKEN"
H=(-H "$AUTH" -H "x-customer-id: $CID" -H 'Content-Type: application/json')
echo "token ${#TOKEN}; domain $DOMAIN"

echo "== 1. deploy a throwaway static app =="
RESP=$(curl -s -X POST $BUILD/_api/customer/pipelines/auto "${H[@]}" \
  -d "{\"url\":\"https://github.com/SafdarJamal/vite-template-react\",\"domain\":\"$DOMAIN\",\"createApp\":true,\"mode\":\"deploy\",\"customerId\":\"$CID\"}")
APPID=$(echo "$RESP" | jqpy 'd.get("createdApp",{}).get("appId") or d.get("pipeline",{}).get("metadata",{}).get("appId","")')
BID=$(echo "$RESP" | jqpy 'd.get("build",{}).get("id","")')
echo "appId=$APPID build=$BID"
[ -z "$BID" ] && { echo "$RESP" | python3 -m json.tool; exit 1; }

echo "== wait for build =="
for i in $(seq 1 60); do
  ST=$(curl -s "$BUILD/_api/customer/builds/$BID" -H "$AUTH" | jqpy 'd.get("status","?")')
  echo "  $ST"; case "$ST" in succeeded|failed|canceled) break;; esac; sleep 5
done

# resolve appId from the site if not returned above
if [ -z "$APPID" ]; then
  APPID=$(docker exec spinforge-keydb keydb-cli -p 16378 -n 1 GET "site:$DOMAIN" 2>/dev/null | jqpy 'd.get("appId","")')
fi
echo "appId=$APPID"

echo "== 2. delete just this build's artifacts =="
curl -s -X DELETE "$BUILD/_api/customer/builds/$BID/artifacts" "${H[@]}" | python3 -m json.tool

echo "== 3. cascade delete the whole app =="
curl -s -X DELETE "$BUILD/_api/customer/apps/$APPID" "${H[@]}" | python3 -m json.tool

echo "== 4. verify KeyDB is clean =="
for k in "site:$DOMAIN" "app:$APPID"; do
  v=$(docker exec spinforge-keydb keydb-cli -p 16378 -n 1 GET "$k" 2>/dev/null)
  echo "  $k => ${v:-<gone>}"
done
echo "== verify site no longer serves =="
curl -s -o /dev/null -w "  https://$DOMAIN/ => HTTP %{http_code}\n" --max-time 15 "https://$DOMAIN/"
echo done
