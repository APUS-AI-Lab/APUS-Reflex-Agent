"""Project APUS fixture reports incrementally, then replay the exact durable inbox."""

from __future__ import annotations

import json
import sys
import threading
from pathlib import Path
from tempfile import TemporaryDirectory

from autoeval.benchmarks.event_sink import EventEnvelope, EventSink
from test_event_sink import _Client


def observations(client):
    """Read the panels produced by the real writer through the export test double."""
    remaining = list(client.roots)
    while remaining:
        node = remaining.pop()
        yield node
        remaining.extend(node.children)


def check_views(client, reports):
    """Check every request against the producer's exact settlement, not its order."""
    expected = {
        (packet['source_session_id'], packet['seq']): packet.get('summary_request_view')
        for packet in reports if packet['event']['type'] == 'compaction/summary'
    }
    root_session, = {session for session, _seq in expected}
    found = {}
    ordinary = []
    for node in observations(client):
        metadata = node.values.get('metadata', {})
        view = (node.values.get('input') or {}).get('request_view')
        if node.name.startswith('compaction_summary'):
            key = (metadata.get('source_session_id', root_session), metadata['source_session_seq'])
            assert key not in found, key
            assert metadata['request_view_status'] == ('native' if expected[key] else 'unverified')
            found[key] = view
        elif view is not None:
            ordinary.append(view)
    assert found == expected
    assert len(ordinary) == 1 and 'dispatchSeq' in ordinary[0] and 'compactionId' not in ordinary[0]
    return sum(view is not None for view in found.values())


def consume(reports, directory, client, *, stable=False):
    client._autoeval_stable_observation_ids = stable
    sink = EventSink(client, benchmark='terminalbench', harness='APUS', model='fixture', state_dir=directory)
    try:
        for start in range(0, len(reports), 32):
            with sink.batch():
                for packet in reports[start:start + 32]:
                    sink.accept(EventEnvelope.from_json(packet))
    finally:
        sink.close()


class ExportUnavailable(_Client):
    def flush(self):
        raise RuntimeError('fixture export is unavailable')


class ExportAvailable(_Client):
    def __init__(self):
        super().__init__()
        self.flushed = threading.Event()

    def flush(self):
        super().flush()
        self.flushed.set()


reports = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8'))['reports']
with TemporaryDirectory(prefix='summary-request-roundtrip-') as temp:
    root = Path(temp)
    first = _Client()
    consume(reports, root / 'live', first)
    assert check_views(first, reports) == 36

    legacy = [{key: value for key, value in packet.items() if key != 'summary_request_view'} for packet in reports]
    without_view = _Client()
    consume(legacy, root / 'legacy', without_view)
    assert check_views(without_view, legacy) == 0

    resume = root / 'resume'
    consume(reports, resume, ExportUnavailable(), stable=True)
    inbox = next(resume.glob('*/inbox.jsonl'))
    original = inbox.read_bytes()
    restarted = ExportAvailable()
    restarted._autoeval_stable_observation_ids = True
    reader = EventSink(restarted, benchmark='terminalbench', harness='APUS', model='fixture', state_dir=resume)
    try:
        assert restarted.flushed.wait(5), 'receiver did not replay its saved inbox'
    finally:
        reader.close()
    assert check_views(restarted, reports) == 36
    assert original == inbox.read_bytes()
print(f'{len(reports)} reports; live: 36 native, legacy: 36 unverified, after restart: 36 native; 1 ordinary view in each trace')
