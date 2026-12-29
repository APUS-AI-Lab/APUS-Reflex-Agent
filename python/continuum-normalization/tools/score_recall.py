"""Score recall evidence at six positions for three benchmarks without model calls.

One case's evidence is counted once, at the first completed position that loses it.
Unannotated or unmapped cases stay outside the message-evidence denominator instead
of being filled with zeros, and only official evidence can count as a miss.
"""

from __future__ import annotations

import argparse
from collections import defaultdict
from dataclasses import dataclass
from hashlib import sha256
import json
from math import log2
from pathlib import Path
import sqlite3
from typing import Any, Iterable


@dataclass(frozen=True)
class DatasetSpec:
    name: str
    groups: dict[str, int]
    total: int


DATASET_SPECS = {
    'longmemeval': DatasetSpec('longmemeval', {'gold': 479, 'gold_session_fallback': 21}, 500),
    'longmemeval-v2': DatasetSpec(
        'longmemeval-v2',
        {'gold': 683, 'partial_mapping': 27, 'unmapped': 188, 'unresolved': 4},
        902,
    ),
    'membench': DatasetSpec('membench', {'gold': 26628, 'unresolved': 5, 'unannotated': 4}, 26637),
}

FIRST_LOSS_REASONS = (
    'notInCorpus',
    'notInCandidates',
    'noWindowOverlap',
    'gate',
    'routeCapacity',
    'noFusionContribution',
    'jevCapacity',
    'unscored',
    'postJevOrder',
    'assemblyBytes',
)
ARMS = ('strict', 'protect')
CRITICAL_UNVERIFIABLE = frozenset({'sent', 'scored', 'judged', 'installed', 'recordIdentity'})


def _ids(name: str, values: Iterable[object] | None) -> dict[str, None]:
    """Return identity keys in first-seen order; duplicate occurrences collapse."""
    if values is None:
        return {}
    ordered: dict[str, None] = {}
    for value in values:
        ordered.setdefault(str(value), None)
    return ordered


def _stages(trace: dict[str, Any]) -> dict[str, dict[str, None]]:
    """Derive the six positions from the fields present in a trace."""
    candidates = _ids('candidates', trace.get('candidates'))
    window = _ids('windowScored', trace.get('windowScored') if 'windowScored' in trace else candidates)
    excluded = set(_ids('excluded', trace.get('excluded')))
    gated = {key: None for key in candidates if key not in excluded}
    after_gate = _ids('afterGate', trace.get('afterGate')) if 'afterGate' in trace else gated
    depth = _ids('depth', trace['depth']) if 'depth' in trace else _ids('depthOrdered', trace.get('depthOrdered'))
    if not depth:
        depth = after_gate
    fused_source = _ids('fused', trace['fused']) if 'fused' in trace else depth
    sent = _ids('sent', trace.get('sent'))
    scored = _ids('scored', trace.get('scored') if 'scored' in trace else sent)
    judged = _ids('judged', trace.get('judged') if 'judged' in trace else scored)
    installed_source = trace.get('installed') if trace.get('installed') is not None else trace.get('final')
    installed = _ids('installed', installed_source if installed_source is not None else judged)
    order_source = trace.get('depthOrdered') if trace.get('depthOrdered') is not None else trace.get('depth')
    stages = {
        'corpusEligible': _ids('eligible', trace.get('eligible')),
        'candidates': candidates,
        'window': window,
        'afterGate': after_gate,
        'depth': depth,
        'fused': fused_source,
        'sent': sent,
        'scored': scored,
        'judged': judged,
        'installed': installed,
        'depthOrder': _ids('depthOrdered', order_source),
    }
    # Metadata and L1 candidates can reach the gate without a lexical window hit,
    # so the gate stage nests under candidates, not under windowScored.
    nested = (
        (window, candidates), (after_gate, candidates), (depth, after_gate),
        (fused_source, depth), (sent, fused_source), (scored, sent),
        (judged, scored), (installed, judged),
    )
    for inner, outer in nested:
        if not set(inner) <= set(outer):
            raise ValueError('Evidence stages are not nested')
    return stages


def _first_loss(official: dict[str, None], corpus: dict[str, None], stages: dict[str, dict[str, None]],
                *, compensated: set[str]) -> dict[str, int]:
    """Assign each official evidence item exactly one loss position."""
    losses = dict.fromkeys(FIRST_LOSS_REASONS, 0)
    for key in official:
        sequence = (
            ('notInCorpus', key in corpus),
            ('notInCandidates', key in stages['candidates']),
            ('noWindowOverlap', key in stages['window']),
            ('gate', key not in compensated and key in stages['afterGate']),
            ('routeCapacity', key in stages['depth']),
            ('noFusionContribution', key in stages['fused']),
            ('jevCapacity', key in stages['sent']),
            ('unscored', key in stages['scored']),
            ('postJevOrder', key in stages['judged']),
            ('assemblyBytes', key in stages['installed']),
        )
        for reason, reached in sequence:
            if not reached:
                losses[reason] += 1
                break
    return losses


def _ndcg(order: list[str], gold: set[str], depth: int) -> float:
    dcg = sum(1.0 / log2(position + 2) for position, key in enumerate(order[:depth]) if key in gold)
    ideal = [1.0 / log2(position + 2) for position in range(min(len(gold), depth))]
    return dcg / sum(ideal) if ideal else 0.0


def _ranking(order: dict[str, None], gold: set[str], depth: int) -> dict[str, Any]:
    ordered = list(order)
    top = ordered[:depth]
    if not gold:
        return {'recallMacro': 0.0, 'recallMicro': 0.0, 'mrrMacro': 0.0, 'ndcgMacro': 0.0}
    hits = [key for key in top if key in gold]
    reciprocal = next((1.0 / (position + 1) for position, key in enumerate(ordered) if key in gold), 0.0)
    return {
        'recallMacro': len(set(hits)) / len(gold),
        'recallMicro': len(set(hits)) / len(gold),
        'mrrMacro': reciprocal,
        'ndcgMacro': _ndcg(ordered, gold, depth),
    }


def _arm_report(arm: str, sample: dict[str, Any], spec: DatasetSpec, depth: int,
                totals: dict[str, Any]) -> None:
    trace = sample['arms'][arm]
    unverifiable = _ids('unverifiable', trace.get('unverifiable'))
    for field in unverifiable:
        totals['unverifiable'][arm]['fields'][field] += 1
    if CRITICAL_UNVERIFIABLE & unverifiable.keys():
        totals['unverifiable'][arm]['cases'] += 1
        return
    stages = _stages(trace)
    status = sample['status']
    official = _ids('evidence', sample.get('evidence'))
    corpus = _ids('corpus', sample.get('corpus'))
    if not set(stages['candidates']) <= set(corpus):
        raise ValueError('Candidate belongs to a corpus outside the eligible set')
    if status == 'gold':
        compensated = set(_ids('compensationOnly', trace.get('compensationOnly')))
        losses = _first_loss(official, corpus, stages, compensated=compensated)
        for reason, count in losses.items():
            totals['evidence']['firstLoss'][arm][reason] += count
        hit = len(official.keys() & stages['installed'].keys())
        totals['evidence']['finalHit'][arm] += hit
        totals['evidence']['scorable'][arm] += len(official)
        totals['ranking']['samples'][arm].append(_ranking(stages['depthOrder'], set(official), depth))
        added = _ids('l1RecallNew', trace.get('l1RecallNew'))
        for key in (set(added) if trace.get('l1RecallNew') is not None
                    else set(stages['window']) - set(stages['candidates'])):
            if key in official:
                totals['positions'][arm]['l1RecallNewEvidence'] += 1
    if status == 'gold_session_fallback':
        gold = set(official) & set(corpus)
        totals['evidence']['sessionFallback'][arm]['cases'] += 1
        totals['evidence']['sessionFallback'][arm]['casesWithHit'] += bool(gold & stages['installed'].keys())
    elif status not in ('gold', 'gold_session_fallback'):
        return
    candidates = stages['candidates']
    if status == 'gold':
        for key in set(_ids('compensationOnly', trace.get('compensationOnly'))):
            totals['flags'][arm]['compensationOnlyHits'] += key in stages['installed']
        if trace.get('multiRouteTieWithoutScore'):
            totals['flags'][arm]['multiRouteTieWithoutScoreCases'].append(sample['case_id'])
    totals['flags'][arm]['unsettledRoutes'] += len(_ids('unsettled', trace.get('unsettled')))
    totals['flags'][arm]['failures'] += bool(trace.get('failure'))
    if trace.get('elapsedMs') is not None:
        totals['flags'][arm]['elapsedMs'] += float(trace['elapsedMs'])
        totals['flags'][arm]['elapsedMsObservations'] += 1
    if trace.get('costUsd') is not None:
        totals['flags'][arm]['costUsd'] += float(trace['costUsd'])
        totals['flags'][arm]['costUsdObservations'] += 1
    totals['positions'][arm]['candidates'] += len(candidates)
    totals['positions'][arm]['sent'] += len(stages['sent'])


def _ranking_totals(samples: list[dict[str, Any]], depth: int) -> dict[str, Any]:
    report: dict[str, Any] = {'depth': depth}
    for metric in ('recallMacro', 'recallMicro', 'mrrMacro', 'ndcgMacro'):
        report[metric] = sum(row[metric] for row in samples) / len(samples) if samples else 0.0
    return report


def score_cases(cases: list[dict[str, Any]], spec: DatasetSpec, *, depth: int = 8) -> dict[str, Any]:
    """Score one dataset's cases; each official evidence counts once at its first loss."""
    actual: dict[str, int] = defaultdict(int)
    for sample in cases:
        actual[sample['status']] += 1
    if dict(actual) != spec.groups:
        raise ValueError(f'{spec.name} denominator {dict(actual)} differs from the frozen groups')
    if len(cases) != spec.total:
        raise ValueError(f'{spec.name} has {len(cases)} cases, expected {spec.total}')
    totals: dict[str, Any] = {
        'denominator': {
            'dataset': spec.name,
            'actualGroups': dict(actual),
            'totalCases': len(cases),
            'messageEvidenceCases': actual.get('gold', 0),
            'nonMessageEvidenceCases': len(cases) - actual.get('gold', 0) - actual.get('unresolved', 0),
            'unresolvedCases': actual.get('unresolved', 0),
        },
        'evidence': {
            'scorable': dict.fromkeys(ARMS, 0),
            'finalHit': dict.fromkeys(ARMS, 0),
            'firstLoss': {arm: dict.fromkeys(FIRST_LOSS_REASONS, 0) for arm in ARMS},
            'sessionFallback': {arm: {'cases': 0, 'casesWithHit': 0} for arm in ARMS},
        },
        'ranking': {'samples': {arm: [] for arm in ARMS}},
        'positions': {arm: {'l1RecallNewEvidence': 0, 'candidates': 0, 'sent': 0} for arm in ARMS},
        'flags': {arm: {'compensationOnlyHits': 0, 'unsettledRoutes': 0, 'failures': 0,
                        'elapsedMs': 0.0, 'costUsd': 0.0, 'elapsedMsObservations': 0, 'costUsdObservations': 0,
                        'multiRouteTieWithoutScoreCases': []} for arm in ARMS},
        'unverifiable': {arm: {'cases': 0, 'fields': defaultdict(int)} for arm in ARMS},
        'unannotatedCandidates': 0,
    }
    for sample in cases:
        totals['unannotatedCandidates'] += len(
            _ids('unannotatedCandidates', sample['arms']['strict'].get('unannotatedCandidates')))
        if sample['status'] not in ('gold', 'gold_session_fallback'):
            continue
        for arm in ARMS:
            _arm_report(arm, sample, spec, depth, totals)
    totals['ranking'] = {arm: _ranking_totals(totals['ranking']['samples'][arm], depth) for arm in ARMS}
    return totals


# --- LongMemEval Jev runner report (original four stages) -------------------

LEGACY_STAGES = ('beforeGate', 'afterGate', 'sent', 'top8')


def _legacy_groups(row: dict) -> tuple[set[str], ...]:
    before = set(row['baseline']) | set(row['l1Ranked'])
    gate = row.get('gate') or {}
    after = before - set(gate.get('excludedIds', []))
    if row['arm'] == 'strict' and gate.get('outcome') == 'empty-categories':
        after = set()
    sent = set(row['sentForJudgement'])
    top = set(row['final'])
    if len(sent) > 16 or len(top) > 8 or not top <= sent <= after <= before:
        raise ValueError('Candidate membership or limit is inconsistent')
    return before, after, sent, top


def _legacy_first_loss(official: set[str], eligible: set[str],
                       sections: tuple[set[str], ...]) -> dict[str, int]:
    before, after, sent, top = sections
    if not top <= sent <= after <= before <= eligible:
        raise ValueError('Evidence stages are not nested within the eligible corpus')
    return {
        'outsideUserScope': len(official - eligible),
        'candidateGeneration': len(official & (eligible - before)),
        'categoryGate': len(official & (before - after)),
        'judgingBudget': len(official & (after - sent)),
        'afterRelevanceJudgment': len(official & (sent - top)),
        'finalHit': len(official & top),
    }


def score_longmemeval_legacy(directory: Path, *, allow_partial: bool = False,
                             diagnostic_mock: bool = False, expected_cases: int = 500) -> dict:
    """Keep unexecuted and unscorable cases out of the measured denominator."""
    from collections import Counter

    directory = Path(directory)
    manifest_raw = (directory / 'manifest.json').read_bytes()
    manifest = json.loads(manifest_raw)
    frozen_cases = {row['id']: row for row in manifest['cases']}
    expected = set(frozen_cases)
    index_raw = (Path(manifest['dataset']) / 'index.jsonl').read_bytes()
    if sha256(index_raw).hexdigest() != manifest['indexSha256'] or len(expected) != expected_cases:
        raise ValueError('Evaluation manifest differs from the source index')
    truth = {row['case_id']: row for line in index_raw.splitlines() if (row := json.loads(line))}
    if truth.keys() != expected:
        raise ValueError('Evaluation manifest is missing source cases')
    root = directory / ('mock.sqlite' if diagnostic_mock else 'jev.sqlite')
    with sqlite3.connect(root.resolve(strict=True).as_uri() + '?mode=ro', uri=True) as connection:
        connection.execute('BEGIN')
        identity = json.loads(connection.execute('SELECT identity FROM run WHERE id=1').fetchone()[0])
        cache_size = connection.execute('SELECT COUNT(*) FROM replies').fetchone()[0]
        stored = dict(connection.execute('SELECT id,result FROM completed'))
    if identity['manifestSha256'] != sha256(manifest_raw).hexdigest():
        raise ValueError('Stored results use a different manifest')
    if identity['protocol'] != ('mock' if diagnostic_mock else 'typesafe'):
        raise ValueError('Stored results do not use the requested provider mode')
    if not stored.keys() <= expected or not allow_partial and stored.keys() != expected:
        raise ValueError(f'Not all {expected_cases} case pairs have settled')
    counts = Counter()
    by_arm = defaultdict(Counter)
    by_first_loss = defaultdict(Counter)
    for case_id, data in stored.items():
        index = truth[case_id]
        status = index['evidence_status']
        case_path = (Path(manifest['dataset']) / index['path']).resolve(strict=True)
        if not case_path.is_relative_to(Path(manifest['dataset'])):
            raise ValueError('Case path is outside the dataset')
        case_bytes = case_path.read_bytes()
        if sha256(case_bytes).hexdigest() != frozen_cases[case_id]['sha256']:
            raise ValueError(f'Case content changed: {case_id}')
        case = json.loads(case_bytes)
        messages = case['messages']
        eligible = {str(position) for position, row in enumerate(messages)
                    if row['role'] == 'user' and isinstance(row['content'], str) and row['content'].strip()}
        pair = {row['arm']: row for row in json.loads(data)}
        if pair.keys() != set(ARMS) or any(
            row['case'] != case_id or row['sourceCount'] != len(eligible) or row.get('failure')
            or not row['querySettled'] or row['classified'] != len(eligible) for row in pair.values()
        ):
            raise ValueError(f'Incomplete or invalid pair: {case_id}')
        for field in ('taxonomy', 'queryTags', 'baseline'):
            if pair['strict'][field] != pair['protect'][field]:
                raise ValueError(f'Changed shared input: {case_id}')
        counts[status] += 1
        official = {str(i) for i in index['evidence_message_indices']}
        gold = official & eligible
        if status == 'gold':
            counts['officialMessageEvidence'] += len(official)
        if gold and status == 'gold':
            counts['scorableMessageCases'] += 1
            counts['eligibleMessageEvidence'] += len(gold)
        for arm, row in pair.items():
            sections = _legacy_groups(row)
            if not sections[0] <= eligible:
                raise ValueError(f'Candidate belongs to a different case: {case_id}')
            if status == 'gold':
                by_first_loss[arm].update(_legacy_first_loss(official, eligible, sections))
            for stage, stage_ids in zip(LEGACY_STAGES, sections, strict=True):
                by_arm[arm][stage + 'Candidates'] += len(stage_ids)
                if status == 'gold':
                    by_arm[arm][stage + 'Evidence'] += len(stage_ids & gold)
                if status == 'gold_session_fallback':
                    by_arm[arm][stage + 'SessionCasesWithHit'] += bool(stage_ids & gold)
    return {'providerMode': 'diagnostic-mock' if diagnostic_mock else 'real-Jev', 'completedCases': len(stored),
            'expectedCases': expected_cases, 'cachedReplies': cache_size, 'denominators': dict(counts),
            'arms': {arm: dict(counts) for arm, counts in by_arm.items()},
            'messageEvidenceFirstLoss': {arm: dict(counts) for arm, counts in by_first_loss.items()}}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    parser.add_argument('--allow-partial', action='store_true')
    parser.add_argument('--diagnostic-mock', action='store_true')
    args = parser.parse_args()
    report = score_longmemeval_legacy(args.directory, allow_partial=args.allow_partial,
                                      diagnostic_mock=args.diagnostic_mock)
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
