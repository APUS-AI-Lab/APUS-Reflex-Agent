"""Adapt actual Continuum/Jev events and request views into P6 traces."""

from __future__ import annotations

import copy
import json
import sqlite3
import sys
from pathlib import Path

import pytest

TOOLS = Path(__file__).resolve().parents[1] / 'tools'
sys.path.insert(0, str(TOOLS))

from score_recall import DatasetSpec, score_cases  # noqa: E402

SPEC = DatasetSpec('synthetic', {'gold': 1}, 1)


@pytest.fixture(scope='module')
def adapter():
    """Import the public adapter entry so a missing module fails the test, not collection."""
    from continuum_trace import build_arm_trace, case_from_events
    return build_arm_trace, case_from_events


def ref(record_id: str, revision: int, *, contributions: dict | None = None,
        fused_rank: int | None = None) -> dict:
    entry = {'recordId': record_id, 'revision': revision}
    if contributions is not None:
        entry['routeContributions'] = contributions
    if fused_rank is not None:
        entry['fusedRank'] = fused_rank
        entry['fusedScore'] = 1.0 / fused_rank
    return entry


def event(kind: str, **data: object) -> dict:
    return {'type': kind, 'data': data}


def retrieval(*, participants: list[dict], candidates: list[dict], excluded: list[dict] | None = None,
              snapshot: int = 7, limits: dict | None = None, complete: bool = True) -> dict:
    routes = [{'routeId': route_id, 'method': 'BM25', 'query': 'q', 'index': 'sqlite_bm25'}
              for route_id in ('metadata', '2', '3', '4', '5', '6', '7', '8', 'l1')]
    participant_rows = [
        {'record': item, 'score': 1 if any(route in (item.get('routeContributions') or {})
                                          for route in ('2', '3', '4', '5', '6', '7', '8')) else 0,
         'matchedTerms': ['q'] if item.get('routeContributions') else []}
        for item in participants
    ]
    candidate_rows = [
        {'record': item, 'score': item.get('fusedScore', 0), 'excerptStart': 0, 'excerptEnd': 1}
        for item in candidates
    ]
    return event(
        'continuum/memory-retrieval', querySource='latest-user-message', query='q', queryChars=1,
        queryTruncated=False, candidatePool='hybrid', activeRecords=9, candidateRecords=9,
        terms=['q'], matchedRecords=9, selectorMounted=True,
        limits=limits or {'maxCandidates': 2, 'maxExcerptBytes': 100, 'maxTotalBytes': 1000, 'maxPool': 8},
        recallId='r1',
        retrievalFacts={
            'status': 'completed', 'snapshotVersion': snapshot, 'participants': participant_rows,
            'candidates': candidate_rows, 'routes': routes, 'startedAt': 1000, 'endedAt': 1042,
            'retrievalPolicy': {'matchRule': 'm', 'candidatePool': 'hybrid', 'maxCandidates': 2,
                                'maxExcerptBytes': 100, 'maxTotalBytes': 1000, 'orderRule': 'rrf'},
            'excluded': excluded or [], 'handoff': list(candidates),
            'coverage': {'complete': complete, 'missingEvidence': []},
        },
    )


def scored(participants: list[dict]) -> dict:
    candidates = [
        {'id': item['recordId'], 'score': 1 if any(route in (item.get('routeContributions') or {})
                                                 for route in ('2', '3', '4', '5', '6', '7', '8')) else 0,
         'matchedTerms': ['q'] if item.get('routeContributions') else []}
        for item in participants
    ]
    return event('continuum/memory-scored', matchedRecords=sum(row['score'] > 0 for row in candidates),
                 candidates=candidates, recallId='r1')


def budgeted(*ids: str, reason: str = 'byte-budget') -> dict:
    return event('continuum/memory-budgeted', stage='selection', droppedRecords=len(ids), bytes=10,
                 dropped=[{'id': record_id, 'reason': reason} for record_id in ids], recallId='r1')


def injected(*ids: str) -> dict:
    return event('continuum/memory-injected', injectedIds=list(ids), injectedRecords=len(ids), bytes=10,
                 selection={'mode': 'active', 'outcome': 'jev', 'selectedIds': list(ids),
                            'baselineIds': list(ids)}, recallId='r1')


def decision(ranked: list[str], unscored: list[str], *, sent: list[str] | None = None,
             selected: list[str] | None = None, compensation: list[str] | None = None) -> dict:
    sent = list(ranked if sent is None else sent)
    selected = list(ranked[:2] if selected is None else selected)
    rows = [{'recordId': record_id, 'revision': 1, 'matchedTags': ['preference'], 'compensation': True}
            for record_id in compensation or []]
    evaluation = {
        'version': 1, 'strategy': 'batch-relevance', 'phase': 'settled',
        'request': {'state': {'query': 'q'}, 'questions': {f'm{i}': {} for i in range(len(sent))}},
        'response': {'answers': {f'm{i}': {'noul': 0.9} for i in range(len(sent))}},
        'rankedIds': [*ranked, *unscored], 'unscoredIds': list(unscored), 'reason': 'ranked',
        'questionBindings': [{'key': f'm{i}', 'candidateId': record_id, 'stage': 'relevance'}
                             for i, record_id in enumerate(sent)],
        'policy': {'selection': 'rank', 'minRelevance': 0.7, 'routeAbove': 16,
                   'minRouteProbability': 0.5, 'maxRerankCandidates': len(sent), 'maxCandidates': 2},
        'limits': {'maxCandidates': 2, 'maxRerankCandidates': len(sent), 'maxPool': 8,
                   'maxExcerptBytes': 100, 'maxTotalBytes': 1000,
                   'candidatePool': 'hybrid', 'admission': 'explicit'},
        'recallId': 'r1',
    }
    if compensation:
        evaluation['l1Route'] = {'status': 'ranked', 'offered': len(rows), 'matched': len(rows),
                                 'compensated': len(rows), 'rows': rows}
    return event('continuum/memory-decision', version=1, mode='active', selectedIds=selected,
                 baselineIds=[*ranked, *unscored], outcome='jev', recallId='r1', evaluation=evaluation)


def recall_decision(outcome: str = 'injected', reason: str = 'injected') -> dict:
    return event('continuum/memory-recall-decision', turn=1, step=1, outcome=outcome, reason=reason,
                 recallId='r1', resultMessageId='recall-message')


def request_view(*ids: str) -> dict:
    return {
        'sessionId': 's', 'dispatchSeq': 20, 'prefixEnd': 19, 'turn': 1, 'step': 1,
        'messages': [{'id': 'recall-message', 'role': 'user',
                      'source': {'kind': 'continuum-memory', 'recordIds': list(ids)}, 'content': []}],
    }


def full_events() -> list[dict]:
    """Actual nested event fields from a hybrid recall with gate, capacity, K1, K2 and byte drops."""
    participants = [
        ref('a', 1, fused_rank=1, contributions={'2': 1}), ref('b', 1, fused_rank=2, contributions={'3': 1}),
        ref('m', 1, fused_rank=3, contributions={'l1': 1}), ref('u', 1, fused_rank=4, contributions={'2': 2}),
        ref('k2', 1, fused_rank=5, contributions={'8': 1}), ref('g', 1, contributions={'l1': 1}),
        ref('cap', 1, contributions={'2': 1}), ref('nf', 1, contributions={'3': 1}), ref('x', 1, contributions={'4': 1}),
    ]
    return [
        retrieval(
            participants=participants, candidates=participants[:5],
            excluded=[{'recordId': 'g', 'reason': 'l1-gate'}, {'recordId': 'cap', 'reason': 'route-capacity'},
                      {'recordId': 'nf', 'reason': 'no-fusion-contribution'}, {'recordId': 'x', 'reason': 'unsettled'}],
        ),
        scored(participants),
        decision(['a', 'b', 'm', 'k2'], ['u'], selected=['a', 'b']),
        budgeted('b'),
        injected('a'),
        recall_decision(),
    ]


def corpus_ids() -> list[str]:
    return [f'{record}#1' for record in ('a', 'b', 'm', 'u', 'k2', 'g', 'cap', 'nf', 'x')]


def test_full_six_positions_keep_refs_contributions_and_assembly_order(adapter) -> None:
    build_arm_trace, case_from_events = adapter
    trace = build_arm_trace(full_events(), request_view=request_view('a'))
    assert trace['snapshotVersion'] == 7
    assert trace['candidates'] == ['a#1', 'b#1', 'm#1', 'u#1', 'k2#1', 'g#1', 'cap#1', 'nf#1', 'x#1']
    assert trace['windowScored'] == ['a#1', 'b#1', 'u#1', 'k2#1', 'cap#1', 'nf#1', 'x#1']
    assert trace['afterGate'] == ['a#1', 'b#1', 'm#1', 'u#1', 'k2#1', 'cap#1', 'nf#1', 'x#1']
    assert trace['depth'] == ['a#1', 'b#1', 'm#1', 'u#1', 'k2#1', 'nf#1']
    assert trace['fused'] == ['a#1', 'b#1', 'm#1', 'u#1', 'k2#1']
    assert trace['sent'] == ['a#1', 'b#1', 'm#1', 'k2#1']
    assert trace['scored'] == ['a#1', 'b#1', 'm#1', 'k2#1']
    assert trace['judged'] == ['a#1', 'b#1']
    assert trace['installed'] == ['a#1']
    assert trace['depthOrdered'] == ['a#1', 'b#1', 'm#1', 'u#1', 'k2#1']
    assert trace['recordRefs']['m#1']['routeContributions'] == {'l1': 1}
    assert trace['recordRefs']['m#1']['fusedRank'] == 3
    assert trace['unsettled'] == ['x#1']
    assert trace['failure'] is None
    assert trace['elapsedMs'] == 42
    assert trace['k1'] == {'size': 4, 'limit': 4}
    assert trace['k2'] == {'size': 2, 'limit': 2, 'excluded': ['m#1', 'k2#1']}
    assert trace['unverifiable'] == ['costUsd']


def derived_payload() -> dict:
    """Use actual nested Session fixture fields as the derived record payload."""
    events = full_events()
    facts = events[0]['data']['retrievalFacts']
    evaluation = events[2]['data']['evaluation']
    return {
        'version': 1,
        'recallId': 'r1',
        'retrievalFacts': facts,
        'injectedIds': events[4]['data']['injectedIds'],
        'dropped': events[3]['data']['dropped'],
        'selection': {
            'selectedIds': events[2]['data']['selectedIds'],
            'baselineIds': events[2]['data']['baselineIds'],
            'outcome': events[2]['data']['outcome'],
            'rankedIds': evaluation['rankedIds'],
            'unscoredIds': evaluation['unscoredIds'],
            'questionBindings': evaluation['questionBindings'],
            'policy': evaluation['policy'],
            'routing': {'taxonomy': {'version': 'l1-v1', 'sha256': 'abc'}, 'tags': ['home']},
        },
    }


def test_derived_sqlite_trace_preserves_positions_and_request_view(adapter, tmp_path: Path) -> None:
    from continuum_trace import read_derived_trace
    build_arm_trace, case_from_events = adapter
    path = tmp_path / 'trace.sqlite'
    payload = derived_payload()
    connection = sqlite3.connect(path)
    connection.execute('CREATE TABLE bm25_recall_traces (user_id TEXT, recall_id TEXT, session_id TEXT, '
                       'snapshot_version INTEGER, payload_json TEXT, created_at INTEGER)')
    connection.execute('INSERT INTO bm25_recall_traces VALUES (?, ?, ?, ?, ?, ?)',
                       ('longmemeval', 'r1', 's', 7, json.dumps(payload), 1))
    connection.commit()
    connection.close()
    derived = read_derived_trace(str(path), 'longmemeval', 'r1')
    with pytest.raises(ValueError, match='no derived recall'):
        read_derived_trace(str(path), 'other-user', 'r1')
    connection = sqlite3.connect(path)
    connection.execute('INSERT INTO bm25_recall_traces VALUES (?, ?, ?, ?, ?, ?)',
                       ('longmemeval', 'r2', 's', 7, json.dumps({**payload, 'recallId': 'other'}), 1))
    connection.commit()
    connection.close()
    with pytest.raises(ValueError, match='recallId mismatch'):
        read_derived_trace(str(path), 'longmemeval', 'r2')
    trace = build_arm_trace([recall_decision()], derived_trace=derived, request_view=request_view('a'))
    assert trace['candidates'] == corpus_ids()
    assert trace['sent'] == ['a#1', 'b#1', 'm#1', 'k2#1']
    assert trace['scored'] == ['a#1', 'b#1', 'm#1', 'k2#1']
    assert trace['judged'] == ['a#1', 'b#1']
    assert trace['installed'] == ['a#1']
    assert trace['unsettled'] == ['x#1']
    assert trace['k1'] == {'size': 4, 'limit': 4}
    assert trace['k2'] == {'size': 2, 'limit': 2, 'excluded': ['m#1', 'k2#1']}
    assert trace['unverifiable'] == ['costUsd']
    sample = case_from_events('derived', 'gold', ['a#1'], corpus_ids(), [recall_decision()], [recall_decision()],
                              strict_request_view=request_view('a'), protect_request_view=request_view('a'),
                              strict_derived=derived, protect_derived=derived)
    report = score_cases([sample], SPEC)
    assert report['evidence']['finalHit'] == {'strict': 1, 'protect': 1}


def test_derived_exclusions_use_revisioned_records(adapter) -> None:
    build_arm_trace, _ = adapter
    payload = derived_payload()
    payload['retrievalFacts'] = copy.deepcopy(payload['retrievalFacts'])
    payload['retrievalFacts']['excluded'] = [{'recordId': 'outside', 'reason': 'route-capacity'}]
    payload['excludedRecords'] = [{'recordId': 'outside', 'revision': 2, 'reason': 'route-capacity'}]
    trace = build_arm_trace([recall_decision()], derived_trace=payload, request_view=request_view('a'))
    assert 'outside#2' in trace['candidates']
    assert trace['unverifiable'] == ['costUsd']


def test_derived_null_selection_proves_no_jev_and_no_install(adapter) -> None:
    build_arm_trace, _ = adapter
    payload = derived_payload()
    payload['selection'] = None
    payload['injectedIds'] = []
    payload['dropped'] = []
    payload['retrievalFacts'] = copy.deepcopy(payload['retrievalFacts'])
    payload['retrievalFacts']['coverage'] = {'complete': False, 'missingEvidence': ['max-posting-rows']}
    trace = build_arm_trace([recall_decision('skipped', 'selection-empty')], derived_trace=payload,
                            request_view={'turn': 1, 'step': 1, 'messages': []})
    assert trace['sent'] == []
    assert trace['scored'] == []
    assert trace['judged'] == []
    assert trace['installed'] == []
    assert trace['recallComplete'] is False


def test_hybrid_coverage_explains_a_blocked_read_even_when_an_older_message_remains(adapter) -> None:
    build_arm_trace, _ = adapter
    payload = derived_payload()
    payload.update(selection=None, injectedIds=[], dropped=[])
    payload['retrievalFacts']['coverage'] = {'complete': False, 'missingEvidence': ['max-posting-rows']}
    old = recall_decision()
    old['data'].update(recallId='prior', step=1)
    current = recall_decision('skipped', 'unavailable')
    current['data'].update(step=2)
    del current['data']['resultMessageId']
    view = {**request_view('a'), 'step': 2}
    carried = event('user/message', **view['messages'][0])
    trace = build_arm_trace([old, carried, current], recall_id='r1', derived_trace=payload, request_view=view)
    assert trace['recallReason'] == 'unavailable'
    assert trace['missingEvidence'] == ['max-posting-rows']
    assert trace['installed'] == []
    assert trace['delivery'] == 'skipped'
    with pytest.raises(ValueError, match='failed or skipped'):
        build_arm_trace([current], recall_id='r1', derived_trace=payload, request_view=view)


def test_delivery_requires_an_identifiable_current_message_and_distinguishes_empty_notices(adapter) -> None:
    build_arm_trace, _ = adapter
    payload = derived_payload()
    decision = recall_decision()
    assert build_arm_trace([decision], derived_trace=payload)['delivery'] == 'unverifiable'
    confirmed = build_arm_trace([decision], derived_trace=payload, request_view=request_view('a'))
    assert confirmed['delivery'] == 'records' and confirmed['installed'] == ['a#1']
    payload['injectedIds'] = []
    notice = build_arm_trace([decision], derived_trace=payload, request_view=request_view())
    assert notice['delivery'] == 'empty' and notice['installed'] == []
    broken = request_view()
    del broken['messages'][0]['source']['recordIds']
    with pytest.raises(ValueError, match='recordIds'):
        build_arm_trace([decision], derived_trace=payload, request_view=broken)
    duplicate = request_view()
    duplicate['messages'] *= 2
    with pytest.raises(ValueError, match='duplicate'):
        build_arm_trace([decision], derived_trace=payload, request_view=duplicate)


def test_metadata_and_l1_candidate_without_window_overlap_stays_legal(adapter) -> None:
    build_arm_trace, case_from_events = adapter
    sample = case_from_events('meta', 'gold', ['m#1'], corpus_ids(), full_events(), full_events(),
                              strict_request_view=request_view('a'), protect_request_view=request_view('a'))
    assert 'm#1' in sample['arms']['strict']['fused']
    assert 'm#1' not in sample['arms']['strict']['windowScored']
    report = score_cases([sample], SPEC)
    assert report['evidence']['firstLoss']['strict']['noWindowOverlap'] == 1
    assert report['evidence']['finalHit']['strict'] == 0


def test_unscored_candidates_do_not_fill_k2_and_installed_must_be_judged(adapter) -> None:
    build_arm_trace, case_from_events = adapter
    trace = build_arm_trace(full_events(), request_view=request_view('a'))
    assert 'u#1' not in trace['scored']
    assert trace['installed'] == ['a#1']
    assert trace['compensationOnly'] == []
    broken = full_events()
    broken[4] = injected('a', 'u')
    with pytest.raises(ValueError, match='unscored|unselected'):
        build_arm_trace(broken, request_view=request_view('a', 'u'))


def test_invalidated_or_stale_recall_installs_nothing(adapter) -> None:
    build_arm_trace, case_from_events = adapter
    for outcome, reason in (('skipped', 'stale'), ('failed', 'cancelled'), ('failed', 'error')):
        events = full_events()
        events[-1] = recall_decision(outcome, reason)
        trace = build_arm_trace(events)
        assert trace['installed'] == []
        assert trace['judged'] == ['a#1', 'b#1']


def test_compensation_only_and_l1_recall_new_are_kept_apart(adapter) -> None:
    build_arm_trace, case_from_events = adapter
    trace = build_arm_trace(full_events())
    assert trace['l1RecallNew'] == ['m#1', 'g#1']
    events = full_events()
    events[2] = decision(['a', 'b', 'm', 'k2'], ['u'], selected=['a', 'b'], compensation=['m'])
    trace = build_arm_trace(events)
    assert trace['compensationOnly'] == ['m#1']


def test_missing_decision_fields_are_unverifiable_not_zero_scores(adapter) -> None:
    build_arm_trace, case_from_events = adapter
    events = [item for item in full_events() if item['type'] != 'continuum/memory-decision']
    trace = build_arm_trace(events)
    assert trace['unverifiable'] == ['costUsd', 'k1Limit', 'sent', 'scored', 'judged', 'installed']
    for field in ('sent', 'scored', 'judged', 'installed'):
        assert field not in trace
    sample = case_from_events('missing', 'gold', ['a#1'], corpus_ids(), events, events)
    report = score_cases([sample], SPEC)
    assert report['evidence']['scorable'] == {'strict': 0, 'protect': 0}
    assert report['evidence']['finalHit'] == {'strict': 0, 'protect': 0}
    assert sum(report['evidence']['firstLoss']['strict'].values()) == 0
    assert report['unverifiable']['strict']['cases'] == 1
    assert report['unverifiable']['strict']['fields']['sent'] == 1
    assert report['unverifiable']['strict']['fields']['installed'] == 1


def test_sent_above_k1_and_installed_above_k2_are_rejected(adapter) -> None:
    build_arm_trace, case_from_events = adapter
    events = full_events()
    events[2] = decision(['a', 'b', 'm', 'k2'], ['u'], selected=['a', 'b'])
    events[2]['data']['evaluation']['policy']['maxRerankCandidates'] = 3
    with pytest.raises(ValueError, match='K1'):
        build_arm_trace(events, request_view=request_view('a'))
    events = full_events()
    events[2] = decision(['a', 'b', 'm'], [], selected=['a', 'b', 'm'])
    with pytest.raises(ValueError, match='K2'):
        build_arm_trace(events, request_view=request_view('a', 'b'))


def test_one_local_sample_flows_through_score_cases(adapter) -> None:
    build_arm_trace, case_from_events = adapter
    sample = case_from_events('local', 'gold', ['a#1'], corpus_ids(), full_events(), full_events(),
                              strict_request_view=request_view('a'), protect_request_view=request_view('a'))
    assert set(sample) == {'case_id', 'status', 'evidence', 'corpus', 'arms'}
    report = score_cases([sample], SPEC)
    assert report['evidence']['finalHit'] == {'strict': 1, 'protect': 1}
    assert report['denominator']['messageEvidenceCases'] == 1
    assert report['positions']['strict']['candidates'] == 9
    assert report['positions']['strict']['sent'] == 4


def test_multiple_recalls_require_and_use_explicit_correlation(adapter) -> None:
    build_arm_trace, case_from_events = adapter
    first = full_events()
    second = copy.deepcopy(full_events())
    for item in second:
        item['data']['recallId'] = 'r2'
        if 'evaluation' in item['data']:
            item['data']['evaluation']['recallId'] = 'r2'
        if item['type'] == 'continuum/memory-recall-decision':
            item['data']['turn'] = 2
    second[2] = decision(['b'], [], sent=['b'], selected=['b'])
    second[2]['data']['recallId'] = 'r2'
    second[2]['data']['evaluation']['recallId'] = 'r2'
    second[2]['data']['evaluation']['policy']['maxRerankCandidates'] = 1
    second[2]['data']['evaluation']['limits']['maxRerankCandidates'] = 1
    second[4] = injected('b')
    second[4]['data']['recallId'] = 'r2'
    view = request_view('b')
    view['turn'] = 2
    with pytest.raises(ValueError, match='recall_id'):
        build_arm_trace([*first, *second], request_view=view)
    trace = build_arm_trace([*first, *second], recall_id='r2', request_view=view)
    assert trace['sent'] == ['b#1']
    assert trace['judged'] == ['b#1']
    assert trace['installed'] == ['b#1']


def test_empty_settled_decision_does_not_fabricate_sent(adapter) -> None:
    build_arm_trace, case_from_events = adapter
    events = full_events()
    empty = decision([], [], selected=[])
    empty['data']['evaluation']['request'] = None
    empty['data']['evaluation'].pop('response')
    empty['data']['evaluation']['questionBindings'] = []
    events[2] = empty
    events = [item for item in events if item['type'] not in ('continuum/memory-injected', 'continuum/memory-budgeted')]
    events[-1] = recall_decision('skipped', 'selection-empty')
    trace = build_arm_trace(events, request_view={'turn': 1, 'step': 1, 'messages': []})
    assert trace['sent'] == []
    assert trace['scored'] == []
    assert trace['judged'] == []
    assert trace['installed'] == []


def test_arms_reject_changed_shared_query_or_initial_participants(adapter) -> None:
    build_arm_trace, case_from_events = adapter
    for mutate in (
        lambda events: events[0]['data'].update(query='changed'),
        lambda events: events[0]['data']['retrievalFacts']['participants'].pop(),
    ):
        protect = copy.deepcopy(full_events())
        mutate(protect)
        with pytest.raises(ValueError, match='shared input'):
            case_from_events('mismatch', 'gold', ['a#1'], corpus_ids(), full_events(), protect,
                             strict_request_view=request_view('a'), protect_request_view=request_view('a'))


def test_case_from_events_accepts_one_shot_event_iterables(adapter) -> None:
    build_arm_trace, case_from_events = adapter
    sample = case_from_events('generator', 'gold', ['a#1'], corpus_ids(),
                              (item for item in full_events()), (item for item in full_events()),
                              strict_request_view=request_view('a'), protect_request_view=request_view('a'))
    report = score_cases([sample], SPEC)
    assert report['evidence']['finalHit'] == {'strict': 1, 'protect': 1}
