"""Prototype OrgMem source adapter for ThreadShelf continuations.

It turns one append-only branch file into the normalized session OrgMem already
collects. The branch ID is the session ID, so the existing feed key
`digest([source, session_id])` makes ingestion exactly-once: reading an unchanged
branch gives identical bytes, and new turns give a new revision of the same session.
"""
import json
from pathlib import Path
import re

SOURCE = 'threadshelf-continuation'
BRANCH = re.compile(r'cont-[0-9a-f]{32}')


def read_branch(path, owner):
    """Return (header, finished exchanges, whether a turn is unfinished)."""
    path = Path(path)
    if path.is_symlink() or not path.is_file() or not BRANCH.fullmatch(path.stem):
        raise ValueError('Unexpected continuation file.')
    rows = []
    for line in path.read_bytes().split(b'\n'):
        try:
            rows.append(json.loads(line)) if line else None
        except ValueError:
            pass  # A cut-off write. Its turn stays unfinished and is not collected.
    head = rows[0] if rows else {}
    if (head.get('record'), head.get('format'), head.get('branch_id')) != ('branch', 1, path.stem):
        raise ValueError('Unexpected continuation header.')
    if head['parent']['owner'] != owner:
        raise ValueError('Continuation belongs to another owner.')
    prompt, turns = None, []
    for row in rows[1:]:
        if row['record'] == 'prompt':
            prompt = row
        elif row['record'] == 'reply' and prompt and prompt['turn_id'] == row['turn_id']:
            turns += [prompt, row]
            prompt = None
    return head, turns, prompt is not None


def session(path, owner):
    """Build an orgmem.model.Session of finished turns, or None if there are none yet."""
    from orgmem.model import PROMPT, RESPONSE, Message, Session
    head, turns, _ = read_branch(path, owner)
    if not turns:
        return None, head['parent']
    result = Session(SOURCE, head['branch_id'], client='ThreadShelf', started_at=head['created_at'],
                     title='Continuation of ' + head['parent']['chat'])
    for row in turns:
        user = row['role'] == 'user'
        result.messages.append(Message(row['role'], PROMPT if user else RESPONSE, row['text'], id=row['id'],
                                       timestamp=row['timestamp'], model=None if user else row['model']))
        if not user:
            result.add_model(row['model'])
    return result, head['parent']


def render(path, owner, device):
    """Normalized JSONL bytes with the parent reference in the session record."""
    from orgmem import render as orgmem_render
    from orgmem.native_alerts import count_possible_secrets
    item, parent = session(path, owner)
    if item is None:
        return None
    count = sum(count_possible_secrets(m.text for m in item.messages).values())
    meta = orgmem_render.metadata(item, owner, device, count)
    meta['parent'] = {k: v for k, v in parent.items() if k != 'path'}
    return orgmem_render.render_jsonl(meta, item).encode()
