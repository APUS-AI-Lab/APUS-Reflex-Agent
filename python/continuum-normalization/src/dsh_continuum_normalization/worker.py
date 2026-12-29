"""Serve bounded Continuum ranking requests on a private JSON-RPC stream."""

import argparse
from collections.abc import Mapping, Sequence
import json
from math import isfinite
import sys
from time import monotonic_ns
from typing import BinaryIO
from unicodedata import unidata_version

import regex

from .ngrams import WindowBudgetExceeded, document_windows, ngrams
from .ranking import ORDERS, Gram, RecordKey, Ranking, fuse_routes, rank_documents
from .sqlite_reader import SnapshotChanged, SqliteSnapshotReader

PROTOCOL_VERSION = 1
ALGORITHM_VERSION = 'bm25-rrf-v1'


def _object(value: object) -> dict:
    if not isinstance(value, dict):
        raise ValueError('Expected an object')
    return value


def _record_key(record: Mapping) -> RecordKey:
    name = record.get('recordId')
    revision = record.get('revision')
    if not isinstance(name, str) or not name or type(revision) is not int or revision < 1:
        raise ValueError('Expected a record ID and a positive revision')
    return name, revision


def _text(value: object) -> str:
    if not isinstance(value, str):
        raise ValueError('Expected Unicode text')
    return value


def _rank(params: Mapping, max_grams: int) -> Ranking:
    top_k = params.get('topK')
    records = params.get('corpus')
    candidates = params.get('candidates')
    if type(top_k) is not int or top_k < 1 or not isinstance(records, list) or not isinstance(candidates, list):
        raise ValueError('Expected topK and arrays of corpus records and candidate revisions')
    query = ngrams(_text(params.get('query')), max_grams=max_grams)
    remaining = max_grams - len(query)
    corpus: dict[RecordKey, list[Gram]] = {}
    for entry in records:
        record = _object(entry)
        key = _record_key(record)
        if key in corpus:
            raise ValueError('Duplicate corpus revision')
        grams = ngrams(_text(record.get('content')), max_grams=max(1, remaining))
        if len(grams) > remaining:
            raise WindowBudgetExceeded('Corpus exceeds the window budget')
        corpus[key] = grams
        remaining -= len(grams)
    return rank_documents(query, corpus, (_record_key(_object(item)) for item in candidates), top_k=top_k)


def _rank_payload(params: Mapping, max_grams: int) -> dict:
    result = _rank(params, max_grams)
    routes = {order: {(row['recordId'], row['revision']): row['sourceSpans'] for row in entries}
              for order, entries in result['rankedRoutes'].items()}
    fused = []
    for row in result['fusedCases']:
        key = (row['recordId'], row['revision'])
        # A span from a suppressed route must not determine the excerpt.
        spans = (span for order in row['routeContributions'] for span in routes[order][key])
        start, end = min(spans, key=lambda span: (span[0], span[1]))
        fused.append({**row, 'matchSpan': {'start': start, 'end': end}})
    return {**result, 'fusedCases': fused, 'version': PROTOCOL_VERSION}


def _windows(value: object, max_grams: int, max_source_spans: int | None) -> dict:
    record = _object(value)
    key = _record_key(record)
    windows = document_windows(_text(record.get('content')), max_grams=max_grams, max_source_spans=max_source_spans)
    lengths = {str(order): windows.lengths[order] for order in ORDERS}
    postings = [{'order': order, 'term': text, 'tf': frequency,
                 'spans': [{'start': start, 'end': end} for start, end in spans]}
                for (order, text), (frequency, spans) in sorted(windows.postings.items())]
    return {'recordId': key[0], 'revision': key[1], 'lengths': lengths, 'postings': postings,
            'complete': windows.complete,
            'unexamined': [{'start': start, 'end': end, 'reason': reason} for start, end, reason in windows.unexamined]}


def _index_payload(params: Mapping, max_grams: int, max_source_spans: int | None) -> dict:
    contribution = _windows(params, max_grams, max_source_spans)
    return {'algorithmVersion': ALGORITHM_VERSION, 'unicodeVersion': unidata_version,
            'regexVersion': regex.__version__, **contribution}


def _query_grams(params: Mapping, max_grams: int) -> list[Gram]:
    if 'queryNgrams' in params:
        grams = params['queryNgrams']
        if not isinstance(grams, list):
            raise ValueError('Expected queryNgrams as an array')
        return [Gram(int(gram['order']), gram['kind'], _text(gram['text']), int(gram['start']), int(gram['end']))
                for gram in map(_object, grams)]
    return ngrams(_text(params.get('query')), max_grams=max_grams)


def _selector(value: object, query: Sequence[Gram]) -> dict:
    selector = _object(value)
    scopes = selector.get('scopes')
    if not isinstance(scopes, list) or not scopes or any(not isinstance(scope, str) or not scope for scope in scopes):
        raise ValueError('Expected a nonempty array of authorized scopes')
    return {
        'userPartition': _text(selector.get('userPartition')),
        'algorithmVersion': selector.get('algorithmVersion'),
        'indexPath': _text(selector.get('indexPath')),
        'scopes': list(dict.fromkeys(scopes)),
        'snapshotVersion': selector.get('snapshotVersion'),
        **({'scopeFingerprint': selector['scopeFingerprint']} if 'scopeFingerprint' in selector else {}),
        **({'historyBase': _object(selector['historyBase']), 'currentSessionId': _text(selector.get('currentSessionId'))}
           if 'historyBase' in selector else {}),
        'queryNgrams': query,
        'recallNgrams': list({(gram.order, gram.text): gram for gram in query}.values()),
    }


def _limits(value: object) -> dict:
    limits = _object(value)
    for name in ('maxPool', 'rrfK', 'bm25K1', 'bm25B', 'maxQueryTermsPerStatement', 'queryCacheEntries',
                 'maxPostingRows', 'maxSourceSpansPerTerm'):
        if name not in limits:
            raise ValueError(f'Missing ranking limit {name}')
    if int(limits['maxPool']) < 1 or int(limits['rrfK']) < 0:
        raise ValueError('Expected a positive maxPool and nonnegative rrfK')
    return limits


def _rank_stored_payload(params: Mapping, max_grams: int) -> dict:
    selector = _selector(params.get('selector'), _query_grams(params, max_grams))
    limits = _limits(params.get('limits'))
    reader = SqliteSnapshotReader(selector['indexPath'],
                                 max_variables=int(limits['maxQueryTermsPerStatement']),
                                 cache_entries=int(limits['queryCacheEntries']),
                                 max_posting_rows=int(limits['maxPostingRows']))
    return {'version': PROTOCOL_VERSION,
            **reader.draft(selector, selector['queryNgrams'], _object(params.get('candidateGroups')), limits)}


def _fuse_payload(params: Mapping) -> dict:
    selector = _object(params.get('selector'))
    routes = params.get('routes')
    if not isinstance(routes, list):
        raise ValueError('Expected routes as an array of ranked routes')
    scores: dict[str, dict[RecordKey, float]] = {}
    for entry in routes:
        route = _object(entry)
        route_id = _text(route.get('routeId'))
        rows = route.get('rows')
        if not isinstance(rows, list):
            raise ValueError('Expected each route to carry a rows array')
        scores[route_id] = {}
        for item in map(_object, rows):
            score = item.get('score')
            if not isinstance(score, (int, float)) or isinstance(score, bool) or not isfinite(score) or score <= 0:
                raise ValueError('Every routed row requires a positive finite score')
            scores[route_id][_record_key(_object(item.get('key')))] = float(score)
    limits = _limits(params.get('limits')) if params.get('limits') is not None else {}
    capped = int(limits.get('maxRerankCandidates', 0)) or None
    fused = fuse_routes(scores, max_items=capped, k=int(limits.get('rrfK', 60)))
    kept = {(row['recordId'], row['revision']) for row in fused}
    return {'version': PROTOCOL_VERSION,
            'fusedCases': [{'recordId': row['recordId'], 'revision': row['revision'], 'fusedRank': row['fusedRank'],
                            'fusedScore': row['fusedScore'],
                            'routeContributions': {str(route): value for route, value in row['routeContributions'].items()}}
                           for row in fused],
            'unranked': [{'key': {'recordId': key[0], 'revision': key[1]},
                          'reason': 'budget-excluded' if capped and len(kept) >= capped and key not in kept
                          else 'no-fusion-contribution'}
                         for key in sorted({key for route in scores.values() for key in route} - kept)]}


def _frame(frame: dict) -> bytes:
    return json.dumps(frame, separators=(',', ':'), ensure_ascii=False, allow_nan=False).encode() + b'\n'


def _index_pages(result: dict, stream: int | str, limit: int) -> list[dict]:
    """Pack complete postings once. A page never separates a frequency from its positions."""
    target = max(1024, limit // 8)
    header = {key: value for key, value in result.items() if key != 'postings'}
    pages = []
    rows = []
    size = 0
    for posting in result['postings']:
        offsets = [pos for span in posting['spans'] for pos in (span['start'], span['end'])]
        row = [posting['order'], posting['term'], posting['tf'], offsets]
        # This estimate only chooses a page break. The complete wire envelopes are measured below.
        width = len(posting['term'].encode()) + 8 * len(offsets) + 24
        if rows and size + width > target:
            pages.append({'stream': stream, 'page': len(pages), 'rows': rows})
            rows = []
            size = 0
        rows.append(row)
        size += width
    pages.append({'stream': stream, 'page': len(pages), 'rows': rows})
    pages[0].update(header, pages=len(pages))
    return pages


def serve(source: BinaryIO, output: BinaryIO, *, max_frame_bytes: int, max_grams: int) -> None:
    """Process one complete request at a time; reject over-budget input or output."""
    def send(frame: dict) -> None:
        output.write(_frame(frame))
        output.flush()

    pending: list[dict] = []
    remaining = 0
    while line := source.readline(max_frame_bytes + 1):
        if len(line) > max_frame_bytes or not line.endswith(b'\n'):
            raise ValueError('JSON-RPC input exceeds the frame budget or ended without a newline')
        envelope: dict = {'jsonrpc': '2.0', 'id': None}
        try:
            message = _object(json.loads(line.decode('utf-8')))
            if message.get('jsonrpc') != '2.0' or not isinstance(message.get('id'), (str, int)):
                raise ValueError('Expected a JSON-RPC 2.0 request with an ID')
            envelope['id'] = message['id']
            params = _object(message.get('params'))
            if params.get('version') != PROTOCOL_VERSION:
                raise ValueError('Unsupported Continuum ranking protocol version')
            if message.get('method') == 'continuum.indexPage':
                if (not pending or type(params.get('page')) is not int or params['page'] != pending[-1]['page']
                        or params.get('stream') != pending[-1]['stream']):
                    pending.clear()
                    raise ValueError('Unexpected index page')
                reply = _frame({**envelope, 'result': pending.pop()})
                if len(reply) > remaining:
                    pending.clear()
                    raise ValueError('Index page budget exhausted')
                remaining -= len(reply)
                output.write(reply)
                output.flush()
                continue
            pending.clear()
            measure = params.get('measureTiming') is True
            started = monotonic_ns() if measure else 0
            if message.get('method') == 'continuum.normalizerInfo':
                result: dict = {'version': PROTOCOL_VERSION, 'unicodeVersion': unidata_version,
                                'regexVersion': regex.__version__, 'algorithmVersion': ALGORITHM_VERSION}
                if params.get('timing') is True:
                    result['timing'] = True
                if params.get('indexPages') is True:
                    result['indexPages'] = True
            elif message.get('method') == 'continuum.rank':
                result = _rank_payload(params, max_grams)
            elif message.get('method') == 'continuum.indexDocument':
                result = _index_payload(params, max_grams, params.get('maxSourceSpans'))
            elif message.get('method') == 'continuum.rankStored':
                result = _rank_stored_payload(params, max_grams)
            elif message.get('method') == 'continuum.fuse':
                result = _fuse_payload(params)
            else:
                send({**envelope, 'error': {'code': -32601, 'message': 'Unknown Continuum method'}})
                continue
            if measure:
                finished = monotonic_ns()
                result['_timing'] = {'pythonMs': (finished - started) / 1_000_000,
                                     'finishedMs': finished / 1_000_000}
            encoded = json.dumps({**envelope, 'result': result}, separators=(',', ':'), ensure_ascii=False, allow_nan=False).encode()
            if len(encoded) + 1 > max_frame_bytes and measure:
                # Telemetry must not push a previously valid response over the frame limit.
                result.pop('_timing')
                encoded = json.dumps({**envelope, 'result': result}, separators=(',', ':'), ensure_ascii=False, allow_nan=False).encode()
            if (message.get('method') == 'continuum.indexDocument' and params.get('indexPages') is True
                    and len(encoded) + 1 > max(1024, max_frame_bytes // 8)):
                pages = _index_pages(result, envelope['id'], max_frame_bytes)
                first = _frame({**envelope, 'result': pages[0]})
                # Include all envelopes and reserve a full safe integer ID for each continuation.
                size = len(first) + sum(len(_frame({'jsonrpc': '2.0', 'id': 9007199254740991, 'result': page}))
                                        for page in pages[1:])
                if size <= max_frame_bytes:
                    pending = pages[:0:-1]
                    del pages, result, encoded
                    remaining = max_frame_bytes - len(first)
                    output.write(first)
                    output.flush()
                    del first
                    continue
                del pages, first
            if len(encoded) + 1 > max_frame_bytes:
                send({**envelope, 'error': {'code': -32602, 'message': 'Continuum response exceeds the frame budget',
                                            'data': {'reason': 'response-frame-budget'}}})
                continue
            output.write(encoded + b'\n')
            output.flush()
        except SnapshotChanged:
            send({**envelope, 'error': {'code': -32041, 'message': 'Continuum snapshot changed'}})
        except WindowBudgetExceeded:
            send({**envelope, 'error': {'code': -32602, 'message': 'Continuum input exceeds the window budget',
                                        'data': {'reason': 'window-budget'}}})
        except (ValueError, UnicodeError):
            pending.clear()
            # Neither input text nor the underlying parser exception belongs in the reply.
            send({**envelope, 'error': {'code': -32602, 'message': 'Invalid Continuum input',
                                        'data': {'reason': 'invalid-input'}}})


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--max-frame-bytes', type=int, required=True)
    parser.add_argument('--max-grams', type=int, required=True)
    limits = parser.parse_args()
    if limits.max_frame_bytes < 1024 or limits.max_grams < 1:
        parser.error('Expected at least 1024 frame bytes and a positive window budget')
    try:
        serve(sys.stdin.buffer, sys.stdout.buffer, max_frame_bytes=limits.max_frame_bytes, max_grams=limits.max_grams)
    except ValueError as error:
        parser.exit(2, f'{error}\n')


if __name__ == '__main__':
    main()
