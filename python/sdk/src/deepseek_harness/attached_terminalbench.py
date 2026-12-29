"""Check task identity before an attached Web runtime can use Harbor tools."""

from __future__ import annotations

import hashlib
import json
import os
import re
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from types import MappingProxyType
from typing import Any


def _unique_cases(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    cases: dict[str, Any] = {}
    for case, digest in pairs:
        if case in cases:
            raise ValueError("Harbor manifest contains a duplicate case")
        cases[case] = digest
    return cases


@dataclass(frozen=True)
class AttachedHarborEvaluation:
    """The deployed task identity and approved instruction digests for one Harbor dataset."""

    version: str
    origin: str
    instructions: Mapping[str, str]
    benchmark: str
    cwd: str

    @classmethod
    def from_environment(cls) -> AttachedHarborEvaluation | None:
        """Load an optional policy once; partial configuration prevents startup."""
        prefix = "DSH_ATTACHED_HARBOR"
        benchmark, version, cwd, origin, manifest = (
            os.environ.get(f"{prefix}_{field}", "").strip()
            for field in ("BENCHMARK", "VERSION", "CWD", "EXEC_ORIGIN", "CASE_MANIFEST")
        )
        if not any((benchmark, version, cwd, origin, manifest)):
            return None
        if not re.fullmatch(r"[a-z][a-z0-9_-]*", benchmark):
            raise ValueError(f"{prefix}_BENCHMARK must be a benchmark identifier")
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", version):
            raise ValueError(f"{prefix}_VERSION must be a dataset version")
        path = PurePosixPath(cwd)
        if path.anchor != "/" or str(path) != cwd or cwd == "/" or ".." in path.parts:
            raise ValueError(f"{prefix}_CWD must be an absolute task directory other than root")
        return cls(version, origin, cls._load_instructions(prefix, origin, manifest), benchmark, cwd)

    @staticmethod
    def _load_instructions(prefix: str, origin: str, manifest: str) -> Mapping[str, str]:
        match = re.fullmatch(r"http://127\.0\.0\.1:([1-9][0-9]{0,4})", origin)
        if match is None or int(match[1]) > 65535:
            raise ValueError(f"{prefix}_EXEC_ORIGIN must name an explicit loopback port")
        path = Path(manifest)
        if not path.is_absolute():
            raise ValueError(f"{prefix}_CASE_MANIFEST must be an absolute path")
        cases = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=_unique_cases)
        if not isinstance(cases, dict) or not cases or not all(
            re.fullmatch(r"[a-z0-9][a-z0-9_-]*", case)
            and isinstance(digest, str)
            and re.fullmatch(r"[0-9a-f]{64}", digest)
            for case, digest in cases.items()
        ):
            raise ValueError(f"{prefix}_CASE_MANIFEST must map approved case IDs to instruction SHA-256 digests")
        return MappingProxyType(cases)

    def allows(
        self, *, task: dict[str, Any], exec_endpoint: str, callback_url: str,
        instruction: str, history: object, request_id: str, evaluation_id: str,
        requested_session: str | None,
    ) -> bool:
        """Allow only the deployed task, exact instruction and matching result recipient."""
        if not (
            task.get("benchmark") == self.benchmark
            and task.get("dataset_version") == self.version
            and task.get("cwd") == self.cwd
            and task.get("agent_preset") == "benchmark-task"
            and exec_endpoint == self.origin
            and task.get("llm") is None
            and history is None
            and request_id and evaluation_id
            and requested_session
        ):
            return False
        match = re.fullmatch(r"session-([0-9a-f]{32})", requested_session)
        if match is None or callback_url != f"{self.origin}/jobs/{match[1]}/backend-result":
            return False
        case = task.get("case_id")
        if not isinstance(case, str) or task.get("task_id") != case:
            return False
        expected = self.instructions.get(case)
        return expected is not None and hashlib.sha256(instruction.strip().encode()).hexdigest() == expected


@dataclass(frozen=True)
class AttachedTerminalBench(AttachedHarborEvaluation):
    """Retain the existing TerminalBench deployment settings and task workspace."""

    benchmark: str = "terminalbench"
    cwd: str = "/app"

    @classmethod
    def from_environment(cls) -> AttachedTerminalBench | None:
        """Load the existing TerminalBench settings without changing their contract."""
        version = os.environ.get("DSH_ATTACHED_TB_VERSION", "").strip()
        origin = os.environ.get("DSH_ATTACHED_TB_EXEC_ORIGIN", "").strip()
        manifest = os.environ.get("DSH_ATTACHED_TB_CASE_MANIFEST", "").strip()
        if not (version or origin or manifest):
            return None
        if not re.fullmatch(r"TB[1-9][0-9]*", version):
            raise ValueError("DSH_ATTACHED_TB_VERSION must be a TerminalBench version such as TB40")
        instructions = cls._load_instructions("DSH_ATTACHED_TB", origin, manifest)
        return cls(version, origin, instructions)
