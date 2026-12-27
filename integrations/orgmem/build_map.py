#!/usr/bin/env python3
"""Build the small, rebuildable map from QMD notes to verified OrgMem source messages.

Read-only for the vault, the archive and the QMD index. The map holds identifiers,
digests and line numbers. It never holds titles, prompts or message text.
"""
import argparse
from collections import Counter
from contextlib import closing
import json
import os
from pathlib import Path, PurePosixPath
import re
import sqlite3
import tempfile
import time

from layout import (HASH, NOTE, SCOPES, START, check, chunks, conversation, note_paths,
                    note_prefix, sha, short)

FORMAT = 'orgmem-threadshelf-map'
VERSION = 1
PATH_SUFFIX = re.compile(r'--path--[a-f0-9]{32}$')  # orgmem.sources.claude_chat._PATH_SUFFIX


def safe(rel):
    parts = PurePosixPath(rel).parts
    return bool(parts) and '/'.join(parts) == rel and not rel.startswith('/') and not any(
        p in ('.', '..') or p.startswith('.') or '\\' in p or ':' in p or not p.isprintable() for p in parts)


def read(base, rel, digest):
    path = base / rel
    check(safe(rel) and path.resolve() == path and path.is_file(), 'Unsafe or missing input.')
    data = path.read_bytes()
    check(sha(data) == digest, 'Input changed. Wait for synchronization.')
    return data


class Map:
    def __init__(self, owner, source, vault):
        check(re.fullmatch('[a-z][a-z0-9_-]{0,31}', owner), 'Unsupported owner alias.')
        for p in (source, vault):
            check(p.resolve() == p and p.is_dir(), 'Redirected or missing folder.')
        self.owner, self.source, self.vault = owner, source, vault
        self.sources, self.chats, self.notes = [], [], {}
        self.files = {}      # (scope, hash16) -> {part: path}
        self.by_chat = {}    # (chat ID, source) -> [chat number]
        self.counts = Counter()
        for scope in SCOPES:
            root = vault / scope
            check(root.is_dir() and not root.is_symlink(), 'Missing scope folder.')
            for path in root.rglob('*.md'):
                check(not path.is_symlink() and path.resolve() == path, 'Redirected note.')
                self.counts[scope] += 1
                found = NOTE.fullmatch(path.name)
                if found:
                    parts = self.files.setdefault((scope, found[1]), {})
                    part = int(found[2] or 1)
                    check(part not in parts, 'Ambiguous note identity.')
                    parts[part] = path.relative_to(vault).as_posix()

    def parts(self, scope, identity):
        found = self.files.get((scope, short(identity)))
        return [found[i] for i in sorted(found)] if found and sorted(found) == list(
            range(1, len(found) + 1)) else None

    def put(self, path, **row):
        check(path not in self.notes, 'One note claims two sources.')
        self.notes[path] = dict(sha256=sha((self.vault / path).read_bytes()), **row)

    def transcript(self, raw, number, rel, origin, chat_id=None, provider=None, state='current', latest=None):
        """Attach one verified transcript to its notes. Return False if the vault lacks it."""
        digest = sha(raw)
        paths = self.parts('conversations', origin + '/' + digest)
        if not paths:
            return False
        meta, title, group, date, body, starts = conversation(raw, origin, self.owner)
        check(provider in (None, meta['source']), 'Unexpected provider.')
        session = str(meta.get('session_id') or chat_id or '')
        chat_id = PATH_SUFFIX.sub('', chat_id or session)
        index = len(self.chats)
        row = dict(source=number, provider=meta['source'], chat=chat_id,
                   branch=session if session and session != chat_id else None,
                   digest=digest, path=rel, messages=len(starts), notes=paths, state=state)
        if latest:
            row['latest'] = latest
        # Replay the layout. A match proves which characters belong to which message.
        texts = [(self.vault / p).read_text(encoding='utf-8', newline='') for p in paths]
        expected = note_paths('conversations', title, origin + '/' + digest, len(paths), group, date)
        prefixes = [note_prefix(title, paths, i) for i in range(len(paths))]
        whole = None
        if expected == paths and all(t.startswith(p) and t.endswith('\n') for t, p in zip(texts, prefixes)):
            whole = ''.join(t[len(p):-1] for t, p in zip(texts, prefixes))
        tail = whole[len(body):] if whole is not None and whole.startswith(body) else None
        exact = (tail is not None and (not tail or tail.startswith('\n\n## Related material\n\n')) and
                 [t[len(p):-1] for t, p in zip(texts, prefixes)] == chunks(whole))
        if exact and tail:
            row['related'] = list(dict.fromkeys(
                t for t in re.findall(r'\[\[([^|\]\n]+)\|', tail) if t.partition('/')[0] in SCOPES))
        self.chats.append(row)
        self.by_chat.setdefault((chat_id, number), []).append(index)
        offset = 0
        for i, path in enumerate(paths):
            note = dict(chat=index, part=i + 1, offset=offset)
            if exact:
                piece, start_line = texts[i][len(prefixes[i]):-1], prefixes[i].count('\n') + 1
                lines, cursor, count = [], 0, start_line
                end = offset + len(piece)
                before = [s for s, at in enumerate(starts, 1) if at < offset]
                if before and offset < len(body):
                    lines.append([start_line, before[-1]])
                for seq, at in enumerate(starts, 1):
                    if offset <= at < end:
                        count += piece.count('\n', cursor, at - offset)
                        cursor = at - offset
                        lines.append([count, seq])
                if tail and offset <= len(body) < end:
                    lines.append([count + piece.count('\n', cursor, len(body) - offset + 2), 0])
                elif offset >= len(body):
                    lines.append([start_line, 0])
                note['lines'] = lines
                offset = end
            self.put(path, **note)
        self.counts['message_level' if exact else 'thread_level'] += len(paths)
        return True

    def history(self, key, pin):
        owner, account, provider = key.split('/')
        check(owner == self.owner, 'Refusing another owner.')
        folder = f'history/{account}/{provider}'
        base = self.source / folder
        manifest = json.loads(read(base, 'orgmem-manifest.json', pin))
        check((manifest['owner'], manifest['account'], manifest['provider']) == (owner, account, provider),
              'Wrong history set.')
        files = manifest['files']
        number = len(self.sources)
        self.sources.append(dict(kind='history', account=account, provider=provider, verified=pin))
        for ident, item in sorted(json.loads(read(base, 'state/state.json', files['state/state.json']))
                                  ['sessions'].items()):
            rel = 'archive/' + item['archive'] + '.jsonl'
            check(files[rel] == item['jsonl_sha256'], 'History checksum mismatch.')
            cid = item.get('original_id') or ident.partition(':')[2]
            if not self.transcript(read(base, rel, files[rel]), number, folder + '/' + rel,
                                   'history-' + account, cid):
                self.counts['sources_without_note'] += 1
        # Retrieved passages name their chat and message exactly.
        if provider == 'openwebui':
            for rel in sorted(files):
                if rel.startswith('chats/') and rel.endswith('.json'):
                    chat = json.loads(read(base, rel, files[rel]))
                    for mid, info in chat['messages'].items():
                        paths = info.get('sources') and self.parts('retrieval', f'{key}/{rel}/{mid}')
                        for i, path in enumerate(paths or []):
                            self.put(path, part=i + 1, chats=self.by_chat.get((chat['id'], number), []),
                                     message=mid)
        for rel, digest in sorted(files.items()):
            for scope in ('documents', 'artifacts'):
                for i, path in enumerate(self.parts(scope, digest) or []):
                    if path not in self.notes:
                        self.put(path, part=i + 1, asset=dict(source=number, path=folder + '/' + rel,
                                                             digest=digest), chats=[])

    def feed(self, device, folder):
        base = self.source / folder
        check(safe(folder) and base.resolve() == base, 'Redirected feed.')

        def head():
            row = json.loads((base / 'health.json').read_bytes())
            check(row['owner'] == self.owner and row['device'] == device and row['issue'] is None and
                  row['trial'] is None and HASH.fullmatch(row['index']), 'Check feed health.')
            return row

        def index(digest):
            row = json.loads(read(base, f'indexes/{digest}.json', digest))
            check((row['owner'], row['device']) == (self.owner, device), 'Wrong live feed.')
            check(all(HASH.fullmatch(i['jsonl']) for i in row['items'].values()), 'Unexpected object name.')
            return row['items']

        row = head()
        current = index(row['index'])
        check(len(current) == row['size'], 'Wrong live feed.')
        number = len(self.sources)
        self.sources.append(dict(kind='feed', device=device, verified=row['index'], checked=row['time']))
        known = set()

        def add(key, item, **state):
            digest = item['jsonl']
            if digest in known or not self.parts('conversations', device + '/' + digest):
                return
            known.add(digest)
            rel = f'objects/{digest}.jsonl'
            self.transcript(read(base, rel, digest), number, folder + '/' + rel, device,
                            provider=item['source'], **state)

        for key, item in sorted(current.items()):
            add(key, item)
        # The vault is a snapshot. Older verified indexes explain notes that have since changed.
        for path in sorted((base / 'indexes').glob('*.json')):
            if HASH.fullmatch(path.stem) and path.stem != row['index']:
                for key, item in sorted(index(path.stem).items()):
                    now = current.get(key)
                    add(key, item, state='superseded' if now else 'absent',
                        latest=now and dict(digest=now['jsonl'], path=f"{folder}/objects/{now['jsonl']}.jsonl"))
        check(head()['index'] == row['index'], 'Feed changed. Retry after sync.')

    def finish(self, database=None):
        for number, chat in enumerate(self.chats):
            for path in chat.get('related', []):
                target = self.notes.get(path)
                if target is not None and number not in target.setdefault('chats', []):
                    target['chats'].append(number)
        counts = {s: self.counts[s] for s in SCOPES}
        if database:
            with closing(sqlite3.connect(database.as_uri() + '?mode=ro', uri=True)) as db:
                db.execute('PRAGMA query_only=ON')
                rows = {f'{c}/{p}': h for c, p, h in
                        db.execute('SELECT collection,path,hash FROM documents WHERE active=1')}
            check(Counter(p.partition('/')[0] for p in rows) == Counter({s: n for s, n in counts.items() if n}),
                  'QMD and vault note counts differ.')
            check(all(rows.get(p) == n['sha256'] for p, n in self.notes.items()), 'QMD content differs from the vault.')
        return dict(format=FORMAT, version=VERSION, owner=self.owner, built_at=int(time.time()),
                    vault=dict(name=self.vault.name, created_at=int((self.vault / START).stat().st_mtime),
                               counts=counts),
                    coverage=dict(mapped=len(self.notes), message_level=self.counts['message_level'],
                                  thread_level=self.counts['thread_level'],
                                  index_verified=bool(database)),
                    sources=self.sources, chats=self.chats, notes=self.notes)


def save(data, target):
    check(target.parent.resolve() == target.parent and not target.is_symlink(), 'Redirected map path.')
    with tempfile.NamedTemporaryFile('w', dir=target.parent, delete=False, encoding='utf-8') as out:
        json.dump(data, out, ensure_ascii=False, separators=(',', ':'))
    os.chmod(out.name, 0o600)
    os.replace(out.name, target)


def build(owner, source, vault, inputs, database=None):
    result = Map(owner, source, vault)
    for key, pin in sorted(inputs.get('history', {}).items()):
        result.history(key, pin)
    for device, folder in sorted(inputs.get('feeds', {}).items()):
        result.feed(device, folder)
    return result.finish(database)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--owner', required=True)
    parser.add_argument('--source', required=True, type=Path, help="The owner's AI-Memory folder")
    parser.add_argument('--vault', required=True, type=Path)
    parser.add_argument('--inputs', required=True, type=Path,
                        help='JSON with pinned history manifests and feed folders')
    parser.add_argument('--database', type=Path, help='QMD index.sqlite, to verify that it matches')
    parser.add_argument('--out', required=True, type=Path)
    args = parser.parse_args()
    data = build(args.owner, args.source, args.vault, json.loads(args.inputs.read_text()), args.database)
    save(data, args.out)
    print('Mapped', data['coverage'], 'of', data['vault']['counts'])
    print(f'Map size {args.out.stat().st_size / 2**20:.2f} MiB')


if __name__ == '__main__':
    try:
        main()
    except (ValueError, KeyError, OSError, sqlite3.Error) as exc:
        raise SystemExit('Map not built. ' + (str(exc) if type(exc) is ValueError else type(exc).__name__))
