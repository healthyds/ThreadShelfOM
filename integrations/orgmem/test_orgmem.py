#!/usr/bin/env python3
"""Tests for the mapping tools. Set ORGMEM_REPO to also check against the OrgMem source."""
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import build_map
import continuation_source
import make_synthetic
from layout import inert, sha

REPO = os.environ.get('ORGMEM_REPO')


class Base(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()

    def paths(self, owner):
        return self.root / 'data/users' / f'Orgmem-{owner}', self.root / 'data/vaults' / f'OrgMem_{owner.upper()}'

    def build(self, archive):
        return build_map.build(archive.owner, *self.paths(archive.owner), archive.inputs)


class MapTest(Base):
    def setUp(self):
        super().setUp()
        self.alpha, self.beta = make_synthetic.write(self.root / 'data')

    def test_every_line_belongs_to_its_message(self):
        data = self.build(self.alpha)
        source, vault = self.paths('alpha')
        self.assertEqual(data['coverage']['thread_level'], 0)
        self.assertEqual(data['coverage']['mapped'], sum(data['vault']['counts'].values()))
        checked = 0
        for path, note in data['notes'].items():
            if 'lines' not in note:
                continue
            chat = data['chats'][note['chat']]
            rows = [json.loads(r) for r in (source / chat['path']).read_bytes().splitlines()][1:]
            text = (vault / path).read_text(encoding='utf-8', newline='').split('\n')
            for line, seq in note['lines']:
                if seq and text[line - 1].startswith('## '):
                    self.assertTrue(text[line - 1][3:].lower().startswith(rows[seq - 1]['role']))
                    self.assertEqual(text[line + 1][:20], inert(rows[seq - 1]['text']).split('\n')[0][:20])
                    checked += 1
        self.assertGreater(checked, 400)

    def test_map_is_reproducible_and_holds_no_content(self):
        first, second = self.build(self.alpha), self.build(self.alpha)
        first['built_at'] = second['built_at'] = 0
        self.assertEqual(first, second)
        values = json.dumps([first['sources'], first['chats']])
        for text in ('amber', 'telescope', 'Recover an old draft', 'Ridge orchard'):
            self.assertNotIn(text, values)

    def test_branches_and_revisions(self):
        chats = self.build(self.alpha)['chats']
        branches = [c['branch'] for c in chats if c['chat'] == 'demo-10']
        self.assertCountEqual(branches, [None, 'branch-0a1b2c3d4e5f'])
        old, = [c for c in chats if c['state'] != 'current']
        self.assertEqual((old['chat'], old['state']), ('live-1', 'superseded'))
        self.assertNotEqual(old['latest']['digest'], old['digest'])

    def test_rejects_changed_foreign_and_redirected_input(self):
        source, vault = self.paths('alpha')
        with self.assertRaisesRegex(ValueError, 'another owner'):
            build_map.build('alpha', source, vault, self.beta.inputs)
        with self.assertRaisesRegex(ValueError, 'Wrong history set|Unsafe or missing|changed'):
            build_map.build('beta', source, vault, {'history': {
                k.replace('alpha', 'beta'): v for k, v in self.alpha.inputs['history'].items()}})
        link = self.root / 'link'
        link.symlink_to(vault)
        with self.assertRaisesRegex(ValueError, 'Redirected'):
            build_map.build('alpha', source, link, self.alpha.inputs)
        note = next((vault / 'conversations').rglob('*.md'))
        (note.parent / 'x-0123456789abcdef.md').symlink_to(note)
        with self.assertRaisesRegex(ValueError, 'Redirected note'):
            self.build(self.alpha)

    def test_edited_note_loses_message_level_only(self):
        _, vault = self.paths('alpha')
        note, = vault.rglob('*orchard_irrigation_plan*.md')
        note.write_text(note.read_text().replace('ORCHARD-17', 'ORCHARD-18'))
        row = self.build(self.alpha)['notes'][note.relative_to(vault).as_posix()]
        self.assertNotIn('lines', row)
        self.assertIn('chat', row)


@unittest.skipUnless(REPO, 'Set ORGMEM_REPO')
class OrgMemContractTest(Base):
    """Read-only use of the OrgMem source. Nothing is written to its folder."""

    def setUp(self):
        super().setUp()
        sys.dont_write_bytecode = True
        sys.path.insert(0, REPO)
        self.addCleanup(sys.path.remove, REPO)

    def test_layout_matches_the_shared_reader(self):
        from contrib import reader_trial
        archive = make_synthetic.orchard(self.root / 'data', 'ds')
        archive.vault.finish()
        chats = self.build(archive)['chats']
        source, vault = self.paths('ds')
        real = reader_trial.Reader(self.root / 'real')
        for key, pin in sorted(archive.inputs['history'].items()):
            real.history(source / 'history' / key.partition('/')[2], key, pin)
        # The fictional vault is older than the feed, so replay its indexed revisions.
        for device, folder in archive.inputs['feeds'].items():
            for path in (vault / 'conversations/codex').rglob('*.md'):
                chat, = [c for c in chats if path.relative_to(vault).as_posix() in c['notes']]
                real.conversation((source / chat['path']).read_bytes(), device, {})
        compare = lambda root: {p.relative_to(root).as_posix(): sha(p.read_bytes())
                                for s in build_map.SCOPES for p in (root / s).rglob('*.md')}
        ours, theirs = compare(vault), compare(real.root)
        self.assertEqual(ours.keys() ^ theirs.keys(), set())
        self.assertEqual([p for p in ours if ours[p] != theirs[p]], [])

    def test_continuation_is_ingested_exactly_once(self):
        from orgmem import feeds, pilot
        name = 'cont-' + 'a' * 32
        path = self.root / (name + '.jsonl')
        parent = dict(owner='ds', account='work', device=None, provider='chatgpt', chat='demo-2', branch=None,
                      digest='b' * 64, path='history/x.jsonl', through_seq=4, through_id='m4')
        turn = lambda i, record, role, text: dict(
            record=record, turn_id=str(i), role=role, id=f'{i}-{role}', timestamp=f'2026-01-01T00:0{i}:00.000Z',
            provider='stub', model='stub', text=text)
        rows = [dict(record='branch', format=1, branch_id=name, created_at='2026-01-01T00:00:00.000Z', parent=parent),
                turn(1, 'prompt', 'user', 'Fictional question'), turn(1, 'reply', 'assistant', 'Fictional answer')]
        write = lambda extra=b'': path.write_bytes(b''.join(json.dumps(r).encode() + b'\n' for r in rows) + extra)
        out = self.root / 'feed'
        out.mkdir()

        def ingest():
            counts = make_synthetic.defaultdict(int)
            data = continuation_source.render(path, 'ds', 'box')
            with patch.object(feeds, 'SOURCES', feeds.SOURCES | {continuation_source.SOURCE}):
                digest, size = feeds.index(out, 'ds', 'box', [data], counts)
            items = json.loads((out / 'indexes' / (digest + '.json')).read_bytes())['items']
            return digest, size, items, counts

        write()
        first = ingest()
        self.assertEqual(first[1], 1)
        again = ingest()
        self.assertEqual(again[0], first[0])
        self.assertEqual(again[3]['staged'], 0)
        # An unfinished turn and a cut-off line change nothing.
        rows.append(turn(2, 'prompt', 'user', 'Unfinished'))
        write(b'{"record":"rep')
        self.assertEqual(ingest()[0], first[0])
        # A finished turn is a new revision of the same item, and the old object stays.
        rows.append(turn(2, 'reply', 'assistant', 'Second answer'))
        write()
        third = ingest()
        self.assertEqual(third[2].keys(), first[2].keys())
        self.assertNotEqual(third[0], first[0])
        key, = first[2]
        self.assertEqual(key, pilot.digest(pilot.encode([continuation_source.SOURCE, name])))
        self.assertTrue((out / 'objects' / (first[2][key]['jsonl'] + '.jsonl')).is_file())
        with self.assertRaisesRegex(ValueError, 'another owner'):
            continuation_source.read_branch(path, 'ab')


if __name__ == '__main__':
    unittest.main()
