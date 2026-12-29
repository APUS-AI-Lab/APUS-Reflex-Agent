"""Exercise the local Continuum worker on a fixed sample of three dataset layouts."""

import argparse
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys
from time import perf_counter

SAMPLE_SEED = 'continuum-l1-layout-smoke-1'
FRAME_BYTES = 4 * 1024 * 1024
WINDOW_LIMIT = 1_000_000
MAX_SOURCE_BYTES = 1_000_000


def digest(path: Path) -> str:
    with path.open('rb') as stream:
        checksum = sha256()
        for block in iter(lambda: stream.read(65536), b''):
            checksum.update(block)
    return checksum.hexdigest()


def read_json(root: Path, name: str, limit: int = MAX_SOURCE_BYTES) -> object:
    path = (root / name).resolve(strict=True)
    if not path.is_relative_to(root) or path.stat().st_size > limit:
        raise ValueError('Dataset file exceeds the sample bounds or is outside its dataset')
    with path.open(encoding='utf-8') as stream:
        return json.load(stream)


def choose(root: Path, name: str) -> list[dict]:
    with (root / 'index.jsonl').open(encoding='utf-8') as stream:
        rows = [json.loads(line) for line in stream]
    rows.sort(key=lambda row: sha256(f"{SAMPLE_SEED}:{row['case_id']}".encode()).digest())
    if name == 'longmemeval-v2':
        return [row for group in ('small', 'medium') for row in
                [r for r in rows if r['case_id'].startswith(f'{group}:')][:5]]
    standard = [row for row in rows if row['evidence_status'] == 'gold' and row['history_bytes'] <= MAX_SOURCE_BYTES]
    other = [row for row in rows if row['evidence_status'] != 'gold' and row['history_bytes'] <= MAX_SOURCE_BYTES]
    chosen = standard[:8] + other[:2]
    if len(chosen) != 10:
        raise ValueError(f'{name} has too few samples within the fixed source budget')
    return chosen


def corpus(root: Path, item: dict) -> tuple[list[dict], bool, int]:
    messages = item.get('messages')
    complete = True
    opened = 0
    if messages is None:
        indexed = []
        offset = 0
        remaining = MAX_SOURCE_BYTES // 2
        for segment in item['history_segments']:
            name = f"segments/{segment['segment_id']}.json"
            file = (root / name).resolve(strict=True)
            if not file.is_relative_to(root):
                raise ValueError('Segment path is outside its dataset')
            if file.stat().st_size > remaining:
                complete = False
            else:
                block = read_json(root, name, remaining)
                if len(block) != segment['messages'] or digest(file) != segment['sha256']:
                    raise ValueError('V2 segment does not match its declared identity')
                indexed.extend(enumerate(block, offset))
                opened += 1
                remaining -= file.stat().st_size
            offset += segment['messages']
    else:
        indexed = enumerate(messages)
    return ([{'recordId': str(i), 'revision': 1, 'content': row['content']}
             for i, row in indexed if row['role'] == 'user' and isinstance(row['content'], str) and row['content'].strip()],
            complete, opened)


def run(root: Path, python: str) -> dict:
    report: dict = {'sampleSeed': SAMPLE_SEED, 'maxSourceBytes': MAX_SOURCE_BYTES,
                    'protocolFrameBytes': FRAME_BYTES, 'windowLimit': WINDOW_LIMIT, 'datasets': {}}
    command = [python, '-I', '-B', '-m', 'dsh_continuum_normalization.worker', '--max-frame-bytes', str(FRAME_BYTES),
               '--max-grams', str(WINDOW_LIMIT)]
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding='utf-8') as worker:
        try:
            for name in ('longmemeval', 'longmemeval-v2', 'membench'):
                base = (root / name).resolve(strict=True)
                counts: Counter[str] = Counter()
                cases = []
                start = perf_counter()
                for row in choose(base, name):
                    item = read_json(base, row['path'])
                    assert item['case_id'] == row['case_id']
                    records, complete, segments = corpus(base, item)
                    candidates = [{key: r[key] for key in ('recordId', 'revision')} for r in records]
                    if not records or not item['current_user_query'].strip():
                        raise ValueError('Expected a nonempty query and human corpus')
                    request_id = f'{name}:{len(cases)}'
                    params = {'version': 1, 'query': item['current_user_query'], 'topK': 8,
                              'corpus': records, 'candidates': candidates}
                    send = json.dumps({'jsonrpc': '2.0', 'id': request_id, 'method': 'continuum.rank', 'params': params}, ensure_ascii=False)
                    assert len(send.encode()) + 1 <= FRAME_BYTES
                    worker.stdin.write(send + '\n')
                    worker.stdin.flush()
                    frame = json.loads(worker.stdout.readline())
                    assert frame['id'] == request_id
                    if 'error' in frame:
                        counts['workerErrors'] += 1
                        rows = []
                    else:
                        result = frame['result']
                        rows = result['fusedCases']
                        assert set(result['rankedRoutes']) == set('2345678')
                        allowed = {(r['recordId'], r['revision']) for r in candidates}
                        assert all((r['recordId'], r['revision']) in allowed and r['fusedScore'] > 0 and r['routeContributions']
                                   for r in rows)
                        counts['settled'] += 1
                        counts['withRankedResults'] += bool(rows)
                    counts['completeHistory'] += complete
                    counts['segmentsRead'] += segments
                    counts['humanRecords'] += len(records)
                    counts['rankedRows'] += len(rows)
                    cases.append({'id': row['case_id'], 'evidenceStatus': row['evidence_status'], 'wholeHistory': complete,
                                  'segmentsRead': segments, 'humanRecords': len(records), 'rankedRows': len(rows),
                                  'settled': 'error' not in frame})
                report['datasets'][name] = {'indexSha256': digest(base / 'index.jsonl'), 'cases': cases,
                                            'counts': counts, 'elapsedSeconds': round(perf_counter() - start, 3)}
        finally:
            worker.stdin.close()
            if worker.wait(timeout=5) != 0:
                raise RuntimeError('Ranking worker did not exit successfully')
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('root', type=Path)
    parser.add_argument('--python', default=sys.executable, help='Interpreter with the Continuum worker installed')
    args = parser.parse_args()
    report = run(args.root, args.python)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    raise SystemExit(any(result['counts'].get('workerErrors', 0) for result in report['datasets'].values()))


if __name__ == '__main__':
    main()
