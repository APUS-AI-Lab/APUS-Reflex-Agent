"""Adapt Continuum/Jev Session events and request-view into the P6 trace.

The adapter correlates one ``recallId``, preserves versioned record identity,
and uses ``questionBindings`` for the candidates actually sent to Jev. The
request view, not the earlier injection event, proves which records reached the
model input. Missing facts stay unverifiable instead of becoming empty stages.
"""

from __future__ import annotations

from typing import Any, Iterable, Mapping
import json
import sqlite3

DIRECT_ROUTES = ('2', '3', '4', '5', '6', '7', '8')
GATE_EXCLUSIONS = {'l1-gate'}
DEPTH_EXCLUSIONS = {'route-capacity', 'unsettled'}
FUSION_EXCLUSIONS = {'no-fusion-contribution', 'no-window-match', 'no-query-match'}
PROTOCOL_K1_LIMIT = 16
UNVERIFIABLE_ALWAYS = ('costUsd',)


def read_derived_trace(path: str, user_partition: str, recall_id: str) -> dict[str, Any]:
    """Read one user-owned derived recall payload from a real SQLite file."""
    connection = sqlite3.connect(f'file:{path}?mode=ro', uri=True)
    try:
        row = connection.execute(
            'SELECT payload_json FROM bm25_recall_traces WHERE user_id = ? AND recall_id = ?',
            (user_partition, recall_id),
        ).fetchone()
    finally:
        connection.close()
    if row is None:
        raise ValueError(f'no derived recall for user={user_partition}, recallId={recall_id}')
    payload = json.loads(row[0])
    if not isinstance(payload, dict):
        raise ValueError('derived recall payload must be a JSON object')
    if payload.get('recallId', recall_id) != recall_id:
        raise ValueError('derived recall recallId mismatch')
    return {**payload, 'recallId': recall_id}


def _record(ref: Mapping[str, Any]) -> Mapping[str, Any]:
    nested = ref.get('record')
    return nested if isinstance(nested, Mapping) else ref


def _key(ref: Mapping[str, Any]) -> str:
    record = _record(ref)
    record_id = str(record['recordId'])
    revision = record.get('revision')
    return record_id if revision is None else f'{record_id}#{revision}'


def _recall_events(events: Iterable[Mapping[str, Any]], recall_id: str | None) -> tuple[list[Mapping[str, Any]], Mapping[str, Any]]:
    events = list(events)
    retrievals = [event for event in events if event.get('type') == 'continuum/memory-retrieval']
    if recall_id is None:
        if len(retrievals) != 1:
            raise ValueError('recall_id is required when events contain zero or multiple retrieval recalls')
        retrieval = retrievals[0].get('data') or {}
        recall_id = retrieval.get('recallId')
    else:
        matches = [event for event in retrievals if (event.get('data') or {}).get('recallId') == recall_id]
        if len(matches) != 1:
            raise ValueError(f'expected one retrieval for recallId={recall_id}, found {len(matches)}')
        retrieval = matches[0].get('data') or {}

    def belongs(event: Mapping[str, Any]) -> bool:
        data = event.get('data') or {}
        event_recall = data.get('recallId', (data.get('evaluation') or {}).get('recallId'))
        return event_recall == recall_id

    related = [event for event in events if event.get('type') == 'continuum/memory-retrieval' or belongs(event)]
    if not any(event.get('type') == 'continuum/memory-retrieval' for event in related):
        raise ValueError('continuum/memory-retrieval is required to build a trace')
    return related, retrieval


def _last(events: Iterable[Mapping[str, Any]], kind: str) -> Mapping[str, Any] | None:
    matches = [event.get('data') or {} for event in events if event.get('type') == kind]
    return matches[-1] if matches else None


def _all_refs(retrieval: Mapping[str, Any], scored: Mapping[str, Any] | None) -> dict[str, dict]:
    facts = retrieval.get('retrievalFacts') or {}
    refs: dict[str, dict] = {}

    def add(value: Mapping[str, Any]) -> None:
        record = _record(value)
        key = _key(record)
        entry = refs.setdefault(key, {'recordId': str(record['recordId']), 'revision': record.get('revision')})
        for field in ('routeContributions', 'snapshotVersion', 'fusedRank', 'fusedScore',
                      'recordSessionId', 'recordEventSeq'):
            if record.get(field) is not None:
                entry[field] = dict(record[field]) if field == 'routeContributions' else record[field]

    for value in [*(facts.get('participants') or []), *(facts.get('candidates') or []), *(facts.get('handoff') or [])]:
        add(value)
    for candidate in (scored or {}).get('candidates') or []:
        record_id = str(candidate['id'])
        if not any(ref['recordId'] == record_id for ref in refs.values()):
            refs[record_id] = {'recordId': record_id, 'revision': None}
    return refs


def _resolve(record_id: str, refs: Mapping[str, Mapping[str, Any]]) -> str:
    if record_id in refs:
        return record_id
    candidates = [key for key, ref in refs.items() if ref['recordId'] == record_id]
    return candidates[0] if len(candidates) == 1 else record_id


def _earlier_messages(events: Iterable[Mapping[str, Any]], recall: Mapping[str, Any]) -> dict[str, Mapping[str, Any]]:
    """Match a prior injection to its original message in the same ordered Session log."""
    announced = set()
    carried = {}
    for event in events:
        data = event.get('data') or {}
        if event.get('type') == 'continuum/memory-recall-decision':
            if data is recall:
                break
            if (data.get('outcome') == 'injected' and data.get('resultMessageId')
                    and data.get('recallId') and data['recallId'] != recall.get('recallId')
                    and (data['turn'], data['step']) < (recall['turn'], recall['step'])):
                announced.add(data['resultMessageId'])
        elif event.get('type') == 'user/message' and data.get('id') in announced:
            carried[data['id']] = data
    return carried


def _view_record_ids(request_view: Mapping[str, Any], recall: Mapping[str, Any] | None,
                     injected: Mapping[str, Any] | None, history: Iterable[Mapping[str, Any]]) -> list[str]:
    messages = [message for message in request_view.get('messages') or []
                if (message.get('source') or {}).get('kind') == 'continuum-memory']
    if recall is not None:
        if request_view.get('turn') != recall.get('turn') or request_view.get('step') != recall.get('step'):
            raise ValueError('request-view turn/step does not match the recall decision')
        result_id = recall.get('resultMessageId')
        if recall.get('outcome') == 'injected' and result_id is not None:
            messages = [message for message in messages if message.get('id') == result_id]
            if len(messages) > 1:
                raise ValueError('duplicate result message in request-view')
            if messages:
                records = messages[0]['source'].get('recordIds')
                if not isinstance(records, list) or not all(isinstance(x, str) and x for x in records):
                    raise ValueError('request-view memory message requires explicit recordIds')
        if recall.get('outcome') != 'injected' and messages:
            carried = _earlier_messages(history, recall)
            if any(message.get('id') == result_id or carried.get(message.get('id')) != message for message in messages):
                raise ValueError('a failed or skipped recall appears in request-view')
            return []
        if recall.get('outcome') == 'injected' and not messages:
            raise ValueError('the injected recall message is absent from request-view')
    ids = [str(record_id) for message in messages for record_id in (message.get('source') or {}).get('recordIds') or []]
    if injected is not None:
        event_ids = [str(record_id) for record_id in injected.get('injectedIds') or []]
        if ids != event_ids and (len(ids) < len(event_ids) or ids != event_ids[:len(ids)]):
            raise ValueError('request-view and memory-injected name different record sets')
    return ids


def _with_derived(events: Iterable[Mapping[str, Any]], derived: Mapping[str, Any] | None,
                  recall_id: str | None) -> list[Mapping[str, Any]]:
    """Project derived hybrid facts onto the existing adapter without copying record text."""
    events = list(events)
    if derived is None:
        return events
    recall_id = derived.get('recallId', recall_id)
    facts = derived.get('retrievalFacts')
    if recall_id is None or not isinstance(facts, Mapping):
        raise ValueError('derived recall requires recallId and retrievalFacts')
    policy = facts.get('retrievalPolicy') or {}
    routes = facts.get('routes') or []
    query = routes[0].get('query') if routes and isinstance(routes[0], Mapping) else None
    retrieval = {
        'type': 'continuum/memory-retrieval',
        'data': {
            'query': query, 'candidatePool': 'hybrid', 'limits': policy, 'recallId': recall_id,
            'retrievalFacts': facts,
        },
    }
    participants = facts.get('participants') or []
    scored = {
        'type': 'continuum/memory-scored',
        'data': {
            'recallId': recall_id,
            'matchedRecords': sum(row.get('score', 0) > 0 for row in participants),
            'candidates': [{
                'id': _record(row)['recordId'], 'score': row.get('score', 0),
                'matchedTerms': row.get('matchedTerms') or [],
            } for row in participants],
        },
    }
    injected_ids = [str(record_id) for record_id in derived.get('injectedIds') or []]
    injected = {
        'type': 'continuum/memory-injected',
        'data': {'recallId': recall_id, 'injectedIds': injected_ids, 'injectedRecords': len(injected_ids)},
    }
    dropped = derived.get('dropped') or []
    budgeted = {
        'type': 'continuum/memory-budgeted',
        'data': {'recallId': recall_id, 'stage': 'selection', 'dropped': dropped, 'droppedRecords': len(dropped)},
    }
    selection = derived.get('selection')
    if selection is not None and not isinstance(selection, Mapping):
        raise ValueError('derived selection must be an object or null')
    selection = selection or {}
    selection_policy = selection.get('policy') or {}
    raw_bindings = selection.get('questionBindings')
    bindings = [] if derived.get('selection') is None else raw_bindings if isinstance(raw_bindings, list) else []
    evaluation = {
        'version': 1, 'strategy': 'batch-relevance',
        'phase': 'settled' if derived.get('selection') is None or isinstance(raw_bindings, list) else 'unknown',
        'request': {'state': {'query': query}, 'questions': {row['key']: {} for row in bindings}} if bindings else None,
        'questionBindings': bindings,
        'rankedIds': selection.get('rankedIds') or [], 'unscoredIds': selection.get('unscoredIds') or [],
        'policy': selection_policy,
        'limits': {
            'candidatePool': 'hybrid',
            'maxCandidates': selection_policy.get('maxCandidates', policy.get('maxCandidates')),
            'maxRerankCandidates': selection_policy.get('maxRerankCandidates'),
        },
        'recallId': recall_id,
    }
    if bindings:
        evaluation['response'] = {'answers': {}}
    for field in ('l1Route', 'routing'):
        if selection.get(field) is not None:
            evaluation[field] = selection[field]
    decision = {
        'type': 'continuum/memory-decision',
        'data': {
            'version': 1, 'mode': 'active',
            'selectedIds': selection.get('judgedIds', selection.get('selectedIds') or []),
            'baselineIds': selection.get('baselineIds') or [], 'outcome': selection.get('outcome', 'unknown'),
            'recallId': recall_id, 'evaluation': evaluation,
            **({'failure': selection['failure']} if selection.get('failure') is not None else {}),
        },
    }
    return [*events, retrieval, scored, budgeted, injected, decision]


def build_arm_trace(events: Iterable[Mapping[str, Any]], *, recall_id: str | None = None,
                    request_view: Mapping[str, Any] | None = None,
                    derived_trace: Mapping[str, Any] | None = None) -> dict[str, Any]:
    """Build one recall's positional trace from actual events and its request view.

    @param events - Session event envelopes in append order.
    @param recall_id - required when ``events`` contains multiple retrieval recalls.
    @param request_view - the loop request returned by ``session/request-view``.
    @returns P6 fields plus identity, route, K1/K2 and unverifiable evidence.
    """
    history = list(events)
    events, retrieval = _recall_events(_with_derived(history, derived_trace, recall_id), recall_id)
    facts = retrieval.get('retrievalFacts') or {}
    scored_event = _last(events, 'continuum/memory-scored')
    budgeted_events = [event.get('data') or {} for event in events if event.get('type') == 'continuum/memory-budgeted']
    injected = _last(events, 'continuum/memory-injected')
    recall = _last(events, 'continuum/memory-recall-decision')
    decisions = [event.get('data') or {} for event in events if event.get('type') == 'continuum/memory-decision']
    settled = [decision for decision in decisions if (decision.get('evaluation') or {}).get('phase') == 'settled']
    decision = settled[-1] if settled else decisions[-1] if decisions else None
    evaluation = (decision or {}).get('evaluation') or {}
    decision_settled = evaluation.get('phase') == 'settled'
    unverifiable = list(UNVERIFIABLE_ALWAYS)

    refs = _all_refs(retrieval, scored_event)
    excluded: dict[str, str] = {}
    revisioned = list((derived_trace or {}).get('excludedRecords') or [])
    revisioned_ids = {str(entry['recordId']) for entry in revisioned}
    legacy = [entry for entry in facts.get('excluded') or [] if str(entry['recordId']) not in revisioned_ids]
    for entry in revisioned:
        key = _key(entry)
        excluded.setdefault(key, str(entry['reason']))
        refs.setdefault(key, {'recordId': str(entry['recordId']), 'revision': entry.get('revision')})
    for entry in legacy:
        key = _resolve(str(entry['recordId']), refs)
        excluded.setdefault(key, str(entry['reason']))
        refs.setdefault(key, {'recordId': str(entry['recordId']), 'revision': entry.get('revision')})
    if any(ref['revision'] is None for ref in refs.values()):
        unverifiable.append('recordIdentity')

    candidates = list(refs)

    def ordered(keys: Iterable[str]) -> list[str]:
        wanted = set(keys)
        return [key for key in refs if key in wanted] + sorted(wanted - set(refs))

    window = ordered(_resolve(str(candidate['id']), refs)
                     for candidate in (scored_event or {}).get('candidates') or []
                     if candidate.get('score', 0) > 0)
    after_gate = ordered(key for key in candidates if excluded.get(key) not in GATE_EXCLUSIONS)
    depth = ordered(key for key in after_gate if excluded.get(key) not in DEPTH_EXCLUSIONS)
    fused = ordered(key for key in depth if excluded.get(key) not in FUSION_EXCLUSIONS)
    if not set(window) <= set(candidates):
        raise ValueError('windowScored is not a subset of candidates')

    policy = evaluation.get('policy') or {}
    evaluation_limits = evaluation.get('limits') or {}
    k1_limit = policy.get('maxRerankCandidates', evaluation_limits.get('maxRerankCandidates'))
    k2_limit = policy.get('maxCandidates', evaluation_limits.get('maxCandidates',
                          (retrieval.get('limits') or {}).get('maxCandidates')))
    if k1_limit is None:
        unverifiable.append('k1Limit')
    if k2_limit is None:
        unverifiable.append('k2Limit')

    sent: list[str] | None = None
    scored: list[str] | None = None
    judged: list[str] | None = None
    compensation: list[str] = []
    bindings = [row for row in evaluation.get('questionBindings') or [] if row.get('stage') == 'relevance']
    if decision_settled and bindings:
        sent = [_resolve(str(row['candidateId']), refs) for row in bindings]
        if evaluation.get('response') is not None:
            ranked = [_resolve(str(record_id), refs) for record_id in evaluation.get('rankedIds') or []]
            scored = [record_id for record_id in ranked if record_id in set(sent)]
            if set(scored) != set(sent):
                unverifiable.append('scored')
                scored = None
            else:
                judged = [_resolve(str(record_id), refs) for record_id in (decision or {}).get('selectedIds') or []]
        else:
            unverifiable.append('scored')
    elif decision_settled and evaluation.get('request') is None:
        sent = []
        scored = []
        judged = [_resolve(str(record_id), refs) for record_id in (decision or {}).get('selectedIds') or []]
    if sent is None:
        unverifiable.append('sent')
    if scored is None:
        unverifiable.append('scored')
    if judged is None:
        unverifiable.append('judged')
    if judged is not None and scored is not None and not set(judged) <= set(scored):
        raise ValueError('K2 selectedIds contain an unscored record')
    if sent is not None:
        if not set(sent) <= set(fused):
            raise ValueError('sent candidates did not survive fusion')
        if len(sent) > PROTOCOL_K1_LIMIT or k1_limit is not None and len(sent) > k1_limit:
            raise ValueError(f'sent exceeds configured K1={k1_limit}')
    if judged is not None and k2_limit is not None and len(judged) > k2_limit:
        raise ValueError(f'judged exceeds K2={k2_limit}')
    for row in (evaluation.get('l1Route') or {}).get('rows') or []:
        if row.get('compensation'):
            compensation.append(_resolve(str(row['recordId']), refs))

    installed: list[str] | None = None
    if request_view is not None:
        view_ids = _view_record_ids(request_view, recall, injected, history)
        installed = [_resolve(record_id, refs) for record_id in view_ids]
        if judged is None:
            unverifiable.append('installed')
            installed = None
        elif not set(installed) <= set(judged):
            raise ValueError('request-view contains an unscored or unselected record')
    elif recall is not None and recall.get('outcome') != 'injected':
        installed = []
    elif judged == [] and (injected is None or injected.get('injectedRecords') == 0):
        installed = []
    else:
        unverifiable.append('installed')

    k2_excluded = ordered(key for key in scored or [] if judged is not None and key not in set(judged))
    for stage in budgeted_events:
        if stage.get('stage') != 'selection':
            continue
        for drop in stage.get('dropped') or []:
            key = _resolve(str(drop['id']), refs)
            if drop.get('reason') == 'jev-k2' and key not in k2_excluded:
                k2_excluded.append(key)
    if set(k2_excluded) & set(installed or []):
        raise ValueError('a K2-excluded record appears in request-view')

    fused_order = sorted(fused, key=lambda key: (refs.get(key, {}).get('fusedRank') is None,
                                                refs.get(key, {}).get('fusedRank') or 0, key))
    started, ended = facts.get('startedAt'), facts.get('endedAt')
    elapsed = ended - started if isinstance(started, (int, float)) and isinstance(ended, (int, float)) else None
    if elapsed is None:
        unverifiable.append('elapsedMs')
    l1_new = [key for key in candidates if 'l1' in (refs.get(key, {}).get('routeContributions') or {})
              and not any(route in (refs.get(key, {}).get('routeContributions') or {}) for route in DIRECT_ROUTES)]
    unsettled = [key for key, reason in excluded.items() if reason == 'unsettled']
    gate_excluded = [key for key, reason in excluded.items() if reason in GATE_EXCLUSIONS]
    delivery = 'unverifiable'
    if recall is not None and recall.get('outcome') in ('skipped', 'failed'):
        delivery = recall['outcome']
    elif (recall is not None and recall.get('outcome') == 'injected' and recall.get('resultMessageId')
          and request_view is not None and installed is not None):
        delivery = 'records' if installed else 'empty'
    trace: dict[str, Any] = {
        'delivery': delivery,
        'missingEvidence': (facts.get('coverage') or {}).get('missingEvidence'),
        'candidates': candidates,
        'windowScored': window,
        'afterGate': after_gate,
        'depth': depth,
        'fused': fused,
        'depthOrdered': fused_order,
        'l1RecallNew': ordered(l1_new),
        'compensationOnly': ordered(compensation),
        'unsettled': ordered(unsettled),
        'excluded': [{'recordId': key, 'reason': reason} for key, reason in excluded.items()],
        'gateExcluded': ordered(gate_excluded),
        'recordRefs': dict(refs),
        'snapshotVersion': facts.get('snapshotVersion'),
        'routes': [route.get('routeId') for route in facts.get('routes') or []],
        'participants': [_key(ref) for ref in facts.get('participants') or []],
        'k1': {'size': None if sent is None else len(sent), 'limit': k1_limit},
        'k2': {'size': None if judged is None else len(judged), 'limit': k2_limit,
               'excluded': k2_excluded},
        'recallComplete': (facts.get('coverage') or {}).get('complete'),
        'failure': (decision or {}).get('failure'),
        'elapsedMs': elapsed,
        'costUsd': None,
        'unverifiable': list(dict.fromkeys(unverifiable)),
        'recallOutcome': None if recall is None else recall.get('outcome'),
        'recallReason': None if recall is None else recall.get('reason'),
    }
    for name, value in (('sent', sent), ('scored', scored), ('judged', judged), ('installed', installed)):
        if value is not None:
            trace[name] = value
    return trace


def _shared_input(events: Iterable[Mapping[str, Any]], recall_id: str | None) -> dict[str, Any]:
    related, retrieval = _recall_events(events, recall_id)
    decisions = [event.get('data') or {} for event in related if event.get('type') == 'continuum/memory-decision']
    settled = [decision for decision in decisions if (decision.get('evaluation') or {}).get('phase') == 'settled']
    decision = settled[-1] if settled else decisions[-1] if decisions else None
    routing = ((decision or {}).get('evaluation') or {}).get('routing')
    return {
        'query': retrieval.get('query'),
        'candidatePool': retrieval.get('candidatePool'),
        'scopes': None if retrieval.get('scopes') is None else tuple(retrieval['scopes']),
        'participants': tuple(_key(row) for row in (retrieval.get('retrievalFacts') or {}).get('participants') or []),
        'taxonomy': None if routing is None else routing.get('taxonomy'),
        'queryTags': None if routing is None else tuple(routing.get('tags') or []),
    }


def case_from_events(case_id: str, status: str, evidence: Iterable[str], corpus: Iterable[str],
                     strict_events: Iterable[Mapping[str, Any]], protect_events: Iterable[Mapping[str, Any]],
                     *, strict_request_view: Mapping[str, Any] | None = None,
                     protect_request_view: Mapping[str, Any] | None = None,
                     recall_id: str | None = None,
                     strict_derived: Mapping[str, Any] | None = None,
                     protect_derived: Mapping[str, Any] | None = None) -> dict[str, Any]:
    """Build one ``score_cases`` sample after proving both arms share their inputs."""
    strict_events = _with_derived(strict_events, strict_derived, recall_id)
    protect_events = _with_derived(protect_events, protect_derived, recall_id)
    strict_input = _shared_input(strict_events, recall_id)
    protect_input = _shared_input(protect_events, recall_id)
    if strict_input != protect_input:
        changed = [name for name in strict_input if strict_input[name] != protect_input[name]]
        raise ValueError(f"strict/protect changed shared input: {', '.join(changed)}")
    return {
        'case_id': case_id,
        'status': status,
        'evidence': list(evidence),
        'corpus': list(corpus),
        'arms': {
            'strict': build_arm_trace(strict_events, recall_id=recall_id, request_view=strict_request_view),
            'protect': build_arm_trace(protect_events, recall_id=recall_id, request_view=protect_request_view),
        },
    }
