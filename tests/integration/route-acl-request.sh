#!/usr/bin/env bash
# Route ACL through real Traefik: a route rendered with the route-acl-<id> middleware sits in front of a
# stub service; the verifier runs with a test JWKS and a test access file (example.com emails only).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RUN_ID="$$-$(date +%s)-${RANDOM}"
NET="edgekit-acl-net-${RUN_ID}"
BACKEND="edgekit-acl-be-${RUN_ID}"
VERIFIER="edgekit-acl-vf-${RUN_ID}"
TRAEFIK="edgekit-acl-tk-${RUN_ID}"
MARKER="edgekit-acl-backend-ok"
ROUTE_ID="alice--blog"
AUD="acl-test-aud"
TMP_STATE="$(mktemp -d)"
TMP_DYN="$(mktemp -d)"
TMP_VF="$(mktemp -d)"
TMP_ACCESS="$(mktemp -d)"
chmod 755 "${TMP_VF}" "${TMP_ACCESS}" "${TMP_DYN}"

cleanup() {
  docker rm -f "${BACKEND}" "${VERIFIER}" "${TRAEFIK}" >/dev/null 2>&1 || true
  docker network rm "${NET}" >/dev/null 2>&1 || true
  rm -rf "${TMP_STATE}" "${TMP_DYN}" "${TMP_VF}" "${TMP_ACCESS}"
  return 0
}
trap cleanup EXIT

docker network create "${NET}" >/dev/null

# Stub service
docker run -d --name "${BACKEND}" --network "${NET}" nginx:1.29.4-alpine >/dev/null
docker exec "${BACKEND}" sh -c "echo ${MARKER} > /usr/share/nginx/html/index.html"
BACKEND_IP="$(docker inspect -f "{{(index .NetworkSettings.Networks \"${NET}\").IPAddress}}" "${BACKEND}")"
if [ -z "${BACKEND_IP}" ]; then
  echo "Failed to resolve IP for ${BACKEND}" >&2
  exit 1
fi
CIDR="${BACKEND_IP%.*}.0/24"

# Test JWKS, test access file (example.com emails only) and signed tokens
node --input-type=module - "${TMP_VF}" "${TMP_ACCESS}" "${AUD}" "${ROUTE_ID}" <<'NODE'
import crypto from 'node:crypto';
import { writeFileSync } from 'node:fs';
const [dir, accessDir, aud, route] = process.argv.slice(2);
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'acl-test-kid', alg: 'RS256', use: 'sig' };
writeFileSync(`${dir}/jwks.json`, JSON.stringify({ keys: [jwk] }));
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const token = (email) => {
  const input = `${b64({ alg: 'RS256', kid: 'acl-test-kid', typ: 'JWT' })}.${b64({ aud: [aud], email, exp: Math.floor(Date.now() / 1000) + 3600 })}`;
  return `${input}.${crypto.sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
};
writeFileSync(`${dir}/token-listed`, token('listed@example.com'));
writeFileSync(`${dir}/token-unlisted`, token('stranger@other.org'));
writeFileSync(`${accessDir}/access.json`, JSON.stringify({
  people: { 'listed@example.com': ['friend'] },
  services: {},
  routeAccess: { [route]: ['role:friend'], '*': [] },
}));
writeFileSync(`${dir}/run.mjs`, `
import { readFileSync } from 'node:fs';
import { createVerifierServer } from '/app/src/verifier/server.ts';
import { FileAccessPolicy } from '/app/src/adapters/fileAccessPolicy.ts';
const server = createVerifierServer({
  teamDomain: 'acl-test.invalid',
  aud: ${JSON.stringify(aud)},
  routeAcl: true,
  jwksFetcher: async () => JSON.parse(readFileSync('/app/test/jwks.json', 'utf8')),
  accessPolicy: new FileAccessPolicy('/app/access/access.json'),
});
server.on('request', (req) => console.log('ACL-REQUEST ' + req.method + ' ' + req.url));
server.listen(9000, () => console.log('verifier up'));
`);
NODE
chmod 644 "${TMP_VF}"/* "${TMP_ACCESS}"/*

# Verifier, reachable by Traefik under the name the rendered middleware uses
docker run -d --name "${VERIFIER}" --network "${NET}" --network-alias access-verifier \
  -v "${REPO_ROOT}/src:/app/src:ro" -v "${REPO_ROOT}/package.json:/app/package.json:ro" \
  -v "${TMP_VF}:/app/test:ro" -v "${TMP_ACCESS}:/app/access:ro" \
  -w /app node:24-alpine node /app/test/run.mjs >/dev/null

# Policy and rendered route, with the route ACL flag on
TMP_POLICY="${TMP_STATE}/policy.json"
printf '{\n  "reservedOwners": ["apps", "admin", "api", "control", "connect"],\n  "allowedHosts": ["sites.example.com"],\n  "ownerCidrs": {"alice": ["%s"]},\n  "publicOwners": ["alice"]\n}\n' \
  "${CIDR}" > "${TMP_POLICY}"

EDGEKIT_STATE_DIR="${TMP_STATE}" EDGEKIT_DYNAMIC_DIR="${TMP_DYN}" EDGEKIT_POLICY="${TMP_POLICY}" \
EDGEKIT_ENABLED=1 EDGEKIT_ROUTE_ACL=1 \
  "${REPO_ROOT}/bin/edgectl" register --owner alice --name blog --host sites.example.com \
  --target "http://${BACKEND_IP}:80" --access public >/dev/null

cp "${REPO_ROOT}/dynamic/security.yml" "${TMP_DYN}/"

RENDERED="$(grep -l "route-acl-${ROUTE_ID}" "${TMP_DYN}"/*.yml 2>/dev/null | head -n1 || true)"
if [ -z "${RENDERED}" ]; then
  echo "FAIL: rendered route file has no route-acl-${ROUTE_ID} middleware" >&2
  exit 1
fi
# The route id the verifier should see comes from the rendered file, not from this script.
RENDERED_ID="$(grep -o "access-verifier:9000/acl/[a-z0-9-]*--[a-z0-9-]*" "${RENDERED}" | head -n1 | sed 's#.*/acl/##')"

docker run -d --name "${TRAEFIK}" --network "${NET}" \
  -v "${TMP_DYN}:/etc/traefik/dynamic:ro" \
  -p 127.0.0.1::80 \
  traefik:v3.7.13 \
  --providers.file.directory=/etc/traefik/dynamic \
  --providers.file.watch=true \
  --entrypoints.web.address=:80 >/dev/null

PORT="$(docker port "${TRAEFIK}" 80 | head -n1 | sed -E 's/.*:([0-9]+)$/\1/')"
if [ -z "${PORT}" ]; then
  echo "Failed to resolve mapped port for ${TRAEFIK}" >&2
  exit 1
fi

BODY="${TMP_STATE}/body"
HEADERS="${TMP_STATE}/headers"
TOKEN_LISTED="$(cat "${TMP_VF}/token-listed")"
TOKEN_UNLISTED="$(cat "${TMP_VF}/token-unlisted")"

req() { # token path -> sets STATUS, writes BODY and HEADERS
  STATUS="$(curl -s --max-time 5 -D "${HEADERS}" -o "${BODY}" -w '%{http_code}' \
    -H 'Host: sites.example.com' -H "Cf-Access-Jwt-Assertion: $1" \
    "http://127.0.0.1:${PORT}$2" 2>/dev/null || true)"
}

READY=false
DEADLINE=$((SECONDS + 40))
while [ "${SECONDS}" -lt "${DEADLINE}" ]; do
  req "${TOKEN_LISTED}" "/p/${ROUTE_ID}/"
  if [ "${STATUS}" = "200" ] && grep -q "${MARKER}" "${BODY}" 2>/dev/null; then
    READY=true
    break
  fi
  sleep 1
done
if [ "${READY}" != "true" ]; then
  echo "FAIL: route did not become ready within 40s (last status ${STATUS})"
  docker logs "${VERIFIER}" 2>&1 | tail -n 10 || true
  exit 1
fi

FAILED=0
check() { # name, result (0 = pass)
  if [ "$2" -eq 0 ]; then echo "PASS: $1"; else echo "FAIL: $1"; FAILED=1; fi
}

req "${TOKEN_LISTED}" "/p/${ROUTE_ID}/"
if [ "${STATUS}" = "200" ] && grep -q "${MARKER}" "${BODY}"; then A=0; else A=1; echo "  status=${STATUS}"; fi
check "listed email reaches the stub service" "${A}"

req "${TOKEN_UNLISTED}" "/p/${ROUTE_ID}/"
if [ "${STATUS}" = "403" ] && ! grep -q "${MARKER}" "${BODY}"; then B=0; else B=1; echo "  status=${STATUS}"; fi
check "unlisted email gets 403 and no stub body" "${B}"

if grep -qi '^content-type: *text/html' "${HEADERS}"; then C=0; else C=1; fi
check "403 answer has Content-Type text/html" "${C}"

if grep -qi 'Access denied' "${BODY}"; then D=0; else D=1; fi
check "403 body is the access denied page" "${D}"

if [ -n "${RENDERED_ID}" ] && docker logs "${VERIFIER}" 2>&1 | grep -q "ACL-REQUEST GET /acl/${RENDERED_ID}\$"; then E=0; else E=1; fi
check "verifier saw route id '${RENDERED_ID}' from the rendered route file" "${E}"

if [ "${FAILED}" -ne 0 ]; then
  docker logs "${VERIFIER}" 2>&1 | tail -n 10 || true
  exit 1
fi

echo "Route ACL request-path integration passed."
