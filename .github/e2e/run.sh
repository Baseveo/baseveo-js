#!/usr/bin/env bash
# Run from the SDK checkout. The argument contains sibling Baseveo source checkouts.
set -euo pipefail
sources=$(cd "${1:-..}" && pwd)
project=$(mktemp -d)
id="e2e-$(openssl rand -hex 6)"
config="$project/baseveo/config.yaml"
envfile="$project/baseveo/.env"
compose="$project/baseveo/.temp/docker-compose.yml"

cleanup() {
  if [[ -f "$compose" ]]; then
    docker compose -p "baseveo-$id" -f "$compose" --env-file "$envfile" down --volumes --rmi local
  fi
  rm -rf "$project"
}
trap cleanup EXIT

(cd "$sources/baseveo-cli" && go build -mod=vendor -o "$project/cli" ./cmd/baseveo)
cli() {
  "$project/cli" --workdir "$project" "$@"
}
cli init --project-id "$id"
sed 's/anonymous_sign_in: false/anonymous_sign_in: true/' "$config" > "$config.new"
mv "$config.new" "$config"
grep -q 'anonymous_sign_in: true' "$config"
grep -Eq '^MFA_ENCRYPTION_KEY=.+' "$envfile"
cli migration new todos
cat .github/integration/todos.sql .github/e2e/realtime.sql > "$project"/baseveo/migrations/*_todos.sql

# start prints the generated keys on stdout.
cli start --source "$sources" > /dev/null
cli db push
source "$envfile"
export BASEVEO_URL=http://127.0.0.1:54400
export BASEVEO_ANON_KEY="$ANON_KEY" BASEVEO_SERVICE_ROLE_KEY="$SERVICE_ROLE_KEY"
export BASEVEO_STUDIO_URL=http://127.0.0.1:54402
pnpm test:integration --reporter=default --reporter=json --outputFile.json="$project/results.json"
node -e 'const results = require(process.argv[1])
const tests = results.testResults.flatMap(file => file.assertionResults)
if (!tests.length || tests.some(test => test.status !== "passed")) {
  console.error("Expected every end-to-end test to pass, including MFA and anonymous sign-in")
  process.exit(1)
}' "$project/results.json"
