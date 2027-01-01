"""Report paired LongMemEval results stored by the resumable Jev runner."""

import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
from pathlib import Path
import sqlite3


STAGES = ('beforeGate', 'afterGate', 'sent', 'top8')
ARMS = {'strict', 'protect'}


def groups(row: dict) -> tuple[set[str], ...]:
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


def evidence_first_loss(official: set[str], eligible: set[str], sections: tuple[set[str], ...]) -> dict[str, int]:
    """Count each official message once, at the first completed stage that loses it."""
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


def score(directory: Path, *, allow_partial: bool = False, diagnostic_mock: bool = False) -> dict:
    """Keep unexecuted and unscorable cases out of the measured denominator."""
    manifest_raw = (directory / 'manifest.json').read_bytes()
    manifest = json.loads(manifest_raw)
    frozen_cases = {row['id']: row for row in manifest['cases']}
    expected = set(frozen_cases)
    index_raw = (Path(manifest['dataset']) / 'index.jsonl').read_bytes()
    if sha256(index_raw).hexdigest() != manifest['indexSha256'] or len(expected) != 500:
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
        raise ValueError('Not all 500 case pairs have settled')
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
        if pair.keys() != ARMS or any(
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
            sections = groups(row)
            if not sections[0] <= eligible:
                raise ValueError(f'Candidate belongs to a different case: {case_id}')
            if status == 'gold':
                by_first_loss[arm].update(evidence_first_loss(official, eligible, sections))
            for stage, stage_ids in zip(STAGES, sections, strict=True):
                by_arm[arm][stage + 'Candidates'] += len(stage_ids)
                if status == 'gold':
                    by_arm[arm][stage + 'Evidence'] += len(stage_ids & gold)
                if status == 'gold_session_fallback':
                    by_arm[arm][stage + 'SessionCasesWithHit'] += bool(stage_ids & gold)
    return {'providerMode': 'diagnostic-mock' if diagnostic_mock else 'real-Jev', 'completedCases': len(stored),
            'expectedCases': 500, 'cachedReplies': cache_size, 'denominators': dict(counts),
            'arms': {arm: dict(counts) for arm, counts in by_arm.items()},
            'messageEvidenceFirstLoss': {arm: dict(counts) for arm, counts in by_first_loss.items()}}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    parser.add_argument('--allow-partial', action='store_true')
    parser.add_argument('--diagnostic-mock', action='store_true')
    args = parser.parse_args()
    report = score(args.directory, allow_partial=args.allow_partial, diagnostic_mock=args.diagnostic_mock)
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
