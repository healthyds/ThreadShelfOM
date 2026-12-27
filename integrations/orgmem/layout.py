"""The reader-vault layout that QMD indexes, restated as pure functions.

This mirrors `contrib/reader_trial.py` in OrgMem. `test_orgmem.py` compares the two
byte for byte when ORGMEM_REPO is set, so drift fails a test instead of silently
moving a passage to the wrong message.
"""
import hashlib
import json
import re

SCOPES = ('conversations', 'documents', 'artifacts', 'retrieval')
START = 'Start_here.md'
HOME_LINK = f'[[{START}|Start here]]'
PART_CHARS = 1_000_000
HASH = re.compile('[0-9a-f]{64}')
NOTE = re.compile(r'.*-([0-9a-f]{16})(?:-([0-9]+))?\.md')
RASTER = {'.png', '.jpg', '.jpeg', '.gif', '.webp'}
TEXT = {'.txt', '.md', '.html', '.csv', '.json', '.py', '.js'}


def check(ok, message):
    if not ok:
        raise ValueError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def short(identity):
    return sha(identity.encode())[:16]


def one_line(value):
    return ' '.join(str(value or '').split())


def slug(value):
    return re.sub('[^a-z0-9_-]+', '_', value.lower())[:56].strip('_-') or 'note'


def inert(value):
    return value.replace('\0', ' ').replace('<', '&lt;').replace('![', '&#33;[').replace('[[', '&#91;[')


def link(path, label):
    text = inert(one_line(label)).replace('|', ' ').replace(']', ' ').replace('[', ' ')
    return f'[[{path}|{text[:140]}]]'


def chunks(body):
    return [body[i:i + PART_CHARS] for i in range(0, len(body), PART_CHARS)] or ['']


def note_paths(scope, title, identity, count, group='', date=''):
    stem = '-'.join(filter(None, (date, slug(title), short(identity))))
    return ['/'.join(filter(None, (scope, group, stem + (f'-{i+1}' if count > 1 else '') + '.md')))
            for i in range(count)]


def note_prefix(title, paths, i):
    nav = []
    if i:
        nav.append(link(paths[i - 1], 'Previous part'))
    if i + 1 < len(paths):
        nav.append(link(paths[i + 1], 'Next part'))
    return f'# {inert(one_line(title))}\n\n' + ' · '.join(nav) + '\n\n'


def conversation(raw, origin, owner):
    """Return (title, group, date, body without related material, message start offsets)."""
    meta, *messages = [json.loads(row) for row in raw.splitlines()]
    check(meta['owner'] == owner and meta['message_count'] == len(messages), 'Transcript identity mismatch.')
    provider = meta['source']
    date = (meta.get('started_at') or '')[:10]
    if not re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}', date):
        date = 'undated'
    title = one_line(meta.get('title')) or next(
        (one_line(m['text'])[:110] for m in messages if m['role'] == 'user'), 'Conversation')
    title = title[:180]
    fields = [date, provider, origin, one_line(meta.get('project')), str(len(messages)) + ' messages']
    body = inert(' · '.join(filter(None, fields))) + '\n\n' + HOME_LINK
    starts = []
    for m in messages:
        starts.append(len(body) + 2)
        body += ('\n\n## ' + inert(one_line(m['role']).capitalize()) +
                 ((' · ' + inert(one_line(m['model']))) if m.get('model') else '') +
                 '\n\n' + inert(m['text']))
    return meta, title, slug(provider) + '/' + slug(origin), date, body, starts
