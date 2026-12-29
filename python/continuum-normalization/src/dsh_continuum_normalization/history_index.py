"""Read an immutable BM25 history through an authorized branch's SQLite connection."""

from collections.abc import Mapping
from functools import lru_cache
from hashlib import file_digest
from pathlib import Path
import sqlite3
import stat

from .ranking import ORDERS


def _identity(path: Path) -> tuple[int, ...]:
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o222:
        raise ValueError('History index must be read-only')
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


@lru_cache(maxsize=1)
def _digest(path: Path, identity: tuple[int, ...]) -> str:
    """Reuse verification only while the current immutable file retains the same metadata."""
    with path.open('rb') as source:
        actual = file_digest(source, 'sha256').hexdigest()
    if identity != _identity(path):
        raise ValueError('History index changed during verification')
    return actual


def attach_history(db: sqlite3.Connection, selector: Mapping) -> None:
    """Map only the branch's authorized history. Reject changed sources before reading any ranking input."""
    base = selector['historyBase']
    if not isinstance(base, dict) or not all(isinstance(base.get(name), str) and base[name]
                                             for name in ('path', 'sha256', 'sessionId', 'sourceSessionId')):
        raise ValueError('Invalid history index')
    source, target = base['sourceSessionId'], base['sessionId']
    scopes = base.get('scopes')
    if (source == target or target != selector.get('currentSessionId') or 'scopeFingerprint' not in selector
            or not isinstance(scopes, list) or not scopes
            or not all(isinstance(pair, list) and len(pair) == 2 and all(isinstance(v, str) and v for v in pair)
                       for pair in scopes)):
        raise ValueError('Invalid history index grants')
    path = Path(base['path']).absolute()
    identity = _identity(path)
    if _digest(path, identity) != base['sha256']:
        raise ValueError('History index digest mismatch')
    db.execute('ATTACH DATABASE ? AS history', (f'{path.as_uri()}?mode=ro&immutable=1',))
    user = selector['userPartition']
    if (_identity(path) != identity or db.execute('PRAGMA history.application_id').fetchone() != (0x4453424D,)
            or db.execute('PRAGMA history.user_version').fetchone() != (5,)
            or not db.execute('SELECT 1 FROM history.bm25_users AS h JOIN main.bm25_users AS d '
                              'USING (user_id, algorithm_version, unicode_version, regex_version) '
                              'WHERE h.user_id=? AND h.algorithm_version=?', (user, selector['algorithmVersion'])).fetchone()):
        raise ValueError('Incompatible history index')
    db.execute('CREATE TEMP TABLE grants (original TEXT PRIMARY KEY, target TEXT NOT NULL UNIQUE, session TEXT NOT NULL)')
    db.executemany('INSERT INTO grants VALUES (?, ?, ?)', ((before, after, target) for before, after in scopes))
    if db.execute('''
        SELECT 1 FROM history.bm25_sources s WHERE s.user_id <> ? OR s.session_id <> ?
          OR (s.root_session_id IS NOT NULL AND s.root_session_id <> ?)
          OR (s.partition IS NOT NULL AND s.partition <> s.scope)
        UNION ALL SELECT 1 FROM history.bm25_documents d WHERE d.user_id <> ?
          OR d.scope NOT IN (SELECT original FROM grants) OR d.complete <> 1
          OR NOT EXISTS (SELECT 1 FROM history.bm25_sources s WHERE s.user_id=d.user_id
            AND s.record_id=d.record_id AND s.revision=d.revision AND s.scope=d.scope)
        UNION ALL SELECT 1 FROM history.bm25_checkpoints WHERE status <> 'committed'
        UNION ALL SELECT 1 FROM main.bm25_sources WHERE user_id <> ? OR session_id <> ?
          OR scope NOT IN (SELECT target FROM grants)
        UNION ALL SELECT 1 FROM main.bm25_tags WHERE user_id <> ? OR scope NOT IN (SELECT target FROM grants)
        UNION ALL SELECT 1 FROM main.bm25_documents d WHERE d.user_id <> ? OR d.scope NOT IN (SELECT target FROM grants)
          OR (d.status='active' AND NOT EXISTS (SELECT 1 FROM main.bm25_sources s WHERE s.user_id=d.user_id
            AND s.record_id=d.record_id AND s.revision=d.revision AND s.scope=d.scope)) LIMIT 1
    ''', (user, source, source, user, user, target, user, user)).fetchone():
        raise ValueError('Incomplete or unauthorized history index')
    _install_views(db)


def _install_views(db: sqlite3.Connection) -> None:
    # Scope keys and source coordinates must match the host's scoped fingerprint before any candidate is ranked.
    visible = 'NOT EXISTS (SELECT 1 FROM main.bm25_documents d WHERE d.user_id=h.user_id AND d.record_id=h.record_id)'

    def project(table: str, columns: str, condition: str = visible) -> None:
        # Resolve the scope before looking up a term, even when SQLite flattens a UNION against the private tables.
        db.execute(f'''CREATE TEMP VIEW {table} AS SELECT * FROM main.{table} UNION ALL
            SELECT h.user_id, g.target, {columns} FROM grants g CROSS JOIN history.{table} h ON g.original=h.scope
            WHERE {condition}''')

    project('bm25_documents', '''h.algorithm_version, h.record_id, h.revision, h.kind, h.status, h.dedup_key,
        h.write_id, h.attempt_id, h.origin, h.complete, h.unexamined_json, h.len_2, h.len_3, h.len_4, h.len_5,
        h.len_6, h.len_7, h.len_8, h.supersedes, h.created_at''')
    project('bm25_sources', '''h.record_id, h.revision, h.ordinal, g.session, h.event_seq, h.time, h.turn, h.step,
        CASE WHEN h.root_session_id IS NOT NULL THEN g.session END,
        CASE WHEN h.partition IS NOT NULL THEN g.target END''')
    project('bm25_tags', 'h.record_id, h.revision, h.taxonomy_hash, h.taxonomy_version, h.tags_json, h.complete',
            f'''{visible} AND NOT EXISTS (SELECT 1 FROM main.bm25_tags t WHERE t.user_id=h.user_id
                AND t.record_id=h.record_id AND t.revision=h.revision)''')
    project('bm25_postings', 'h.algorithm_version, h.window_order, h.term, h.record_id, h.revision, h.tf, h.spans_json')
    # The reader sums authorized statistics per query. Keep terms indexable instead of grouping all postings.
    totals = ', '.join(f'h.total_len_{order}' for order in ORDERS)
    removed = ', '.join(f'-h.len_{order}' for order in ORDERS)
    db.execute(f'''CREATE TEMP VIEW bm25_corpus AS SELECT * FROM main.bm25_corpus UNION ALL
        SELECT h.user_id, g.target, h.algorithm_version, h.document_count, {totals}
          FROM history.bm25_corpus h JOIN grants g ON g.original=h.scope UNION ALL
        SELECT h.user_id, g.target, h.algorithm_version, -1, {removed}
          FROM history.bm25_documents h JOIN grants g ON g.original=h.scope WHERE h.status='active' AND NOT ({visible})''')
    db.execute(f'''CREATE TEMP VIEW bm25_doc_freq AS SELECT * FROM main.bm25_doc_freq UNION ALL
        SELECT h.user_id, g.target, h.algorithm_version, h.window_order, h.term, h.document_count
          FROM grants g CROSS JOIN history.bm25_doc_freq h ON g.original=h.scope UNION ALL
        SELECT h.user_id, g.target, h.algorithm_version, h.window_order, h.term, -1
          FROM grants g CROSS JOIN history.bm25_postings h ON g.original=h.scope WHERE NOT ({visible})''')
