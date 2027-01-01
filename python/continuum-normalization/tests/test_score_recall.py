"""Check six-position recall evidence scoring with synthetic manifests only."""

from hashlib import sha256
import importlib.util
import json
from pathlib import Path
import sqlite3
import sys

import pytest

TOOLS = Path(__file__).resolve().parents[1] / 'tools'
sys.path.insert(0, str(TOOLS))

from score_recall import DATASET_SPECS, DatasetSpec, score_cases, score_longmemeval_legacy


def trace(**overrides: object) -> dict:
    base = {'candidates': ['a']}
    base.update(overrides)
    return base


def case(case_id: str, status: str, evidence: object, corpus: object, strict: dict, protect: dict) -> dict:
    return {'case_id': case_id, 'status': status, 'evidence': evidence, 'corpus': corpus,
            'arms': {'strict': strict, 'protect': protect}}


def one_case(case_id: str = 'c1', **overrides: object) -> dict:
    strict = trace(**overrides)
    return case(case_id, 'gold', ['a'], ['a'], strict, dict(strict))


SPEC = DatasetSpec('synthetic', {'gold': 1}, 1)


def test_dataset_denominators_are_frozen_per_benchmark() -> None:
    longmemeval = DATASET_SPECS['longmemeval']
    v2 = DATASET_SPECS['longmemeval-v2']
    membench = DATASET_SPECS['membench']
    assert (longmemeval.groups, longmemeval.total) == ({'gold': 479, 'gold_session_fallback': 21}, 500)
    assert (v2.groups, v2.total) == (
        {'gold': 683, 'partial_mapping': 27, 'unmapped': 188, 'unresolved': 4}, 902)
    assert (membench.groups, membench.total) == (
        {'gold': 26628, 'unresolved': 5, 'unannotated': 4}, 26637)
    assert v2.groups['partial_mapping'] + v2.groups['unmapped'] == 215


def test_missing_mapping_stays_outside_message_evidence_denominator() -> None:
    spec = DatasetSpec('longmemeval-v2', {'gold': 2, 'partial_mapping': 1, 'unmapped': 1, 'unresolved': 1}, 5)
    cases = [
        one_case('g1'), one_case('g2'),
        case('p1', 'partial_mapping', ['a'], ['a'], trace(), trace()),
        case('u1', 'unmapped', ['a'], ['a'], trace(), trace()),
        case('x1', 'unresolved', ['a'], ['a'], trace(), trace()),
    ]
    report = score_cases(cases, spec)
    assert report['denominator']['actualGroups'] == spec.groups
    assert report['denominator']['messageEvidenceCases'] == 2
    assert report['denominator']['nonMessageEvidenceCases'] == 2
    assert report['denominator']['unresolvedCases'] == 1
    assert report['evidence']['scorable'] == {'strict': 2, 'protect': 2}


def test_first_loss_is_mutually_exclusive_and_covers_every_official_evidence() -> None:
    official = [f'e{i}' for i in range(10)] + ['hit']
    corpus = set(official) - {'e0'}
    candidates = corpus - {'e1'}
    window = candidates - {'e2'}
    gated = window - {'e3'}
    depth = gated - {'e4'}
    fused = depth - {'e5'}
    sent = fused - {'e6'}
    scored = sent - {'e7'}
    judged = scored - {'e8'}
    installed = judged - {'e9'}
    strict = {'candidates': sorted(candidates), 'windowScored': sorted(window),
              'afterGate': sorted(gated), 'depth': sorted(depth), 'fused': sorted(fused),
              'sent': sorted(sent), 'scored': sorted(scored), 'judged': sorted(judged),
              'installed': sorted(installed), 'depthOrdered': sorted(depth)}
    sample = case('losses', 'gold', official, corpus, strict,
                  json.loads(json.dumps(strict)))
    report = score_cases([sample], DatasetSpec('synthetic', {'gold': 1}, 1))
    losses = report['evidence']['firstLoss']['strict']
    assert losses == {
        'notInCorpus': 1, 'notInCandidates': 1, 'noWindowOverlap': 1, 'gate': 1,
        'routeCapacity': 1, 'noFusionContribution': 1, 'jevCapacity': 1, 'unscored': 1,
        'postJevOrder': 1, 'assemblyBytes': 1,
    }
    assert report['evidence']['finalHit']['strict'] == 1
    assert report['evidence']['scorable']['strict'] == 11
    assert sum(losses.values()) == 11 - 1
    assert sum(losses.values()) + report['evidence']['finalHit']['strict'] == len(official)


def test_all_same_score_routes_without_contribution_are_flagged_not_missed_recall() -> None:
    strict = trace(candidates=['t'], depth=['t'], fused=[], installed=[],
                   multiRouteTieWithoutScore=True,
                   unannotatedCandidates=['u1', 'u2', 'u3'])
    sample = case('tie', 'gold', ['t'], ['t'], strict, dict(strict))
    report = score_cases([sample], SPEC)
    assert report['evidence']['firstLoss']['strict'] == {
        'notInCorpus': 0, 'notInCandidates': 0, 'noWindowOverlap': 0, 'gate': 0,
        'routeCapacity': 0, 'noFusionContribution': 1, 'jevCapacity': 0, 'unscored': 0,
        'postJevOrder': 0, 'assemblyBytes': 0,
    }
    assert report['flags']['strict']['multiRouteTieWithoutScoreCases'] == ['tie']
    assert report['unannotatedCandidates'] == 3
    assert 'falseRecall' not in report['evidence']


def test_compensation_only_hit_and_runtime_flags_are_reported_separately() -> None:
    strict = trace(candidates=['a', 'c'], windowScored=['a', 'c'], depth=['a', 'c'],
                   fused=['a', 'c'], sent=['a', 'c'], scored=['a', 'c'], judged=['a', 'c'],
                   installed=['a', 'c'],
                   compensationOnly=['c'], unsettled=['r1', 'r2'],
                   failure='provider-timeout', elapsedMs=12.5, costUsd=0.25)
    sample = case('c1', 'gold', ['a', 'c'], ['a', 'c'], strict, dict(strict))
    report = score_cases([sample], SPEC)
    assert report['evidence']['finalHit']['strict'] == 2
    flags = report['flags']['strict']
    assert flags['compensationOnlyHits'] == 1
    assert flags['unsettledRoutes'] == 2
    assert flags['failures'] == 1
    assert flags['elapsedMs'] == pytest.approx(12.5)
    assert flags['costUsd'] == pytest.approx(0.25)


def test_unverifiable_positions_never_become_zero_scored_losses() -> None:
    strict = trace(candidates=['a'], sent=['a'], unverifiable=['scored', 'judged', 'installed', 'costUsd'])
    sample = case('unknown', 'gold', ['a'], ['a'], strict, dict(strict))
    report = score_cases([sample], SPEC)
    assert report['evidence']['scorable'] == {'strict': 0, 'protect': 0}
    assert report['evidence']['finalHit'] == {'strict': 0, 'protect': 0}
    assert sum(report['evidence']['firstLoss']['strict'].values()) == 0
    assert report['unverifiable']['strict']['cases'] == 1
    assert report['unverifiable']['strict']['fields']['costUsd'] == 1
    assert report['flags']['strict']['costUsdObservations'] == 0


def test_fixed_depth_recall_mrr_ndcg_use_independently_hand_computed_values() -> None:
    order = ['x', 'g1', 'y', 'g2']
    strict = trace(candidates=order, depth=order, fused=order, sent=['g1', 'g2'],
                   scored=['g1', 'g2'], judged=['g1', 'g2'], installed=['g1', 'g2'],
                   depthOrdered=order)
    sample = case('rank', 'gold', ['g1', 'g2'], order, strict, dict(strict))
    report = score_cases([sample], SPEC, depth=2)
    ranking = report['ranking']['strict']
    assert ranking['depth'] == 2
    assert ranking['recallMacro'] == pytest.approx(0.5)
    assert ranking['recallMicro'] == pytest.approx(0.5)
    assert ranking['mrrMacro'] == pytest.approx(0.5)
    # DCG = 1/log2(3); IDCG = 1/log2(2) + 1/log2(3).
    assert ranking['ndcgMacro'] == pytest.approx(0.6309297535714574 / 1.6309297535714573, abs=1e-12)


def test_metadata_or_l1_candidate_without_window_overlap_counts_no_window_overlap() -> None:
    # A metadata/L1 candidate reaches the gate without a lexical window hit; the
    # position chain must accept it and charge the evidence at noWindowOverlap.
    chain = ['m']
    strict = {'candidates': chain, 'windowScored': [], 'afterGate': chain, 'depth': chain,
              'fused': chain, 'sent': chain, 'scored': chain, 'judged': chain,
              'installed': chain}
    sample = case('windowless', 'gold', ['m'], ['m'], strict, dict(strict))
    report = score_cases([sample], SPEC)
    assert report['evidence']['firstLoss']['strict'] == {
        'notInCorpus': 0, 'notInCandidates': 0, 'noWindowOverlap': 1, 'gate': 0,
        'routeCapacity': 0, 'noFusionContribution': 0, 'jevCapacity': 0, 'unscored': 0,
        'postJevOrder': 0, 'assemblyBytes': 0,
    }
    assert 'nested' not in json.dumps(report)


def test_duplicate_evidence_and_duplicate_route_rows_are_counted_once() -> None:
    strict = trace(candidates=['a', 'a'], sent=['a', 'a'], l1RecallNew=['a', 'a'])
    sample = case('dup', 'gold', ['a', 'a'], ['a', 'a'], strict, dict(strict))
    report = score_cases([sample], SPEC)
    assert report['evidence']['finalHit']['strict'] == 1
    assert report['evidence']['scorable']['strict'] == 1
    assert report['positions']['strict']['l1RecallNewEvidence'] == 1


def test_fixed_depth_metrics_and_denominator_validation_reject_broken_input() -> None:
    with pytest.raises(ValueError, match='nested'):
        score_cases([one_case(sent=['b'])], SPEC)
    with pytest.raises(ValueError, match='denominator'):
        score_cases([one_case(), one_case('c2')], SPEC)


def _legacy_directory(root: Path) -> Path:
    dataset = root / 'dataset'
    dataset.mkdir()
    case_bytes = json.dumps({'case_id': 'c1', 'current_user_query': 'q', 'messages': [
        {'role': 'user', 'content': 'zero'},
        {'role': 'user', 'content': 'one'},
        {'role': 'user', 'content': 'two'},
    ]}).encode()
    (dataset / 'c1.json').write_bytes(case_bytes)
    index = {'case_id': 'c1', 'path': 'c1.json', 'evidence_status': 'gold',
             'evidence_message_indices': [0, 1]}
    index_bytes = (json.dumps(index) + '\n').encode()
    (dataset / 'index.jsonl').write_bytes(index_bytes)
    manifest = {'dataset': str(dataset), 'indexSha256': sha256(index_bytes).hexdigest(),
                'cases': [{'id': 'c1', 'sha256': sha256(case_bytes).hexdigest()}]}
    manifest_bytes = json.dumps(manifest).encode()
    (root / 'manifest.json').write_bytes(manifest_bytes)
    shared = {'case': 'c1', 'sourceCount': 3, 'querySettled': True, 'classified': 3,
              'taxonomy': ['t'], 'queryTags': ['t'], 'baseline': ['0'],
              'l1Ranked': ['1', '2'], 'sentForJudgement': ['0'], 'final': ['0']}
    rows = [dict(shared, arm=arm) for arm in ('strict', 'protect')]
    with sqlite3.connect(root / 'mock.sqlite') as connection:
        connection.execute('CREATE TABLE run (id INTEGER PRIMARY KEY, identity TEXT)')
        connection.execute('CREATE TABLE replies (id TEXT)')
        connection.execute('CREATE TABLE completed (id TEXT PRIMARY KEY, result TEXT)')
        connection.execute('INSERT INTO run VALUES (1, ?)',
                           (json.dumps({'manifestSha256': sha256(manifest_bytes).hexdigest(),
                                        'protocol': 'mock'}),))
        connection.execute('INSERT INTO completed VALUES (?, ?)', ('c1', json.dumps(rows)))
        connection.commit()
    return root


def test_legacy_four_stage_scorer_keeps_its_original_output() -> None:
    import tempfile
    with tempfile.TemporaryDirectory() as name:
        report = score_longmemeval_legacy(_legacy_directory(Path(name)), diagnostic_mock=True,
                                           expected_cases=1)
    assert report['providerMode'] == 'diagnostic-mock'
    assert report['completedCases'] == 1
    assert report['denominators']['gold'] == 1
    assert report['denominators']['officialMessageEvidence'] == 2
    assert report['denominators']['eligibleMessageEvidence'] == 2
    assert report['messageEvidenceFirstLoss']['strict'] == {
        'outsideUserScope': 0, 'candidateGeneration': 0, 'categoryGate': 0,
        'judgingBudget': 1, 'afterRelevanceJudgment': 0, 'finalHit': 1,
    }


def test_legacy_cli_module_forwards_to_the_shared_implementation(monkeypatch) -> None:
    import score_recall

    path = TOOLS / 'score_longmemeval_jev.py'
    spec = importlib.util.spec_from_file_location('score_longmemeval_jev', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    assert module.score is score_longmemeval_legacy
    forwarded = []
    monkeypatch.setattr(score_recall, 'main', lambda: forwarded.append(True))
    import tempfile
    with tempfile.TemporaryDirectory() as directory:
        monkeypatch.setattr(sys, 'argv', ['score_longmemeval_jev.py', directory, '--allow-partial',
                                          '--diagnostic-mock'])
        module.main()
    assert forwarded == [True]
