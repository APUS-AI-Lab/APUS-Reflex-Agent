"""Inventory a message-based benchmark without submitting model requests."""

import argparse
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path


EXPECTED_QUESTIONS = {'longmemeval': 500, 'membench': 26_637}


def inventory(root: Path, expected_questions: int) -> dict:
    """Check complete histories and count exact repeats of write-side inputs."""
    index = (root / 'index.jsonl').read_bytes()
    case_ids: set[str] = set()
    paths: set[Path] = set()
    user_contents: set[bytes] = set()
    corpus_digest = sha256()
    case_counts: Counter = Counter()
    evidence_counts: dict[str, Counter] = {}
    record_counts: Counter = Counter()
    for line in index.splitlines():
        row = json.loads(line)
        case_id, status = row['case_id'], row['evidence_status']
        path = (root / row['path']).resolve(strict=True)
        if not path.is_relative_to(root) or case_id in case_ids or path in paths:
            raise ValueError(f'Invalid or duplicate case identity: {case_id}')
        case_ids.add(case_id)
        paths.add(path)
        contents = path.read_bytes()
        corpus_digest.update(sha256(contents).digest())
        case = json.loads(contents)
        messages = case.get('messages')
        query = case.get('current_user_query')
        if (case.get('case_id') != case_id or not isinstance(messages, list)
                or len(messages) != row['history_messages'] or not isinstance(query, str) or not query.strip()):
            raise ValueError(f'History or query does not match the index: {case_id}')
        positions = row['evidence_message_indices']
        if any(type(i) is not int or not 0 <= i < len(messages) for i in positions):
            raise ValueError(f'Evidence is outside the case history: {case_id}')
        original_user_positions = set()
        for position, message in enumerate(messages):
            text = message.get('content')
            if message.get('role') == 'user' and isinstance(text, str) and text.strip():
                original_user_positions.add(position)
                user_contents.add(sha256(text.encode('utf-8')).digest())
        known_positions = set(positions)
        eligible = known_positions & original_user_positions
        case_counts[status] += 1
        record_counts['historyMessages'] += len(messages)
        record_counts['eligibleUserMessages'] += len(original_user_positions)
        count = evidence_counts.setdefault(status, Counter())
        count['evidenceMessages'] += len(known_positions)
        count['eligibleEvidenceMessages'] += len(eligible)
        count['casesWithEligibleEvidence'] += bool(eligible)
    if len(case_ids) != expected_questions:
        raise ValueError(f'Expected {expected_questions} cases, got {len(case_ids)}')
    # The two gate-policy arms share write classification and query routing.
    # The current 25-label taxonomy uses at most two transports for each of those stages.
    request_count = 2 * len(user_contents) + 4 * len(case_ids)
    return {
        'questions': len(case_ids),
        'indexSha256': sha256(index).hexdigest(),
        'caseDigestSequenceSha256': corpus_digest.hexdigest(),
        'casesByEvidenceStatus': dict(case_counts),
        'evidenceByStatus': {status: dict(counts) for status, counts in evidence_counts.items()},
        **record_counts,
        'uniqueExactUserContents': len(user_contents),
        'requestUpperBound25LabelsSharedClassification': request_count,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('root', type=Path, help='Directory containing the benchmark subdirectories')
    parser.add_argument('datasets', choices=EXPECTED_QUESTIONS, nargs='+')
    args = parser.parse_args()
    print(json.dumps({name: inventory((args.root / name).resolve(strict=True), EXPECTED_QUESTIONS[name])
                      for name in args.datasets}, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
