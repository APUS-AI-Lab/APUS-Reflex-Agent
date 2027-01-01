"""Run the local seven-window ranking baseline on all LongMemEval cases."""

import argparse
from collections import Counter, defaultdict
import json
from math import log2
from pathlib import Path
import runpy
import subprocess
from time import perf_counter


DEPTHS = (8, 16)
EXPECTED_CASES = 500


def match_metrics(ordered: list[str], gold: set[str], depth: int) -> dict:
    """Score one case, preserving its eligible evidence denominator."""
    hits = [index for index, key in enumerate(ordered[:depth], start=1) if key in gold]
    dcg = sum(1 / log2(index + 1) for index in hits)
    ideal = sum(1 / log2(index + 1) for index in range(1, min(len(gold), depth) + 1))
    return {'hits': len(hits), 'recall': len(hits) / len(gold),
            'mrr': 1 / hits[0] if hits else 0.0, 'ndcg': dcg / ideal}


def aggregate(rows: list[dict]) -> dict:
    """Keep message-level, session-level and unavailable evidence separate."""
    status_counts = Counter(row['status'] for row in rows)
    gold_rows = [row for row in rows if row['status'] == 'gold']
    scorable = [row for row in gold_rows if row['eligibleEvidence']]
    session_rows = [row for row in rows if row['status'] == 'gold_session_fallback']
    evidence = {
        'fullOfficialMessages': sum(row['officialEvidence'] for row in gold_rows),
        'eligibleUserMessages': sum(row['eligibleEvidence'] for row in gold_rows),
        'scorableCases': len(scorable),
        'casesWithoutEligibleEvidence': len(gold_rows) - len(scorable),
    }
    families = defaultdict(list)
    for row in scorable:
        families[row['questionType']].append(row)

    def summarize(group: list[dict]) -> dict:
        return {str(k): {
            'hits': sum(r['messageMetrics'][str(k)]['hits'] for r in group),
            'eligibleEvidence': sum(r['eligibleEvidence'] for r in group),
            'cases': len(group),
            **{f'mean_{m}': sum(r['messageMetrics'][str(k)][m] for r in group) / len(group)
               for m in ('recall', 'mrr', 'ndcg')},
        } for k in DEPTHS} if group else {}

    return {
        'casesByStatus': dict(status_counts),
        'historyMessages': sum(row['historyMessages'] for row in rows),
        'eligibleUserMessages': sum(row['userMessages'] for row in rows),
        'casesWithNonemptyRanking': sum(row['ranked'] > 0 for row in rows),
        'messageEvidence': evidence,
        'messageRanking': summarize(scorable),
        'messageRankingByQuestionType': {k: summarize(v) for k, v in sorted(families.items())},
        'sessionEvidence': {str(k): {'cases': len(session_rows),
                                    'casesWithEvidenceHit': sum(row['sessionHit'][str(k)] for row in session_rows)}
                            for k in DEPTHS},
    }


def run(root: Path, interpreter: Path, output: Path) -> dict:
    """Rank every full history and write the original candidate positions for audit."""
    smoke = runpy.run_path(str(Path(__file__).with_name('smoke_datasets.py')))
    index_path = root / 'index.jsonl'
    index = [json.loads(line) for line in index_path.read_bytes().splitlines()]
    if len(index) != EXPECTED_CASES or len({row['case_id'] for row in index}) != EXPECTED_CASES:
        raise ValueError('The index does not contain 500 unique LongMemEval cases')
    frame_limit = smoke['FRAME_BYTES']
    command = [str(interpreter), '-I', '-B', '-m', 'dsh_continuum_normalization.worker', '--max-frame-bytes', str(frame_limit),
               '--max-grams', str(smoke['WINDOW_LIMIT'])]
    rows = []
    started = perf_counter()
    with output.open('x', encoding='utf-8') as records, subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                                                          text=True, encoding='utf-8') as worker:
        assert worker.stdin is not None and worker.stdout is not None
        try:
            for entry in index:
                case_id = entry['case_id']
                case = smoke['read_json'](root, entry['path'])
                if case['case_id'] != case_id or len(case['messages']) != entry['history_messages']:
                    raise ValueError(f'History mismatches index: {case_id}')
                corpus, complete, _ = smoke['corpus'](root, case)
                if not complete or not corpus or not case['current_user_query'].strip():
                    raise ValueError(f'Incomplete input: {case_id}')
                eligible = {item['recordId'] for item in corpus}
                candidates = [{key: doc[key] for key in ('recordId', 'revision')} for doc in corpus]
                payload = {'jsonrpc': '2.0', 'id': case_id, 'method': 'continuum.rank', 'params': {
                    'version': 1, 'query': case['current_user_query'], 'topK': max(DEPTHS),
                    'corpus': corpus, 'candidates': candidates,
                }}
                line = json.dumps(payload, ensure_ascii=False) + '\n'
                if len(line.encode()) > frame_limit:
                    raise ValueError(f'Input exceeds worker envelope budget: {case_id}')
                worker.stdin.write(line)
                worker.stdin.flush()
                answer = json.loads(worker.stdout.readline())
                result = answer.get('result', {})
                if answer['id'] != case_id or set(result.get('rankedRoutes', {})) != set('2345678'):
                    raise ValueError(f'No complete ranking response: {case_id}')
                fused = result['fusedCases']
                ordered = [record['recordId'] for record in fused]
                if len(ordered) != len(set(ordered)) or not set(ordered) <= eligible:
                    raise ValueError(f'Ranking returned an invalid candidate set: {case_id}')
                # The model worker has already settled; only the scorer reads evidence positions.
                official = {str(position) for position in entry['evidence_message_indices']}
                truth = official & eligible
                status = entry['evidence_status']
                row = {'caseId': case_id, 'status': status, 'questionType': entry['question_type'],
                       'historyMessages': len(case['messages']), 'userMessages': len(corpus),
                       'officialEvidence': len(official), 'eligibleEvidence': len(truth),
                       'ranked': len(ordered), 'top16MessageIndices': ordered[:16]}
                if truth and status == 'gold':
                    row['messageMetrics'] = {str(k): match_metrics(ordered, truth, k) for k in DEPTHS}
                if status == 'gold_session_fallback':
                    row['sessionHit'] = {str(k): bool(set(ordered[:k]) & truth) for k in DEPTHS}
                records.write(json.dumps(row, ensure_ascii=False) + '\n')
                rows.append(row)
        finally:
            worker.stdin.close()
            if worker.wait(timeout=10) != 0:
                raise RuntimeError('Ranking worker did not exit successfully')
    return {'method': 'local-seven-window-ranking-no-tags-or-jev', 'cases': len(rows),
            'indexSha256': smoke['digest'](index_path), 'elapsedSeconds': round(perf_counter() - started, 3), **aggregate(rows)}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('dataset', type=Path)
    parser.add_argument('--python', type=Path, required=True)
    parser.add_argument('--rows', type=Path, required=True)
    args = parser.parse_args()
    report = run(args.dataset.resolve(strict=True), args.python.resolve(strict=True), args.rows)
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
