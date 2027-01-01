"""Read one authorized SQLite snapshot and rank it without loading the corpus into Python."""

from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from hashlib import sha256
import json
from math import log1p
import re
import sqlite3

from .history_index import attach_history
from .ranking import Fused, Gram, Match, ORDERS, RecordKey, Term, competition, fuse_records, score_windows

WINDOW_COLUMNS = tuple(f'total_len_{order}' for order in ORDERS)
LENGTH_COLUMNS = tuple(f'len_{order}' for order in ORDERS)


@dataclass(frozen=True, slots=True)
class SnapshotRow:
    """One active document revision and its per-window length inside the authorized scopes."""

    key: RecordKey
    scope: str
    lengths: dict[int, int]
    kind: str
    origin: str
    created_at: int


@dataclass(frozen=True, slots=True)
class Snapshot:
    """Every statistic one query needs, all read from a single transaction."""

    user_partition: str
    algorithm_version: str
    snapshot_version: int
    document_count: int
    total_lengths: dict[int, int]
    documents: dict[RecordKey, SnapshotRow]
    document_freq: dict[int, dict[Term, int]]
    postings: dict[int, dict[Term, dict[RecordKey, tuple[int, list[tuple[int, int]]]]]]
    unsettled: list[dict] = field(default_factory=list)

    @property
    def lengths(self) -> dict[int, dict[RecordKey, int]]:
        return {order: {key: row.lengths[order] for key, row in self.documents.items()} for order in ORDERS}


def _chunks(items: Sequence[object], size: int) -> Iterable[Sequence[object]]:
    if size < 1:
        raise ValueError('Chunk size must be positive')
    for start in range(0, len(items), size):
        yield items[start:start + size]


def _marks(values: Sequence[object]) -> str:
    return ','.join('?' * len(values))


def _term_texts(query: Sequence[Gram]) -> dict[int, dict[str, Term]]:
    """Map each stored term text back to its window-joined term; later duplicates win deterministically."""
    by_order: dict[int, dict[str, Term]] = {order: {} for order in ORDERS}
    for gram in query:
        by_order[gram.order].setdefault(gram.text, (gram.kind, gram.text))
    return by_order


def _spans(value: str | None) -> list[tuple[int, int]]:
    if not value:
        return []
    decoded = json.loads(value)
    return [(int(span['start']), int(span['end'])) for span in decoded]


def _cap_internal_route(route: dict, max_pool: int) -> list[dict]:
    """Apply one metadata/L1 route's item capacity after its internal fusion."""
    rows = route['rows']
    route['rows'] = rows[:max_pool]
    return [{'routeId': route['routeId'], 'key': row['key'], 'reason': 'route-capacity'}
            for row in rows[max_pool:]]


class SnapshotChanged(ValueError):
    """The caller must discard the old draft before reading a new snapshot."""


def _scope_fingerprint(connection: sqlite3.Connection, user: str, algorithm: str, scopes: Sequence[str]) -> str:
    """Hash the same ordered UTF-8 JSON lines as the store, inside the ranking transaction."""
    digest = sha256()
    encoder = json.JSONEncoder(ensure_ascii=False, separators=(',', ':'), allow_nan=False)

    def append(row: Sequence[object]) -> None:
        digest.update(encoder.encode(row).encode('utf-8'))
        digest.update(b'\n')

    append((user, algorithm))
    for scope in sorted(set(scopes), key=str.encode):
        append((scope,))
        for row in connection.execute(
            """
            SELECT d.record_id, d.revision, d.dedup_key, d.kind, d.origin, d.created_at, d.complete, d.supersedes,
                   s.ordinal, s.session_id, s.event_seq, s.time, s.turn, s.step, s.root_session_id, s.partition,
                   t.taxonomy_hash, t.taxonomy_version, t.tags_json, t.complete
            FROM bm25_documents d
            LEFT JOIN bm25_sources s ON s.user_id = d.user_id AND s.scope = d.scope
                AND s.record_id = d.record_id AND s.revision = d.revision
            LEFT JOIN bm25_tags t ON t.user_id = d.user_id AND t.scope = d.scope
                AND t.record_id = d.record_id AND t.revision = d.revision
            WHERE d.user_id = ? AND d.algorithm_version = ? AND d.scope = ? AND d.status = 'active'
            -- Unary + preserves the text value but prevents a user-wide index walk for ordering.
            ORDER BY +d.record_id COLLATE BINARY, d.revision, s.ordinal
            """, (user, algorithm, scope),
        ):
            append(row)
    return digest.hexdigest()


class SqliteSnapshotReader:
    """Open a read-only database and answer each query from one consistent snapshot."""

    def __init__(self, path: str, *, max_variables: int = 500, cache_entries: int = 256,
                 max_posting_rows: int = 1000) -> None:
        if max_variables < 8 or cache_entries < 1 or max_posting_rows < 1:
            raise ValueError('Expected at least eight SQL variables, one cache entry and one posting row')
        self._path = path
        self._max_variables = max_variables
        self._cache_entries = cache_entries
        self._max_posting_rows = max_posting_rows
        self._idf_cache: dict[tuple[str, str, int, int, str], float] = {}

    def _connect(self) -> sqlite3.Connection:
        return sqlite3.connect(f'file:{self._path}?mode=ro', uri=True, isolation_level=None)

    def _open_snapshot(self, selector: Mapping) -> sqlite3.Connection:
        if 'historyBase' not in selector:
            return self._connect()
        connection = self._connect()
        try:
            attach_history(connection, selector)
            self._idf_cache.clear()
            return connection
        except (OSError, sqlite3.Error, ValueError) as error:
            connection.close()
            raise ValueError('Invalid history index') from error

    def _read(self, connection: sqlite3.Connection, selector: Mapping) -> Snapshot:
        user = selector['userPartition']
        algorithm = selector['algorithmVersion']
        scopes = list(selector['scopes'])
        if not scopes:
            raise ValueError('A snapshot query requires at least one authorized scope')
        found = connection.execute(
            'SELECT snapshot_version FROM bm25_users WHERE user_id = ? AND algorithm_version = ?', (user, algorithm),
        ).fetchone()
        if found is None:
            raise ValueError('No index snapshot exists for this user and algorithm version')
        snapshot_version = int(found[0])
        requested = selector.get('snapshotVersion')
        if 'scopeFingerprint' in selector:
            fingerprint = selector['scopeFingerprint']
            if (type(requested) is not int or not 0 <= requested < 2**53
                    or not isinstance(fingerprint, str) or not re.fullmatch('[0-9a-f]{64}', fingerprint)):
                raise ValueError('Expected a scoped fingerprint and a nonnegative safe integer snapshot version')
            if requested > snapshot_version or fingerprint != _scope_fingerprint(connection, user, algorithm, scopes):
                raise SnapshotChanged('Requested scope no longer matches the committed snapshot')
            # Keep both ranking stages anchored to the same authorized view, not to unrelated writes.
            snapshot_version = requested
        elif requested is not None and int(requested) != snapshot_version:
            raise SnapshotChanged('Requested snapshotVersion is not the committed snapshot')
        count = 0
        totals = {order: 0 for order in ORDERS}
        for chunk in _chunks(scopes, self._max_variables - 3):
            for row in connection.execute(
                'SELECT document_count, ' + ', '.join(WINDOW_COLUMNS) + ' FROM bm25_corpus '
                'WHERE user_id = ? AND algorithm_version = ? AND scope IN (' + _marks(chunk) + ')',
                (user, algorithm, *chunk),
            ):
                count += int(row[0])
                for index, order in enumerate(ORDERS, 1):
                    totals[order] += int(row[index])
        documents: dict[RecordKey, SnapshotRow] = {}
        query = selector.get('queryNgrams', ())
        texts = _term_texts((*selector.get('recallNgrams', ()), *query))
        document_freq: dict[int, dict[Term, int]] = {order: {} for order in ORDERS}
        postings: dict[int, dict[Term, dict[RecordKey, tuple[int, list[tuple[int, int]]]]]] = {order: {} for order in ORDERS}
        unsettled = [{'fromEventSeq': int(row[0]), 'reason': f'checkpoint-{row[1]}'}
                     for row in connection.execute(
                         'SELECT source_seq, status FROM bm25_checkpoints '
                         "WHERE user_id = ? AND status IN ('pending', 'failed') ORDER BY source_seq", (user,))]
        posting_count = 0
        for order in ORDERS:
            terms = sorted(texts[order])
            if not terms:
                continue
            for term_chunk in _chunks(terms, max(1, (self._max_variables - 4) // (len(scopes) + 1))):
                scope_size = max(1, self._max_variables // (len(term_chunk) + 4))
                for scope_chunk in _chunks(scopes, min(len(scopes), scope_size) or 1):
                    arguments = (user, algorithm, order, *term_chunk, *scope_chunk)
                    for term, frequency in connection.execute(
                        'SELECT term, document_count FROM bm25_doc_freq WHERE user_id = ? AND algorithm_version = ? '
                        'AND window_order = ? AND term IN (' + _marks(term_chunk) + ') '
                        'AND scope IN (' + _marks(scope_chunk) + ')',
                        arguments,
                    ):
                        entry = texts[order][term]
                        document_freq[order][entry] = document_freq[order].get(entry, 0) + int(frequency)
                    for row in connection.execute(
                        'SELECT p.term, d.record_id, d.revision, p.tf, p.spans_json, d.scope, d.kind, d.origin, d.created_at, '
                        + ', '.join('d.' + column for column in LENGTH_COLUMNS) + ' FROM bm25_postings p '
                        'JOIN bm25_documents d ON d.user_id = p.user_id AND d.scope = p.scope '
                        'AND d.record_id = p.record_id AND d.revision = p.revision '
                        "AND d.algorithm_version = p.algorithm_version AND d.status = 'active' "
                        'WHERE p.user_id = ? AND p.algorithm_version = ? AND p.window_order = ? '
                        'AND p.term IN (' + _marks(term_chunk) + ') AND p.scope IN (' + _marks(scope_chunk) + ')',
                        arguments,
                    ):
                        if posting_count >= self._max_posting_rows:
                            unsettled.append({'reason': 'max-posting-rows', 'windowOrder': order, 'term': row[0],
                                              'scope': row[5]})
                            return Snapshot(user_partition=user, algorithm_version=algorithm,
                                            snapshot_version=snapshot_version, document_count=count,
                                            total_lengths=totals, documents=documents, document_freq=document_freq,
                                            postings=postings, unsettled=unsettled)
                        posting_count += 1
                        term, record_id, revision, tf = row[:4]
                        entry = texts[order][term]
                        hits = postings[order].setdefault(entry, {})
                        key = (record_id, int(revision))
                        previous = hits.get(key)
                        spans = _spans(row[4])
                        hits[key] = (int(tf), spans) if previous is None else (previous[0] + int(tf), previous[1] + spans)
                        if key not in documents:
                            documents[key] = SnapshotRow(
                                key=key, scope=row[5], kind=row[6], origin=row[7], created_at=int(row[8]),
                                lengths={window: int(row[index]) for index, window in enumerate(ORDERS, 9)},
                            )
        return Snapshot(user_partition=user, algorithm_version=algorithm, snapshot_version=snapshot_version,
                        document_count=count, total_lengths=totals, documents=documents,
                        document_freq=document_freq, postings=postings, unsettled=unsettled)

    def read(self, selector: Mapping) -> Snapshot:
        """Collect version, corpus totals, DF, postings and lengths from one read transaction."""
        connection = self._open_snapshot(selector)
        try:
            connection.execute('BEGIN')
            snapshot = self._read(connection, selector)
            connection.execute('COMMIT')
            return snapshot
        except BaseException:
            connection.execute('ROLLBACK')
            raise
        finally:
            connection.close()

    def idf(self, snapshot: Snapshot, order: int, term: Term) -> float:
        """Compute IDF once per snapshot and queried term; writes never call this."""
        cache_key = (snapshot.user_partition, snapshot.algorithm_version, snapshot.snapshot_version, order, term[1])
        if cache_key in self._idf_cache:
            return self._idf_cache[cache_key]
        df = snapshot.document_freq.get(order, {}).get(term, 0)
        smaller = snapshot.document_count - df + 0.5
        value = log1p(smaller / (df + 0.5)) if snapshot.document_count and df else 0.0
        if len(self._idf_cache) >= self._cache_entries:
            self._idf_cache.clear()
        self._idf_cache[cache_key] = value
        return value

    def _read_metadata(self, selector: Mapping, groups: Sequence[Mapping], max_pool: int,
                       connection: sqlite3.Connection | None = None) -> tuple[list[RecordKey], list[dict]]:
        """Union per-group source conditions; return candidate keys and any group capacity drop."""
        user = selector['userPartition']
        algorithm = selector['algorithmVersion']
        scopes = list(selector['scopes'])
        keys: dict[RecordKey, None] = {}
        drops: list[dict] = []
        owned = connection is None
        if connection is None:
            connection = self._open_snapshot(selector)
        try:
            if owned:
                connection.execute('BEGIN')
            for group in groups:
                where = ['d.user_id = ?', 'd.algorithm_version = ?', "d.status = 'active'",
                         'd.scope IN (' + _marks(scopes) + ')']
                arguments: list[object] = [user, algorithm, *scopes]
                for column, field in (('d.kind', 'kinds'), ('d.origin', 'origins'), ('s.session_id', 'sessionId'),
                                      ('s.root_session_id', 'rootSessionId'), ('s.partition', 'partition')):
                    values = group.get(field)
                    if values is not None:
                        values = values if isinstance(values, (list, tuple)) else [values]
                        where.append(column + ' IN (' + _marks(values) + ')')
                        arguments.extend(values)
                pairs = (('s.time >= ?', 'timeFrom'), ('s.time <= ?', 'timeTo'),
                         ('s.event_seq >= ?', 'eventSeqFrom'), ('s.event_seq <= ?', 'eventSeqTo'),
                         ('s.turn = ?', 'turn'), ('s.step = ?', 'step'))
                for clause, field in pairs:
                    if group.get(field) is not None:
                        where.append(clause)
                        arguments.append(group[field])
                # Start with authorized documents. Otherwise DISTINCT can walk every source for this user.
                sql = ('SELECT DISTINCT s.record_id, s.revision FROM bm25_documents d '
                       'CROSS JOIN bm25_sources s ON d.user_id = s.user_id AND d.scope = s.scope '
                       'AND d.record_id = s.record_id AND d.revision = s.revision '
                       'WHERE ' + ' AND '.join(where))
                recent = group.get('recentBy')
                if recent == 'time':
                    sql += ' ORDER BY s.time DESC, s.record_id'
                elif recent == 'eventSeq':
                    sql += ' ORDER BY s.event_seq DESC, s.record_id'
                for index, (record_id, revision) in enumerate(connection.execute(sql, arguments)):
                    key = (record_id, int(revision))
                    if recent and index >= max_pool:
                        drops.append({'routeId': 'metadata', 'key': {'recordId': record_id, 'revision': int(revision)},
                                      'reason': 'route-capacity'})
                        continue
                    keys[key] = None
            if owned:
                connection.execute('COMMIT')
        except BaseException:
            if owned:
                connection.execute('ROLLBACK')
            raise
        finally:
            if owned:
                connection.close()
        return list(keys), drops

    def _read_l1(self, selector: Mapping, group: Mapping, max_pool: int,
                 connection: sqlite3.Connection | None = None) -> tuple[list[RecordKey], list[RecordKey], list[dict]]:
        """Read same-taxonomy labels plus untagged compensation; untagged never duplicates labelled keys."""
        status = group.get('status')
        if status == 'unavailable':
            return [], [], []
        if status == 'empty':
            return [], [], []
        taxonomy = group.get('taxonomy') or {}
        selected = set(group.get('selectedTagIds') or ())
        untagged_limit = int(group.get('untaggedLimit') or 0)
        user = selector['userPartition']
        algorithm = selector['algorithmVersion']
        scopes = list(selector['scopes'])
        labelled: list[RecordKey] = []
        untagged: list[RecordKey] = []
        created: dict[RecordKey, int] = {}
        drops: list[dict] = []
        owned = connection is None
        if connection is None:
            connection = self._open_snapshot(selector)
        try:
            if owned:
                connection.execute('BEGIN')
            for chunk in _chunks(scopes, self._max_variables - 5):
                sql = ('SELECT t.record_id, t.revision, t.tags_json, d.created_at FROM bm25_tags t '
                       'JOIN bm25_documents d ON d.user_id = t.user_id AND d.scope = t.scope '
                       'AND d.record_id = t.record_id AND d.revision = t.revision '
                       "AND d.algorithm_version = ? AND d.status = 'active' "
                       'WHERE t.user_id = ? AND t.taxonomy_hash = ? AND t.taxonomy_version = ? AND t.complete = 1 '
                       'AND t.scope IN (' + _marks(chunk) + ')')
                arguments: list[object] = [algorithm, user, taxonomy.get('sha256'), taxonomy.get('version'), *chunk]
                if selected:
                    sql += (' AND EXISTS (SELECT 1 FROM json_each(t.tags_json) actual '
                            'JOIN json_each(?) chosen ON chosen.value = actual.value)')
                    arguments.append(json.dumps(sorted(selected)))
                for record_id, revision, tags_json, created_at in connection.execute(sql, arguments):
                    tags = set(json.loads(tags_json or '[]'))
                    key = (record_id, int(revision))
                    created[key] = int(created_at)
                    if tags & selected:
                        labelled.append(key)
                if untagged_limit > 0:
                    for row in connection.execute(
                        'SELECT d.record_id, d.revision, d.created_at FROM bm25_documents d '
                        "WHERE d.user_id = ? AND d.algorithm_version = ? AND d.status = 'active' "
                        'AND d.scope IN (' + _marks(chunk) + ') '
                        'AND NOT EXISTS (SELECT 1 FROM bm25_tags t WHERE t.user_id = d.user_id '
                        'AND t.record_id = d.record_id AND t.revision = d.revision '
                        'AND t.taxonomy_hash = ? AND t.taxonomy_version = ? AND t.complete = 1 '
                        'AND json_array_length(t.tags_json) > 0) '
                        'ORDER BY d.created_at DESC, d.record_id LIMIT ?',
                        (user, algorithm, *chunk, taxonomy.get('sha256'), taxonomy.get('version'), untagged_limit),
                    ):
                        key = (row[0], int(row[1]))
                        untagged.append(key)
                        created[key] = int(row[2])
            if owned:
                connection.execute('COMMIT')
        except BaseException:
            if owned:
                connection.execute('ROLLBACK')
            raise
        finally:
            if owned:
                connection.close()
        unique_labelled = sorted(dict.fromkeys(labelled),
                                 key=lambda key: (-created[key], key[0], key[1]))
        if len(unique_labelled) > max_pool:
            drops.extend({'routeId': 'l1', 'key': {'recordId': key[0], 'revision': key[1]}, 'reason': 'route-capacity'}
                         for key in unique_labelled[max_pool:])
            unique_labelled = unique_labelled[:max_pool]
        seen = set(unique_labelled)
        remaining = min(untagged_limit, max_pool - len(unique_labelled))
        ordered_untagged = sorted((key for key in dict.fromkeys(untagged) if key not in seen),
                                  key=lambda key: (-created[key], key[0], key[1]))
        compensation = ordered_untagged[:remaining]
        return unique_labelled, compensation, drops

    def _internal_route(self, route_id: str, scores: Mapping[int, dict[RecordKey, float]],
                        details: Mapping[int, Mapping[RecordKey, dict]], keys: Sequence[RecordKey],
                        rrf_k: int) -> dict:
        """Fuse the seven independent window rankings for one metadata/L1 candidate set."""
        candidates = set(keys)
        routed_scores = {order: {key: score for key, score in values.items() if key in candidates}
                         for order, values in scores.items()}
        fused, _ = fuse_records(routed_scores, k=rrf_k)
        rows = []
        for row in fused:
            key = (row['recordId'], row['revision'])
            terms = sorted({text for order in scores if key in details[order]
                            for _, text in details[order][key]['matchedTerms']})
            spans = sorted({span for order in scores if key in details[order]
                            for span in details[order][key]['sourceSpans']})
            contributions = {str(order): value for order, value in row['routeContributions'].items()}
            rows.append({'key': {'recordId': key[0], 'revision': key[1]},
                         'score': row['fusedScore'], 'rank': row['fusedRank'],
                         'fusedScore': row['fusedScore'], 'fusedRank': row['fusedRank'],
                         'routeContributions': contributions, 'matchedTerms': terms,
                         'sourceSpans': [{'start': start, 'end': end} for start, end in spans]})
        return {'routeId': route_id, 'rows': rows}

    def draft(self, selector: Mapping, query: Sequence[Gram], candidate_groups: Mapping, limits: Mapping) -> dict:
        """Read statistics, direct routes, metadata and L1 from one SQLite transaction."""
        connection = self._open_snapshot(selector)
        try:
            connection.execute('BEGIN')
            result = self._draft(connection, selector, query, candidate_groups, limits)
            connection.execute('COMMIT')
            return result
        except BaseException:
            connection.execute('ROLLBACK')
            raise
        finally:
            connection.close()

    def _draft(self, connection: sqlite3.Connection, selector: Mapping, query: Sequence[Gram],
               candidate_groups: Mapping, limits: Mapping) -> dict:
        snapshot = self._read(connection, selector)
        max_pool = int(limits.get('maxPool', 16))
        max_spans = int(limits.get('maxSourceSpansPerTerm', 8))
        eligible = sorted(snapshot.documents)
        scores, details = score_windows(
            query, total=snapshot.document_count, lengths=snapshot.lengths,
            document_freq=snapshot.document_freq, postings=snapshot.postings, eligible=eligible,
            k1=float(limits.get('bm25K1', 1.2)), b=float(limits.get('bm25B', 0.75)),
            total_lengths=snapshot.total_lengths, idf=lambda order, term: self.idf(snapshot, order, term),
        )
        budget_drops: list[dict] = []
        direct_routes = []
        for order in ORDERS:
            route_rows = []
            for key, rank, score in competition(scores[order]):
                spans = details[order][key]['sourceSpans']
                if len(spans) > max_spans:
                    budget_drops.append({'routeId': str(order), 'key': {'recordId': key[0], 'revision': key[1]},
                                         'reason': 'source-span-capacity',
                                         'unread': {'start': spans[max_spans][0], 'end': spans[max_spans][1],
                                                    'reason': 'max-source-spans'}})
                    spans = spans[:max_spans]
                route_rows.append({'key': {'recordId': key[0], 'revision': key[1]}, 'score': score, 'rank': rank,
                                   'matchedTerms': [text for _, text in details[order][key]['matchedTerms']],
                                   'sourceSpans': [{'start': start, 'end': end} for start, end in spans]})
            direct_routes.append({'routeId': str(order), 'rows': route_rows[:max_pool]})
            budget_drops.extend({'routeId': str(order), 'key': row['key'], 'reason': 'route-capacity'}
                                for row in route_rows[max_pool:])
        metadata_keys, metadata_drops = self._read_metadata(
            selector, candidate_groups.get('metadata') or (), max_pool, connection)
        metadata_route = self._internal_route('metadata', scores, details, metadata_keys, int(limits['rrfK']))
        surviving_metadata = {row['key']['recordId'] for row in metadata_route['rows']}
        budget_drops.extend(drop for drop in metadata_drops
                            if drop['key']['recordId'] not in surviving_metadata)
        budget_drops.extend(_cap_internal_route(metadata_route, max_pool))
        draft = {
            'snapshotVersion': snapshot.snapshot_version,
            'directRoutes': direct_routes,
            'metadataRoute': metadata_route,
            'candidateKeys': [],
            'unranked': [],
            'budgetDrops': budget_drops,
            'unsettled': snapshot.unsettled,
        }
        l1_keys: list[RecordKey] = []
        group = candidate_groups.get('l1')
        if group is not None:
            labelled, compensation, l1_drops = self._read_l1(selector, group, max_pool, connection)
            budget_drops.extend(l1_drops)
            l1_keys = labelled + compensation
            draft['l1Route'] = self._internal_route('l1', scores, details, l1_keys, int(limits['rrfK']))
            budget_drops.extend(_cap_internal_route(draft['l1Route'], max_pool))
        candidates: dict[RecordKey, None] = {}
        for key in metadata_keys + l1_keys:
            candidates[key] = None
        for route in direct_routes:
            for row in route['rows']:
                candidates[(row['key']['recordId'], row['key']['revision'])] = None
        dropped = {(drop['key']['recordId'], drop['key']['revision']) for drop in budget_drops if 'key' in drop}
        ranked = {(row['key']['recordId'], row['key']['revision']) for row in metadata_route['rows']}
        if 'l1Route' in draft:
            ranked |= {(row['key']['recordId'], row['key']['revision']) for row in draft['l1Route']['rows']}
        matched = {key for route in scores.values() for key in route}
        direct_candidates = {(row['key']['recordId'], row['key']['revision'])
                             for route in direct_routes for row in route['rows']}
        unranked = []
        for key in sorted(candidates):
            # Direct rows still await the final nine-route fusion; only metadata/L1
            # candidates can already lack an internal fusion contribution here.
            if key in ranked or key in direct_candidates:
                continue
            if key in dropped:
                reason = 'budget-excluded'
            elif key not in matched:
                reason = 'no-window-match'
            else:
                reason = 'no-fusion-contribution'
            unranked.append({'key': {'recordId': key[0], 'revision': key[1]}, 'reason': reason})
        draft['candidateKeys'] = [{'recordId': key[0], 'revision': key[1]} for key in sorted(candidates)]
        draft['unranked'] = unranked
        return draft

    def rank(self, selector: Mapping, *, top_k: int | None = None, max_items: int | None = None,
             k1: float = 1.2, b: float = 0.75, rrf_k: int = 60,
             weights: Mapping[int, float] | None = None) -> dict:
        """Score authorized candidates and fuse the seven window routes from one snapshot."""
        snapshot = self.read(selector)
        candidates = selector.get('candidates')
        eligible = list(candidates) if candidates is not None else sorted(snapshot.documents)
        scores, details = score_windows(
            selector.get('queryNgrams', ()), total=snapshot.document_count, lengths=snapshot.lengths,
            document_freq=snapshot.document_freq, postings=snapshot.postings, eligible=eligible,
            k1=k1, b=b, total_lengths=snapshot.total_lengths, idf=lambda order, term: self.idf(snapshot, order, term),
        )
        ranked_routes = {order: [Match(recordId=key[0], revision=key[1], score=score, rank=rank,
                                       matchedTerms=details[order][key]['matchedTerms'],
                                       sourceSpans=details[order][key]['sourceSpans'])
                                 for key, rank, score in competition(scores[order])]
                         for order in ORDERS}
        depth = len(eligible) if top_k is None else top_k
        fused, _ = fuse_records(scores, top_k=depth, max_items=max_items, k=rrf_k, weights=weights)
        matched = {key for route in scores.values() for key in route}
        scored = {(row['recordId'], row['revision']) for row in fused}
        unranked = [{'recordId': key[0], 'revision': key[1],
                     'reason': 'no-fusion-contribution' if key in matched else 'no-window-match'}
                    for key in sorted(set(eligible) - scored)]
        return {'snapshotVersion': snapshot.snapshot_version, 'rankedRoutes': ranked_routes,
                'fusedCases': [row for row in fused if top_k is None or row['fusedRank'] <= top_k],
                'unranked': unranked}
