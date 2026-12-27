# OrgMem reader (fork)

An optional mode that searches an existing OrgMem vault with [QMD](https://github.com/tobi/qmd),
opens the matching message in its original conversation and continues it locally. ThreadShelf's own
imports, LanceDB index and semantic search are unchanged and stay separate. Without `ORGMEM_CONFIG`
the server behaves like upstream.

This branch is based on upstream `v1.5.0`, commit `33b824901c19cc18628f525e656f86ef7fad61a0`, the
same commit as the npm 1.5.0 package. ThreadShelf and QMD are both MIT licensed.

![Search results in the AMOLED theme](assets/orgmem_search_amoled.png)
![A matching message in context](assets/orgmem_reader_amoled.png)
![The continuation preview](assets/orgmem_continuation_dark.png)

## Try it with fictional data

Needs Node 20.19+, Python 3.11+ and about 210 MB of disk space. The first run downloads the pinned
QMD packages from npm. No models are downloaded.

```bash
npm ci
integrations/orgmem/preview.sh          # http://127.0.0.1:43128/orgmem, stub replies
integrations/orgmem/preview.sh --qwen   # replies from llama.cpp on 127.0.0.1:8081
```

Search for `ORCHARD-17` or `"amber telescope"`. `--owner beta` serves the second fictional owner.
Preview files stay in `.threadshelf-orgmem-preview`, which Git ignores.

## How a hit becomes a message

QMD returns a note and a line. That is not enough on its own: for a quoted phrase QMD 2.9.0 always
reports line 1. The adapter therefore uses a small map, built by `integrations/orgmem/build_map.py`:

1. The builder reads pinned history manifests and the current checked feed index, and verifies every
   digest.
2. A conversation note's file name ends in a hash of its origin and transcript digest. The builder
   uses that hash, never the title, to pair notes with transcripts.
3. It replays the reader's layout and compares it with the note, character by character. Only an
   identical note gets message line numbers.
4. At search time the adapter checks QMD's document hash against the map, verifies the transcript
   again and looks for the query terms in that note's messages.

| Label              | Meaning                                                                                        |
| ------------------ | ---------------------------------------------------------------------------------------------- |
| Exact message      | One verified message contains every search term                                                |
| Closest message    | The terms are spread over several messages                                                     |
| Whole conversation | The conversation is certain, the message is not (for example, a word matched only by its stem) |
| Note               | A document, artifact or retrieval note, or a source that could not be verified                 |

Search is keyword search and is labelled that way. "More like this" is not offered here because no
semantic index backs it.

### Map format, version 1

The map is one JSON file with mode 0600. It contains identifiers, paths, digests and line numbers, but
no message text. Note paths include the short titles that the vault already uses as file names.

- `owner`, `built_at`, `vault` (name, creation time, counts per scope) and `coverage`
- `sources`: account or device, and the verified manifest or index digest
- `chats`: provider, original chat ID, branch, transcript digest and path, state (`current`,
  `superseded` or `absent`), newer revision, related notes
- `notes`: SHA-256, part number, character offset of the part, and `[first line, message number]`
  pairs. The message ID is read from the verified transcript at that number.

Rebuild the map whenever the vault is rebuilt. The server picks up the replaced file. It refuses a map
of another version or owner.

## Configuration

`ORGMEM_CONFIG` names a JSON file. One server process serves one owner, and no request can change it.

```json
{
  "owner": "alpha",
  "label": "OrgMem Alpha",
  "backend": "qmd",
  "vault": "/absolute/OrgMem_ALPHA",
  "source": "/absolute/users/Orgmem-alpha",
  "index": "/absolute/qmd/alpha",
  "map": "/absolute/map-alpha.json",
  "continuations": "/absolute/private/continuations-alpha",
  "accessTokenFile": "/absolute/private/token-alpha",
  "continuation": {
    "provider": "stub",
    "model": "local-qwen-9b",
    "contextTokens": 8192,
    "replyTokens": 1024
  }
}
```

`continuation.provider` is `stub` or `llama-cpp`. The second uses `LLAMA_CPP_BASE_URL` without `/v1` and
accepts loopback addresses only. `backend: "synthetic"` scans a fictional vault without QMD.

## Security

- A vault without the generator's `.orgmem-synthetic` marker needs `accessTokenFile` (mode 0600, at
  least 32 characters). Sign-in then covers **every** `/api` and `/v1` route. This matters because
  ThreadShelf's folder import can read any path that the process can read.
- QMD runs as a fixed executable with an argument list and an empty environment. Queries that start
  with `-` are rejected. There is no shell, extra port, update, embedding or model download.
- Paths are checked for shape and resolved location. Symlinks are refused.
- Archived text is never rendered as HTML. Links show their address and cannot be clicked, images are
  not fetched, and a content security policy blocks remote requests from the page.
- Continuations send no tools to the model and tell it to treat history as quoted material. This
  reduces prompt injection but cannot rule it out.
- Logs contain error types only, not queries, titles, paths or text.

QMD 2.9.0 cannot search a fully read-only index folder. It always opens a lock file in its `config/qmd`
folder, and SQLite needs its `-wal` and `-shm` files beside the index. Give a sandbox write access to
the index folder only, with `runtime`, the vault and the source read-only. Searches did not change
`index.sqlite` in testing.

Sign-in does not replace operating system isolation. Run a private instance as its own user or in a
sandbox that can see one owner only.

## Continuations

Each continuation is one append-only file, `cont-<32 hex digits>.jsonl`:

- `branch`: format, branch ID, UTC creation time and the parent (owner, account or device, provider, chat
  ID, branch, transcript digest, message number and ID)
- `prompt`: a new user turn, written before the model is called
- `reply` or `failed`: the outcome of that turn

A turn without a `reply` is unfinished and is shown that way. Repeating a request ID returns or
completes the same turn. A torn line is skipped and never overwritten. If the parent changes, the
branch keeps its own revision. If the parent disappears, saved turns remain readable and new turns are
refused. The archive is never written.

`integrations/orgmem/continuation_source.py` is a prototype collector adapter. The branch ID becomes the
session ID, so OrgMem's existing feed key makes repeated ingestion exactly-once.

## Tests

```bash
npm run check:repo && npm run lint && npx tsc --noEmit
(cd integrations/orgmem/qmd && npm ci --ignore-scripts --omit=optional)
export ORGMEM_QMD_RUNTIME="$PWD/integrations/orgmem/qmd"
npm test && npm run test:e2e
npm run build:client && npx playwright install chromium && npm run test:playwright
ORGMEM_REPO=/path/to/OrganizationalMemory python3 integrations/orgmem/test_orgmem.py
```

Without `ORGMEM_QMD_RUNTIME` the real-QMD tests are skipped, and without `ORGMEM_REPO` the comparison
with OrgMem's own reader is skipped.

Scale test: `integrations/orgmem/setup.sh /tmp/orgmem_scale 10000`, then
`node --import tsx integrations/orgmem/benchmark.mjs /tmp/orgmem_scale`.

## Limits

- Keyword search only. QMD returns one hit per note, so the reader lists the other matching turns.
- QMD's English stemming is not repeated, so stem-only hits open at the conversation.
- The archive holds dialogue. Reasoning, tool output and attachments that OrgMem omits are not shown.
- Images are named, not displayed. Open the note in Obsidian to see them.
- One process must own a continuation folder. Two processes sharing one are not coordinated.
- Token counts are high estimates, not the model's own count.

## Maintaining the fork

Changes to upstream code are about 65 lines in 8 files, plus short notes in `AGENTS.md` and
`.env.example`:

| File                                               | Change                     |
| -------------------------------------------------- | -------------------------- |
| `src/server.ts`                                    | Mount the optional router  |
| `client/src/router.tsx`                            | Two routes                 |
| `client/src/components/Sidebar.tsx`                | One navigation entry       |
| `client/index.html`, `store.ts`, `ThemeToggle.tsx` | AMOLED in the theme switch |
| `client/src/styles/app.scss`                       | Two style imports          |
| `scripts/check-repo-hygiene.ts`                    | Allow the QMD lock file    |

Everything else is new files in `src/orgmem`, `client/src/orgmem` and `integrations/orgmem`. The code also
uses upstream's `markdown.ts`, `utils.ts`, icons, search and thread styles, and
`openAiCompatibleChat`.

Recommendation: keep the fork, but keep it this thin. Upstream's public API cannot do this job: its
Markdown connector is keyword-only with scan limits, and its import would make a second copy of the
archive. Upstream moves quickly, so follow its releases rather than `main`. Offer the AMOLED theme and
a small extension hook (one server router, one route, one navigation entry) upstream. If both are
accepted, the rest can become a separate package and the fork can end. If an update ever takes more than
a few hours, stay on the pinned release, because the OrgMem mode does not need new upstream features.

In a rehearsal, all fork commits applied without conflicts to upstream's open port-in-use change
(pull request 41), which edits the same startup code in `src/server.ts`.

To update, start a new branch from a released upstream tag, never from `main`:

```bash
git fetch upstream --tags
git switch -c orgmem/X.Y.Z vX.Y.Z
git cherry-pick v1.5.0..orgmem/1.5.0
```

Then run all tests above.

To roll back, unset `ORGMEM_CONFIG` or install upstream 1.5.0. Both ignore the OrgMem files. The map
and the QMD index can be rebuilt. Keep the continuations folder, because it holds the only copy of
new turns.
