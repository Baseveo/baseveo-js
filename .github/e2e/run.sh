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
cat .github/integration/todos.sql .github/e2e/realtime.sql .github/e2e/exact-numbers.sql \
  > "$project"/baseveo/migrations/*_todos.sql

# The application that must not use the sessions of the first one, and the address of links.
other_application_key=$(openssl rand -hex 32)
printf 'SSR_APPLICATION_KEYS=other:%s\nSITE_URL=http://localhost:3000\n' "$other_application_key" >> "$envfile"

# Edge functions, when the CLI knows them and this machine can isolate them.
functions=
if [[ -d "$sources/baseveo-functions" ]] && cli functions --help > /dev/null 2>&1; then
  if cli doctor; then
    functions=1
    pnpm build
    mkdir -p "$project/baseveo/functions/_shared/sdk"
    cp -R .github/e2e/functions/. "$project/baseveo/functions"
    cp dist/*.js "$project/baseveo/functions/_shared/sdk"
  elif [[ -n "${CI:-}" ]]; then
    echo "This machine must be able to isolate edge functions: see above." >&2
    exit 1
  else
    echo "The tests of edge functions are left out: see above." >&2
  fi
fi

# start prints the generated keys on stdout.
cli start --source "$sources" > /dev/null
cli db push
if [[ -n "$functions" ]]; then
  cli functions deploy
fi
source "$envfile"
export BASEVEO_URL=http://127.0.0.1:54400
export BASEVEO_ANON_KEY="$ANON_KEY" BASEVEO_SERVICE_ROLE_KEY="$SERVICE_ROLE_KEY"
export BASEVEO_TEST_FUNCTIONS="$functions"
export BASEVEO_STUDIO_URL=http://127.0.0.1:54402

# A client compiled against the packed SDK and the schema gen types writes for this database,
# with the zod and TypeScript versions the SDK is built with.
consumer="$project/consumer"
mkdir -p "$consumer/src"
cp .github/e2e/consumer/tsconfig.json "$consumer"
cp .github/e2e/consumer/main.ts "$consumer/src"
cli gen types -o "$consumer/src/database.ts"
pnpm build
npm pack --ignore-scripts --pack-destination "$consumer" > /dev/null
# pnpm replaces workspace:* by the version of the SDK, as the release does.
(cd packages/ssr && pnpm pack --pack-destination "$consumer" > /dev/null)
versions=$(node -p '["zod", "typescript", "@types/node"].map(name => `${name}@${require(`${name}/package.json`).version}`).join(" ")')
(
  cd "$consumer"
  echo '{ "private": true, "type": "module" }' > package.json
  # shellcheck disable=SC2086 # one argument per package
  npm install --ignore-scripts --no-audit --no-fund --save-exact ./baseveo-baseveo-js-*.tgz $versions > /dev/null
  ./node_modules/.bin/tsc -p .
  node dist/main.js
)

# The gateways of older CLIs know no application: Baseveo v0.13 is the first.
if grep -q '^ *SSR_APPLICATION_KEYS:' "$compose"; then
  export BASEVEO_APPLICATION_KEY="$SSR_APPLICATION_KEY" BASEVEO_OTHER_APPLICATION_KEY="$other_application_key"
  # The example application of @baseveo/ssr, compiled against both packed packages.
  application="$project/application"
  mkdir -p "$application"
  cp -R packages/ssr/example/tsconfig.json packages/ssr/example/src "$application"
  (
    cd "$application"
    echo '{ "private": true, "type": "module" }' > package.json
    # shellcheck disable=SC2086 # one argument per package
    npm install --ignore-scripts --no-audit --no-fund --save-exact "$consumer"/baseveo-*.tgz $versions > /dev/null
    ./node_modules/.bin/tsc -p .
    # Below 32768: Linux gives the ports from there up to 60999 to outgoing connections, which can
    # already hold a fixed port of that range.
    APPLICATION_ORIGIN=http://localhost:14410 PORT=14410 node dist/main.js &
    server=$!
    trap 'kill "$server"' EXIT
    node "$OLDPWD/.github/e2e/visit.mjs" http://localhost:14410
  )
  pnpm test:ssr
fi

pnpm test:integration --reporter=default --reporter=json --outputFile.json="$project/results.json"
node -e 'const results = require(process.argv[1])
const tests = results.testResults.flatMap(file => file.assertionResults)
if (!tests.length || tests.some(test => test.status !== "passed")) {
  console.error("Expected every end-to-end test to pass, including MFA and anonymous sign-in")
  process.exit(1)
}' "$project/results.json"
