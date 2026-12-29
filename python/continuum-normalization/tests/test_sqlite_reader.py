"""Compare SQLite snapshot scoring with direct offline traversal on a small file fixture."""

from hashlib import sha256
from io import BytesIO
import json
import os
import sqlite3
import tempfile
import unittest

from dsh_continuum_normalization.ngrams import document_windows, ngrams
from dsh_continuum_normalization.ranking import ORDERS
from dsh_continuum_normalization.sqlite_reader import SqliteSnapshotReader


class NoFetchallCursor:
    """Allow row-by-row reads while rejecting whole-result materialization."""

    def __init__(self, cursor: sqlite3.Cursor) -> None:
        self._cursor = cursor

    def __iter__(self):
        return iter(self._cursor)

    def fetchone(self):
        return self._cursor.fetchone()

    def fetchall(self):
        raise AssertionError('query must not call fetchall')


class NoFetchallConnection:
    """Borrow a real SQLite connection without letting the reader close it."""

    def __init__(self, connection: sqlite3.Connection) -> None:
        self._connection = connection

    def execute(self, sql: str, parameters: object = ()) -> NoFetchallCursor:
        return NoFetchallCursor(self._connection.execute(sql, parameters))

    def close(self) -> None:
        pass


def create_schema(connection: sqlite3.Connection) -> None:
    """Create the physical tables frozen by the plan (total_len_N / len_N columns)."""
    connection.executescript(
        """
        CREATE TABLE bm25_users (user_id TEXT, algorithm_version TEXT, unicode_version TEXT, regex_version TEXT,
                                 snapshot_version INTEGER, PRIMARY KEY (user_id, algorithm_version));
        CREATE TABLE bm25_corpus (user_id TEXT, scope TEXT, algorithm_version TEXT, document_count INTEGER,
                                  total_len_2 INTEGER, total_len_3 INTEGER, total_len_4 INTEGER,
                                  total_len_5 INTEGER, total_len_6 INTEGER, total_len_7 INTEGER, total_len_8 INTEGER,
                                  PRIMARY KEY (user_id, scope, algorithm_version));
        CREATE TABLE bm25_documents (user_id TEXT, scope TEXT, algorithm_version TEXT, record_id TEXT, revision INTEGER,
                                     kind TEXT, status TEXT, dedup_key TEXT, write_id TEXT, attempt_id TEXT,
                                     origin TEXT, created_at INTEGER, len_2 INTEGER, len_3 INTEGER, len_4 INTEGER,
                                     len_5 INTEGER, len_6 INTEGER, len_7 INTEGER, len_8 INTEGER,
                                     UNIQUE (user_id, record_id, revision));
        CREATE TABLE bm25_postings (user_id TEXT, scope TEXT, algorithm_version TEXT, window_order INTEGER,
                                    term TEXT, record_id TEXT, revision INTEGER, tf INTEGER, spans_json TEXT,
                                    PRIMARY KEY (user_id, scope, algorithm_version, window_order, term, record_id, revision));
        CREATE TABLE bm25_doc_freq (user_id TEXT, scope TEXT, algorithm_version TEXT, window_order INTEGER,
                                    term TEXT, document_count INTEGER,
                                    PRIMARY KEY (user_id, scope, algorithm_version, window_order, term));
        CREATE TABLE bm25_sources (user_id TEXT, scope TEXT, record_id TEXT, revision INTEGER, ordinal INTEGER,
                                   session_id TEXT, event_seq INTEGER, time INTEGER, turn INTEGER, step INTEGER,
                                   root_session_id TEXT, partition TEXT,
                                   PRIMARY KEY (user_id, record_id, revision, ordinal));
        CREATE TABLE bm25_tags (user_id TEXT, scope TEXT, record_id TEXT, revision INTEGER, taxonomy_hash TEXT,
                                taxonomy_version TEXT, tags_json TEXT, complete INTEGER,
                                PRIMARY KEY (user_id, record_id, revision));
        CREATE TABLE bm25_checkpoints (user_id TEXT, checkpoint_id TEXT, status TEXT, source_seq INTEGER,
                                       PRIMARY KEY (user_id, checkpoint_id));
        """
    )


def index_record(connection: sqlite3.Connection, user: str, scope: str, name: str, content: str,
                 revision: int = 1, status: str = 'active', kind: str = 'fact', origin: str = 'user-message',
                 created_at: int = 1000, tags: list[str] | None = None, taxonomy: tuple[str, str] | None = None,
                 source: dict | None = None) -> None:
    algorithm = 'v1'
    windows = document_windows(content, max_grams=10_000)
    lengths = [windows.lengths[order] for order in ORDERS]
    connection.execute(
        'INSERT INTO bm25_documents VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        (user, scope, algorithm, name, revision, kind, status, name, 'w', 'a', origin, created_at, *lengths))
    for (order, term), (frequency, spans) in windows.postings.items():
        connection.execute('INSERT INTO bm25_postings VALUES (?,?,?,?,?,?,?,?,?)',
                           (user, scope, algorithm, order, term, name, revision, frequency,
                            '[%s]' % ','.join(f'{{"start":{start},"end":{end}}}' for start, end in spans)))
        existing = connection.execute(
            'SELECT document_count FROM bm25_doc_freq WHERE user_id = ? AND scope = ? AND window_order = ? AND term = ?',
            (user, scope, order, term),
        ).fetchone()
        connection.execute('INSERT OR REPLACE INTO bm25_doc_freq VALUES (?,?,?,?,?,?)',
                           (user, scope, algorithm, order, term, (existing[0] if existing else 0) + 1))
    if source is not None:
        connection.execute('INSERT INTO bm25_sources VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
                           (user, scope, name, revision, 0, source.get('sessionId', 's'), source.get('eventSeq', 1),
                            source.get('time', 1000), source.get('turn'), source.get('step'),
                            source.get('rootSessionId'), source.get('partition')))
    if tags is not None and taxonomy is not None:
        import json
        connection.execute('INSERT INTO bm25_tags VALUES (?,?,?,?,?,?,?,?)',
                           (user, scope, name, revision, taxonomy[0], taxonomy[1], json.dumps(tags), 1))


def publish(connection: sqlite3.Connection, user: str, version: str, snapshot: int) -> None:
    connection.execute('INSERT OR REPLACE INTO bm25_users VALUES (?,?,?,?,?)', (user, version, '16.0', '1', snapshot))
    for scope in {row[0] for row in connection.execute('SELECT DISTINCT scope FROM bm25_documents WHERE user_id = ?', (user,))}:
        count, *totals = connection.execute(
            'SELECT COUNT(*), ' + ', '.join(f'COALESCE(SUM(len_{order}), 0)' for order in ORDERS) +
            " FROM bm25_documents WHERE user_id = ? AND scope = ? AND status = 'active'", (user, scope),
        ).fetchone()
        connection.execute('INSERT OR REPLACE INTO bm25_corpus VALUES (?,?,?,?,?,?,?,?,?,?,?)',
                           (user, scope, version, count, *totals))


class SqliteReaderTest(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = os.path.join(directory.name, 'index.sqlite')
        self.connection = sqlite3.connect(self.path)
        self.addCleanup(self.connection.close)
        create_schema(self.connection)
        index_record(self.connection, 'user', 'work', 'a', 'red green blue yellow', source={'eventSeq': 1})
        index_record(self.connection, 'user', 'work', 'b', 'red green blue 中 blue yellow', source={'eventSeq': 2})
        index_record(self.connection, 'user', 'work', 'c', 'red green 中 green blue 中 blue yellow', source={'eventSeq': 3})
        index_record(self.connection, 'user', 'private', 'z', 'red green blue yellow', source={'eventSeq': 4})
        index_record(self.connection, 'other', 'work', 'a', 'red green blue yellow', source={'eventSeq': 5})
        publish(self.connection, 'user', 'v1', 7)
        publish(self.connection, 'other', 'v1', 1)
        self.connection.commit()
        self.reader = SqliteSnapshotReader(self.path)

    def selector(self, **overrides: object) -> dict:
        query = ngrams('red green blue yellow', max_grams=100)
        base = {'userPartition': 'user', 'algorithmVersion': 'v1', 'indexPath': self.path, 'scopes': ['work'],
                'snapshotVersion': 7, 'queryNgrams': query,
                'recallNgrams': list({(gram.order, gram.text): gram for gram in query}.values()),
                'candidates': [('a', 1), ('b', 1), ('c', 1), ('z', 1)]}
        return {**base, **overrides}

    def test_fork_frequencies_seek_terms_instead_of_walking_the_user_index(self) -> None:
        from dsh_continuum_normalization.history_index import _install_views

        db = self.connection
        db.execute("ATTACH DATABASE ':memory:' AS history")
        db.execute('CREATE TEMP TABLE grants (original TEXT PRIMARY KEY, target TEXT UNIQUE, session TEXT)')
        db.execute("INSERT INTO grants VALUES ('base', 'branch', 'child')")
        for table in ('bm25_documents', 'bm25_doc_freq', 'bm25_postings', 'bm25_tags', 'bm25_sources', 'bm25_corpus'):
            schema = db.execute('SELECT sql FROM sqlite_master WHERE name=?', (table,)).fetchone()[0]
            db.execute(schema.replace('CREATE TABLE ', 'CREATE TABLE history.'))
        db.execute("INSERT INTO history.bm25_doc_freq VALUES ('user','base','v1',2,'needle',2)")
        db.execute("INSERT INTO history.bm25_postings VALUES ('user','base','v1',2,'needle','a',1,1,'[]')")
        db.executemany("INSERT INTO history.bm25_doc_freq VALUES ('user','base','v1',2,?,1)",
                       ((f'unrelated-{i}',) for i in range(10000)))
        db.executemany("INSERT INTO history.bm25_postings VALUES ('user','base','v1',2,?,'x',1,1,'[]')",
                       ((f'unrelated-{i}',) for i in range(10000)))
        _install_views(db)
        steps = []
        db.set_progress_handler(lambda: steps.append(1) or 0, 100)
        terms = ['needle', *(f'missing-{i}' for i in range(48))]
        scopes = ['branch', *(f'empty-{i}' for i in range(5))]
        rows = list(db.execute('SELECT term, document_count FROM bm25_doc_freq WHERE user_id=? AND algorithm_version=? '
                               f'AND window_order=? AND term IN ({",".join("?" for _ in terms)}) '
                               'AND scope IN (?,?,?,?,?,?)', ('user', 'v1', 2, *terms, *scopes)))
        db.set_progress_handler(None, 0)
        self.assertCountEqual(rows, [('needle', 2), ('needle', -1)])
        self.assertLess(len(steps), 100, 'A scoped term batch must not visit all unrelated postings and frequencies')

    def test_reads_one_snapshot_and_only_authorized_scopes(self) -> None:
        snapshot = self.reader.read(self.selector())
        self.assertEqual(snapshot.snapshot_version, 7)
        self.assertEqual(snapshot.document_count, 3)
        self.assertEqual(sorted(snapshot.documents), [('a', 1), ('b', 1), ('c', 1)])
        self.assertEqual(snapshot.total_lengths[2], 9)
        self.assertEqual(snapshot.document_freq[2][('word', 'red green')], 3)

    def test_matches_direct_traversal_ranking(self) -> None:
        result = self.reader.rank(self.selector())
        self.assertEqual(result['snapshotVersion'], 7)
        self.assertEqual([row['recordId'] for row in result['fusedCases']], ['a', 'c', 'b'])
        self.assertEqual([row['fusedRank'] for row in result['fusedCases']], [1, 1, 3])
        self.assertAlmostEqual(result['fusedCases'][0]['fusedScore'], 1 / 61)
        self.assertAlmostEqual(result['fusedCases'][2]['fusedScore'], 1 / 62)
        self.assertEqual(result['unranked'], [{'recordId': 'z', 'revision': 1, 'reason': 'no-window-match'}])

    def test_stored_postings_preserve_tf_and_original_spans(self) -> None:
        result = self.reader.rank(self.selector())
        row = next(row for row in result['rankedRoutes'][2] if row['recordId'] == 'a')
        self.assertEqual(row['sourceSpans'], [(0, 9), (4, 14), (10, 21)])

    def test_stale_snapshot_version_is_rejected(self) -> None:
        with self.assertRaisesRegex(ValueError, 'not the committed snapshot'):
            self.reader.read(self.selector(snapshotVersion=6))

    def test_scoped_draft_cost_does_not_follow_unrelated_session_count(self) -> None:
        self.connection.executescript('''
            ALTER TABLE bm25_documents ADD COLUMN complete INTEGER DEFAULT 1;
            ALTER TABLE bm25_documents ADD COLUMN supersedes TEXT;
            CREATE INDEX bm25_documents_active ON bm25_documents(user_id, scope, algorithm_version, status);
            CREATE INDEX bm25_sources_scope_time ON bm25_sources(user_id, scope, time);
            CREATE INDEX bm25_checkpoints_pending ON bm25_checkpoints(user_id, status, source_seq);
        ''')
        rows = [['user', 'v1'], ['work']]
        for seq, name in enumerate('abc', start=1):
            rows.append([name, 1, name, 'fact', 'user-message', 1000, 1, None,
                         0, 's', seq, 1000, None, None, None, None, None, None, None, None])
        digest = sha256(''.join(json.dumps(row, separators=(',', ':')) + '\n' for row in rows).encode()).hexdigest()
        selector = self.selector(scopeFingerprint=digest)
        groups = {'metadata': [{'kinds': ['fact']}, {'recentBy': 'eventSeq'}]}
        reader = self.reader
        reader._connect = lambda: NoFetchallConnection(self.connection)

        def measured():
            ticks = 0

            def count() -> int:
                nonlocal ticks
                ticks += 1
                return 0

            self.connection.set_progress_handler(count, 100)
            try:
                result = reader.draft(selector, selector['queryNgrams'], groups, {'maxPool': 10, 'rrfK': 60})
            finally:
                self.connection.set_progress_handler(None, 0)
            return result, ticks

        expected, baseline = measured()
        self.assertEqual({r['recordId'] for r in expected['candidateKeys']}, set('abc'))
        # Populate the same user's other scopes without changing the authorized snapshot.
        self.connection.executemany(
            "INSERT INTO bm25_documents(user_id,scope,algorithm_version,record_id,revision,status) "
            "VALUES ('user',?,'v1',?,1,'active')", [(f'other-{i}', f'x{i}') for i in range(4000)])
        self.connection.execute("INSERT INTO bm25_sources(user_id,scope,record_id,revision,ordinal) "
                                "SELECT user_id,scope,record_id,revision,0 FROM bm25_documents WHERE scope LIKE 'other-%'")
        self.connection.execute("INSERT INTO bm25_checkpoints SELECT user_id,record_id,'committed',1 "
                                "FROM bm25_documents WHERE scope LIKE 'other-%'")
        self.connection.commit()
        actual, loaded = measured()
        self.assertEqual(actual, expected)
        # Allow index depth and SQLite version differences, not thousands of unrelated rows.
        self.assertLess(loaded, 2 * baseline + 20)

    def test_scoped_ranking_accepts_only_unchanged_authorized_rows(self) -> None:
        from dsh_continuum_normalization.worker import serve

        self.connection.executescript('ALTER TABLE bm25_documents ADD COLUMN complete INTEGER DEFAULT 1;'
                                      'ALTER TABLE bm25_documents ADD COLUMN supersedes TEXT;')
        self.connection.execute("UPDATE bm25_documents SET status = 'deactivated' WHERE record_id = 'z'")
        self.connection.execute("UPDATE bm25_users SET snapshot_version = 8 WHERE user_id = 'user'")
        self.connection.commit()
        # Independent canonical bytes for the three records in work; no rows from private or other users.
        rows = [['user', 'v1'], ['work']]
        for seq, name in enumerate('abc', start=1):
            rows.append([name, 1, name, 'fact', 'user-message', 1000, 1, None,
                         0, 's', seq, 1000, None, None, None, None, None, None, None, None])
        fingerprint = sha256(''.join(json.dumps(row, separators=(',', ':')) + '\n' for row in rows).encode()).hexdigest()

        def rank(**overrides: object) -> dict:
            selector = dict(userPartition='user', algorithmVersion='v1', indexPath=self.path, scopes=['work'],
                            snapshotVersion=7, scopeFingerprint=fingerprint)
            selector.update(overrides)
            limits = dict(maxPool=16, rrfK=60, bm25K1=1.2, bm25B=0.75, maxQueryTermsPerStatement=32,
                          queryCacheEntries=64, maxPostingRows=1000, maxSourceSpansPerTerm=8)
            params = dict(version=1, selector=selector, query='red green', candidateGroups={'metadata': []}, limits=limits)
            frame = dict(jsonrpc='2.0', id=1, method='continuum.rankStored', params=params)
            reply = BytesIO()
            serve(BytesIO(json.dumps(frame).encode() + b'\n'), reply, max_frame_bytes=65536, max_grams=1000)
            return json.loads(reply.getvalue())

        result = rank()['result']
        self.assertEqual(result['snapshotVersion'], 7)
        self.assertEqual({row['recordId'] for row in result['candidateKeys']}, set('abc'))
        stale = {'code': -32041, 'message': 'Continuum snapshot changed'}
        self.assertEqual(rank(scopes=['work', 'empty'])['error'], stale)
        self.assertEqual(rank(snapshotVersion=9)['error'], stale)
        self.assertEqual(rank(snapshotVersion=8, scopeFingerprint='0' * 64)['error'], stale)
        for invalid in [None, True, -1, 2 ** 53, '7']:
            self.assertEqual(rank(snapshotVersion=invalid)['error']['code'], -32602)
        for invalid in [None, 0, fingerprint.upper(), fingerprint[:-1]]:
            self.assertEqual(rank(scopeFingerprint=invalid)['error']['code'], -32602)
        for change in ["UPDATE bm25_sources SET event_seq = 12 WHERE record_id = 'b'",
                       "UPDATE bm25_documents SET status = 'deactivated' WHERE record_id = 'b'",
                       "INSERT INTO bm25_tags VALUES ('user','work','b',1,'hash','v1','[]',1)"]:
            self.connection.execute(change)
            self.connection.commit()
            self.assertEqual(rank()['error'], stale)
            # Restore the fixture before testing the next independent change.
            self.connection.execute("UPDATE bm25_sources SET event_seq = 2 WHERE record_id = 'b'")
            self.connection.execute("UPDATE bm25_documents SET status = 'active' WHERE record_id = 'b'")
            self.connection.execute("DELETE FROM bm25_tags WHERE record_id = 'b'")
            self.connection.commit()
            self.assertEqual(rank()['result']['snapshotVersion'], 7)

    def test_unknown_user_algorithm_or_scope_fails_loudly(self) -> None:
        with self.assertRaisesRegex(ValueError, 'No index snapshot'):
            self.reader.read(self.selector(algorithmVersion='v2'))
        with self.assertRaisesRegex(ValueError, 'authorized scope'):
            self.reader.read(self.selector(scopes=[]))

    def test_tiny_chunk_size_still_reads_every_scope_and_term(self) -> None:
        tiny = SqliteSnapshotReader(self.path, max_variables=8)
        snapshot = tiny.read(self.selector(scopes=['work', 'private']))
        self.assertEqual(snapshot.document_count, 4)
        self.assertIn(('z', 1), snapshot.documents)
        self.assertEqual(snapshot.document_freq[2][('word', 'red green')], 4)

    def test_reads_holding_the_snapshot_survive_concurrent_commit(self) -> None:
        snapshot = self.reader.read(self.selector())
        writer = sqlite3.connect(self.path, isolation_level=None)
        try:
            index_record(writer, 'user', 'work', 'd', 'red green')
            publish(writer, 'user', 'v1', 8)
        finally:
            writer.close()
        self.assertEqual(self.reader.read(self.selector(snapshotVersion=8)).snapshot_version, 8)
        self.assertEqual(snapshot.document_count, 3)
        self.assertEqual(snapshot.snapshot_version, 7)

    def test_idf_is_lazy_and_cached_per_snapshot(self) -> None:
        snapshot = self.reader.read(self.selector())
        first = self.reader.idf(snapshot, 2, ('word', 'red green'))
        self.assertAlmostEqual(first, self.reader.idf(snapshot, 2, ('word', 'red green')))
        self.assertEqual(self.reader.idf(snapshot, 5, ('word', 'never queried')), 0.0)

    def test_snapshot_documents_contain_only_query_hits(self) -> None:
        index_record(self.connection, 'user', 'work', 'unrelated', 'completely different words')
        publish(self.connection, 'user', 'v1', 8)
        self.connection.commit()
        snapshot = self.reader.read(self.selector(snapshotVersion=8))
        self.assertIn(('a', 1), snapshot.documents)
        self.assertNotIn(('unrelated', 1), snapshot.documents)

    def test_active_status_is_required(self) -> None:
        self.connection.execute("UPDATE bm25_documents SET status = 'deactivated' WHERE record_id = 'b'")
        self.connection.commit()
        snapshot = self.reader.read(self.selector())
        self.assertNotIn(('b', 1), snapshot.documents)
        self.assertNotIn(('b', 1), snapshot.postings[2].get(('word', 'red green'), {}))

    def test_draft_returns_seven_direct_routes_and_frozen_shape(self) -> None:
        limits = {'maxPool': 16, 'maxRerankCandidates': 8, 'maxCandidates': 8, 'routeAbove': 1, 'rrfK': 60,
                  'bm25K1': 1.2, 'bm25B': 0.75, 'maxQueryTermsPerStatement': 500, 'queryCacheEntries': 256,
                  'maxPostingRows': 1000, 'maxSourceSpansPerTerm': 8, 'protectLexicalRecall': True}
        draft = self.reader.draft(self.selector(), self.selector()['queryNgrams'], {'metadata': []}, limits)
        self.assertEqual(draft['snapshotVersion'], 7)
        self.assertEqual([route['routeId'] for route in draft['directRoutes']], [str(order) for order in ORDERS])
        self.assertEqual(draft['metadataRoute']['routeId'], 'metadata')
        self.assertEqual(draft['metadataRoute']['rows'], [])
        self.assertIn('candidateKeys', draft)
        self.assertIn('unranked', draft)
        self.assertIn('budgetDrops', draft)
        self.assertIn('unsettled', draft)
        self.assertNotIn('l1Route', draft)
        self.assertEqual(draft['unranked'], [])
        self.assertEqual([row['key']['recordId'] for row in draft['directRoutes'][0]['rows']], ['a', 'b', 'c'])

    def test_metadata_route_unions_kinds_and_recent_capacity(self) -> None:
        limits = {'maxPool': 1, 'maxRerankCandidates': 8, 'maxCandidates': 8, 'routeAbove': 1, 'rrfK': 60,
                  'bm25K1': 1.2, 'bm25B': 0.75, 'maxQueryTermsPerStatement': 500, 'queryCacheEntries': 256,
                  'maxPostingRows': 1000, 'maxSourceSpansPerTerm': 8, 'protectLexicalRecall': True}
        groups = {'metadata': [{'kinds': ['fact'], 'recentBy': 'eventSeq'}, {'origins': ['user-message']}]}
        draft = self.reader.draft(self.selector(), self.selector()['queryNgrams'], groups, limits)
        self.assertEqual([row['key']['recordId'] for row in draft['metadataRoute']['rows']], ['a'])
        dropped = [drop for drop in draft['budgetDrops'] if drop['routeId'] == 'metadata']
        self.assertEqual({drop['key']['recordId'] for drop in dropped}, {'b', 'c'})
        self.assertEqual({drop['reason'] for drop in dropped}, {'route-capacity'})

    def test_l1_route_uses_same_taxonomy_and_untagged_compensation(self) -> None:
        self.connection.execute(
            "INSERT INTO bm25_tags VALUES ('user','work','a',1,'hash','v1','[\"decision\"]',1)")
        self.connection.execute(
            "INSERT INTO bm25_tags VALUES ('user','work','b',1,'old','v0','[\"decision\"]',1)")
        self.connection.execute("UPDATE bm25_documents SET created_at = 0 WHERE record_id = 'b'")
        self.connection.commit()
        limits = {'maxPool': 16, 'maxRerankCandidates': 8, 'maxCandidates': 8, 'routeAbove': 1, 'rrfK': 60,
                  'bm25K1': 1.2, 'bm25B': 0.75, 'maxQueryTermsPerStatement': 500, 'queryCacheEntries': 256,
                  'maxPostingRows': 1000, 'maxSourceSpansPerTerm': 8, 'protectLexicalRecall': True}
        groups = {'metadata': [], 'l1': {'taxonomy': {'version': 'v1', 'sha256': 'hash'},
                                         'selectedTagIds': ['decision'], 'untaggedLimit': 1,
                                         'status': 'settled'}}
        draft = self.reader.draft(self.selector(), self.selector()['queryNgrams'], groups, limits)
        l1 = {(row['key']['recordId'], row['key']['revision']) for row in draft['l1Route']['rows']}
        self.assertNotIn(('a', 1), l1)
        self.assertNotIn(('b', 1), l1)
        self.assertEqual(len(l1 & {('c', 1)}), 1)
        self.assertNotIn({'key': {'recordId': 'a', 'revision': 1}, 'reason': 'no-fusion-contribution'},
                      draft['unranked'])

    def test_l1_orders_across_scopes_and_compensates_unusable_tags(self) -> None:
        self.connection.execute("INSERT INTO bm25_tags VALUES ('user','work','a',1,'hash','v1','[\"decision\"]',1)")
        self.connection.execute("INSERT INTO bm25_tags VALUES ('user','private','z',1,'hash','v1','[\"decision\"]',1)")
        self.connection.execute("INSERT INTO bm25_tags VALUES ('user','work','b',1,'old','v0','[\"decision\"]',1)")
        self.connection.execute("UPDATE bm25_documents SET created_at = 1000 WHERE record_id = 'a'")
        self.connection.execute("UPDATE bm25_documents SET created_at = 5000 WHERE record_id = 'b'")
        self.connection.execute("UPDATE bm25_documents SET created_at = 4000 WHERE record_id = 'z'")
        self.connection.commit()
        selector = self.selector(scopes=['work', 'private'])
        group = {'taxonomy': {'version': 'v1', 'sha256': 'hash'},
                 'selectedTagIds': ['decision'], 'untaggedLimit': 0, 'status': 'settled'}
        labelled, _, drops = self.reader._read_l1(selector, group, 1)
        self.assertEqual(labelled, [('z', 1)])
        self.assertEqual([drop['key']['recordId'] for drop in drops], ['a'])

        group = {**group, 'untaggedLimit': 1}
        labelled, compensation, _ = self.reader._read_l1(selector, group, 2)
        self.assertEqual(labelled, [('z', 1), ('a', 1)])
        self.assertEqual(compensation, [])

        self.connection.execute("UPDATE bm25_tags SET tags_json = '[\"other\"]' WHERE record_id = 'z'")
        self.connection.commit()
        labelled, compensation, _ = self.reader._read_l1(selector, group, 2)
        self.assertEqual(labelled, [('a', 1)])
        self.assertEqual(compensation, [('b', 1)])

    def test_internal_metadata_and_l1_routes_use_seven_window_rrf(self) -> None:
        for record_id in ('a', 'b', 'c'):
            self.connection.execute(
                "INSERT INTO bm25_tags VALUES ('user','work',?,1,'hash','v1','[\"decision\"]',1)", (record_id,))
        self.connection.commit()
        limits = {'maxPool': 16, 'maxRerankCandidates': 8, 'maxCandidates': 8, 'routeAbove': 1, 'rrfK': 60,
                  'bm25K1': 1.2, 'bm25B': 0.75, 'maxQueryTermsPerStatement': 500, 'queryCacheEntries': 256,
                  'maxPostingRows': 1000, 'maxSourceSpansPerTerm': 8, 'protectLexicalRecall': True}
        groups = (
            ('metadataRoute', {'metadata': [{'kinds': ['fact']}]}),
            ('l1Route', {'metadata': [], 'l1': {'taxonomy': {'version': 'v1', 'sha256': 'hash'},
                                                'selectedTagIds': ['decision'], 'untaggedLimit': 0,
                                                'status': 'settled'}}),
        )
        for route_name, candidate_groups in groups:
            with self.subTest(route=route_name):
                draft = self.reader.draft(self.selector(), self.selector()['queryNgrams'], candidate_groups, limits)
                rows = draft[route_name]['rows']
                self.assertEqual([row['key']['recordId'] for row in rows], ['a', 'c', 'b'])
                self.assertEqual([row['rank'] for row in rows], [1, 1, 3])
                self.assertAlmostEqual(rows[0]['score'], 1 / 61)
                self.assertAlmostEqual(rows[2]['score'], 1 / 62)
                self.assertEqual(rows[0]['routeContributions'], {'3': 1 / 61})
                self.assertEqual(rows[1]['routeContributions'], {'2': 1 / 61})
                self.assertEqual(rows[2]['routeContributions'], {'3': 1 / 62})

    def test_draft_uses_one_snapshot_version_after_a_concurrent_commit(self) -> None:
        limits = {'maxPool': 16, 'maxRerankCandidates': 8, 'maxCandidates': 8, 'routeAbove': 1, 'rrfK': 60,
                  'bm25K1': 1.2, 'bm25B': 0.75, 'maxQueryTermsPerStatement': 500, 'queryCacheEntries': 256,
                  'maxPostingRows': 1000, 'maxSourceSpansPerTerm': 8, 'protectLexicalRecall': True}
        selector = self.selector()
        original = self.reader._read_metadata
        commit_blocked = []

        def write_during_metadata(*args: object) -> object:
            writer = sqlite3.connect(self.path, isolation_level=None)
            writer.execute('PRAGMA busy_timeout = 0')
            try:
                index_record(writer, 'user', 'work', 'd', 'red green')
                publish(writer, 'user', 'v1', 8)
                writer.commit()
            except sqlite3.OperationalError:
                commit_blocked.append(True)
                writer.rollback()
            finally:
                writer.close()
            return original(*args)

        self.reader._read_metadata = write_during_metadata  # type: ignore[method-assign]
        draft = self.reader.draft(selector, selector['queryNgrams'], {'metadata': []}, limits)
        self.assertEqual(commit_blocked, [True])
        self.assertEqual(draft['snapshotVersion'], 7)
        self.assertEqual({row['key']['recordId'] for route in draft['directRoutes'] for row in route['rows']},
                         {'a', 'b', 'c'})

    def test_metadata_and_l1_use_bounded_cursor_iteration(self) -> None:
        for record_id in ('a', 'b', 'c'):
            self.connection.execute(
                "INSERT INTO bm25_tags VALUES ('user','work',?,1,'hash','v1','[\"decision\"]',1)", (record_id,))
        self.connection.commit()
        limits = {'maxPool': 16, 'maxRerankCandidates': 8, 'maxCandidates': 8, 'routeAbove': 1, 'rrfK': 60,
                  'bm25K1': 1.2, 'bm25B': 0.75, 'maxQueryTermsPerStatement': 500, 'queryCacheEntries': 256,
                  'maxPostingRows': 1000, 'maxSourceSpansPerTerm': 8, 'protectLexicalRecall': True}
        cases = (
            ('metadataRoute', {'metadata': [{'kinds': ['fact']}]}),
            ('l1Route', {'metadata': [], 'l1': {'taxonomy': {'version': 'v1', 'sha256': 'hash'},
                                                'selectedTagIds': ['decision'], 'untaggedLimit': 0,
                                                'status': 'settled'}}),
        )
        original_connect = self.reader._connect
        try:
            for route_name, groups in cases:
                with self.subTest(route=route_name):
                    connection = NoFetchallConnection(self.connection)
                    self.reader._connect = lambda: connection
                    draft = self.reader.draft(self.selector(), self.selector()['queryNgrams'], groups, limits)
                    rows = draft[route_name]['rows']
                    self.assertEqual([row['key']['recordId'] for row in rows], ['a', 'c', 'b'])
        finally:
            self.reader._connect = original_connect

    def test_posting_row_limit_marks_the_first_unread_term_unsettled(self) -> None:
        limited = SqliteSnapshotReader(self.path, max_posting_rows=1)
        limits = {'maxPool': 16, 'maxRerankCandidates': 8, 'maxCandidates': 8, 'routeAbove': 1, 'rrfK': 60,
                  'bm25K1': 1.2, 'bm25B': 0.75, 'maxQueryTermsPerStatement': 500, 'queryCacheEntries': 256,
                  'maxPostingRows': 1, 'maxSourceSpansPerTerm': 8, 'protectLexicalRecall': True}
        draft = limited.draft(self.selector(), self.selector()['queryNgrams'], {'metadata': []}, limits)
        self.assertTrue(any(item['reason'] == 'max-posting-rows' and item['windowOrder'] == 2
                            for item in draft['unsettled']))

    def test_unsettled_checkpoint_is_reported(self) -> None:
        self.connection.execute("INSERT INTO bm25_checkpoints VALUES ('user','cp','pending',9)")
        self.connection.commit()
        limits = {'maxPool': 16, 'maxRerankCandidates': 8, 'maxCandidates': 8, 'routeAbove': 1, 'rrfK': 60,
                  'bm25K1': 1.2, 'bm25B': 0.75, 'maxQueryTermsPerStatement': 500, 'queryCacheEntries': 256,
                  'maxPostingRows': 1000, 'maxSourceSpansPerTerm': 8, 'protectLexicalRecall': True}
        snapshot = self.reader.read(self.selector())
        self.assertEqual(snapshot.unsettled, [{'fromEventSeq': 9, 'reason': 'checkpoint-pending'}])
