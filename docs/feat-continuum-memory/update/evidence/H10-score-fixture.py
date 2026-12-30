"""Project one real local SDK/outbox replay and exercise the synthetic score callback."""

from __future__ import annotations

import json
from pathlib import Path
import resource
import sys
from tempfile import TemporaryDirectory

from autoeval.benchmarks.evaluation_results import EvaluationResults, ResultsEnvelope
from autoeval.benchmarks.event_sink import EventEnvelope, EventSink
from TerminalBench.pipeline_service import PipelineService
from test_response_integration import _MemoryLangfuse


report_file = Path(sys.argv[1])
fixture = json.loads(report_file.read_text(encoding="utf-8"))
reports = fixture["reports"]
start = reports[0]
evaluation_id, case_id, run_id = start["evaluation_id"], start["case_id"], start["run_id"]
langfuse = _MemoryLangfuse()
with TemporaryDirectory(prefix="h10-three-repo-") as temp:
    root = Path(temp)
    sink = EventSink(langfuse, benchmark="terminalbench", harness="APUS", model="fixture", state_dir=root / "inbox")
    results = EvaluationResults(events=sink, state_dir=root / "results")
    try:
        results.start(
            evaluation_id, benchmark="terminalbench", target="APUS", expected_case_ids=(case_id,),
            dataset_version="fixture", dataset_sha256="d" * 64,
        )
        sample = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        for first in range(0, len(reports), 32):
            with sink.batch():
                for packet in reports[first:first + 32]:
                    sink.accept(EventEnvelope.from_json(packet))
        assert sink.is_closed(evaluation_id, case_id), sink.pending_count()
        trace_id = sink.trace_id_for(evaluation_id, case_id)
        assert sink.run_id_for(evaluation_id, case_id) == run_id
        assert not langfuse.submitted
        synthetic_verifier = {"verifier_result": {"rewards": {"reward": 0}}}
        scored = PipelineService.build_result_case(None, synthetic_verifier)
        results.accept(ResultsEnvelope.from_json({
            "evaluation_id": evaluation_id, "benchmark": "terminalbench", "target": "APUS",
            "dataset_version": "fixture", "dataset_sha256": "d" * 64,
            "cases": [{**scored, "case_id": case_id, "run_id": run_id,
                       "scorer": PipelineService.scorer_identity(None)}],
        }))
        results.retry_pending(evaluation_id)
        saved = results.get(evaluation_id)
        assert saved.complete, saved.score_receipts
        assert len(langfuse.submitted) == 1
        score = langfuse.submitted[0]
        assert score["value"] == 0 and score["trace_id"] == trace_id
        assert score["data_type"] == "BOOLEAN" and score["config_id"] == "config-1"
        results.retry_pending(evaluation_id)
        assert len(langfuse.submitted) == 1
        assert sum(path.stat().st_size for path in (root / "inbox").glob("*/inbox.jsonl")) > 0
        print(json.dumps({
            "sourceMetric": "synthetic-verifier-result", "score": score["value"], "scoreConfirmed": saved.complete,
            "reports": len(reports), "pythonPeakRssDeltaKiB": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss - sample,
            "inboxBytes": sum(path.stat().st_size for path in (root / "inbox").glob("*/inbox.jsonl")),
            "nativeMetrics": fixture["metrics"],
        }, ensure_ascii=False))
    finally:
        results.close()
        sink.close()
