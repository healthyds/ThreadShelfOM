#!/usr/bin/bash
# Build a fictional vault, its QMD index, the maps and one configuration per owner.
# Usage: setup.sh EMPTY_FOLDER [EXTRA_NOTES]
set -euo pipefail
umask 077
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
mkdir -p "$1"
out=$(cd "$1" && pwd -P)
[[ -z $(ls -A "$out") ]] || { echo "Use an empty folder: $out" >&2; exit 1; }

python3 "$here/make_synthetic.py" "$out/data" --notes "${2:-0}"
runtime=${ORGMEM_QMD_RUNTIME:-}
if [[ -z $runtime ]]; then
    runtime=$out/runtime
    mkdir "$runtime"
    cp "$here"/qmd/package*.json "$runtime/"
    (cd "$runtime" && npm ci --ignore-scripts --omit=optional --no-audit --no-fund >/dev/null)
fi
for owner in alpha beta; do
    vault=$out/data/vaults/OrgMem_${owner^^}
    index=$out/index-$owner
    mkdir -p "$index"/{cache,tmp,config/qmd} "$out/continuations-$owner"
    # Hard links where possible: the runtime is about 200 MB.
    cp -RPl "$runtime" "$index/runtime" 2>/dev/null || { rm -rf "$index/runtime"; cp -R "$runtime" "$index/runtime"; }
    python3 - "$vault" "$index/config/qmd/index.yml" <<'PY'
import json, sys
from pathlib import Path
vault, target = map(Path, sys.argv[1:])
scopes = [s for s in ('conversations', 'documents', 'artifacts', 'retrieval') if any((vault / s).rglob('*.md'))]
target.write_text(json.dumps(dict(collections={s: dict(path=str(vault / s), pattern='**/*.md') for s in scopes})))
PY
    env -i PATH=/usr/bin HOME="$index" LANG=C.UTF-8 XDG_CONFIG_HOME="$index/config" \
        XDG_CACHE_HOME="$index/cache" TMPDIR="$index/tmp" INDEX_PATH="$index/index.sqlite" \
        QMD_CONFIG_DIR="$index/config/qmd" "$index/runtime/node_modules/.bin/qmd" update >/dev/null
    python3 "$here/build_map.py" --owner "$owner" --source "$out/data/users/Orgmem-$owner" --vault "$vault" \
        --inputs "$out/data/inputs-$owner.json" --database "$index/index.sqlite" --out "$out/map-$owner.json"
    python3 - "$out" "$owner" <<'PY'
import json, sys
from pathlib import Path
out, owner = Path(sys.argv[1]), sys.argv[2]
config = dict(owner=owner, label='OrgMem ' + owner.capitalize(), backend='qmd',
              vault=str(out / f'data/vaults/OrgMem_{owner.upper()}'), source=str(out / f'data/users/Orgmem-{owner}'),
              index=str(out / f'index-{owner}'), map=str(out / f'map-{owner}.json'),
              continuations=str(out / f'continuations-{owner}'), continuation=dict(provider='stub'))
(out / f'config-{owner}.json').write_text(json.dumps(config, indent=2) + '\n')
PY
done
echo "Ready: $out"
