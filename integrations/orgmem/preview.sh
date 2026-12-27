#!/usr/bin/bash
# Run a fictional preview on loopback. Usage: preview.sh [--qwen] [--owner alpha|beta] [--port N]
set -euo pipefail
umask 077
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)
owner=alpha port=43128 qwen=
while (($#)); do
    case $1 in
        --qwen) qwen=1; shift ;;
        --owner) owner=$2; shift 2 ;;
        --port) port=$2; shift 2 ;;
        *) echo "Unknown option: $1" >&2; exit 1 ;;
    esac
done
[[ $owner == alpha || $owner == beta ]] || { echo 'Owners are alpha and beta.' >&2; exit 1; }
data=$root/.threadshelf-orgmem-preview
[[ -f $data/config-alpha.json ]] || "$root/integrations/orgmem/setup.sh" "$data"
[[ -f $root/public/index.html ]] || (cd "$root" && npm run build:client)
config=$data/config-$owner.json
export LLAMA_CPP_BASE_URL=
if [[ $qwen ]]; then
    # Fictional text goes to the shared loopback server. Its lifecycle is not touched.
    export LLAMA_CPP_BASE_URL=http://127.0.0.1:8081
    python3 - "$config" "$data/config-$owner-qwen.json" <<'PY'
import json, sys
config = json.load(open(sys.argv[1]))
config['continuation'] = dict(provider='llama-cpp', model='local-qwen-9b', contextTokens=8192, replyTokens=512)
json.dump(config, open(sys.argv[2], 'w'), indent=2)
PY
    config=$data/config-$owner-qwen.json
fi
echo "Fictional data only. Open http://127.0.0.1:$port/orgmem and press Ctrl+C here to stop."
cd "$root"
exec env ORGMEM_CONFIG="$config" THREADSHELF_DATA_DIR="$data/threadshelf" HOST=127.0.0.1 PORT="$port" \
    OPENROUTER_API_KEY= THREADSHELF_DISABLE_DEFAULT_MODEL_PATHS=1 node --import tsx src/server.ts
