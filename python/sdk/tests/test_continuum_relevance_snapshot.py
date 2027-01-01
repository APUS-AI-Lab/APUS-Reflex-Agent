"""Check that the Python SDK preserves the strict recall decision and selected text."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from deepseek_harness import DeepSeekHarness

ROOT = Path(__file__).resolve().parents[3]
CLI = ROOT / "apps/cli/lib/bin.js"
REPLAY = ROOT / "packages/test-support/llm-replay/lib/index.js"
SCENARIO = ROOT / "snapshots/sdk/continuum-relevance"


def _events(path: Path) -> list[dict[str, Any]]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]


def _decision(event: dict[str, Any]) -> dict[str, Any]:
    data = event["data"]
    evaluation = data["evaluation"]
    return {
        "mode": data["mode"],
        "outcome": data["outcome"],
        "baselineIds": data["baselineIds"],
        "selectedIds": data["selectedIds"],
        "phase": evaluation["phase"],
        "policy": evaluation["policy"],
        "unscoredIds": evaluation["unscoredIds"],
    }


@pytest.mark.skipif(not CLI.exists() or not REPLAY.exists(), reason="requires built SDK replay runtime")
def test_continuum_relevance_snapshot(tmp_path: Path) -> None:
    fixture = SCENARIO / "session.v4.jsonl"
    turns = [
        event["data"]["content"] for event in _events(fixture)
        if event["type"] == "user/message" and event["data"]["source"]["kind"] == "user"
    ]
    assert len(turns) == 2
    replay_patch = tmp_path / "replay.patch.yml"
    replay_config = (SCENARIO / "cordis.snapshot.yml").read_text(encoding="utf-8")
    package_entry = "name: '@deepseek-ai/dsh-llm-replay'"
    assert replay_config.count(package_entry) == 1
    replay_patch.write_text(
        replay_config.replace(package_entry, f"name: {json.dumps(REPLAY.as_uri())}"),
        encoding="utf-8",
    )
    with DeepSeekHarness(
        dsh_bin=str(CLI),
        dsh_home=str(tmp_path / "home"),
        cwd=str(tmp_path),
        profile="sdk",
        patches=(str(SCENARIO / "cordis.yml"), str(replay_patch)),
        env={
            "DSH_SNAPSHOT": "replay",
            "DSH_SNAPSHOT_FILE": str(fixture),
            "DSH_TELEMETRY_DISABLED": "1",
            "DSH_AGENTS_HOME": str(tmp_path / ".agents"),
            "DEEPSEEK_API_KEY": "",
        },
    ) as harness:
        session = harness.start_session("fixture-root-session")
        first, second = [session.run(turn) for turn in turns]

    assert first.finish_reason == second.finish_reason == "completed"
    assert second.final_response == "PIN 7319; Friday."
    decisions = [
        _decision(event) for event in second.events
        if event["type"] == "continuum/memory-decision"
    ]
    expected = [
        _decision(event) for event in _events(SCENARIO / "writer.expected.jsonl")
        if event["type"] == "continuum/memory-decision"
    ]
    assert decisions == expected
    assert [(decision["phase"], decision["selectedIds"]) for decision in decisions] == [
        ("prepared", []), ("settled", ["b"]),
    ]
    recall, = [
        event["data"] for event in second.events
        if event["type"] == "user/message"
        and event["data"]["source"]["kind"] == "continuum-memory"
    ]
    assert recall["source"]["recordIds"] == ["b"]
    text = "\n".join(block["text"] for block in recall["content"] if block["type"] == "text")
    assert "Release date is Friday." in text
    assert "Release PIN is 7319." not in text
