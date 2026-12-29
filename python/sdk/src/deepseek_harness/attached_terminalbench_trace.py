"""Admission rules for non-scored TerminalBench runs attached to a Web runtime."""

from __future__ import annotations

import hashlib
import json
import os
import re
from dataclasses import dataclass
from pathlib import Path
from types import MappingProxyType
from typing import Any, Mapping
from urllib.parse import urlsplit

_CANARY = re.compile(r"^(<!--.*canary.*-->|#.*canary.*)$", re.IGNORECASE)
_VERSION = re.compile(r"TB[1-9][0-9]*")
_CASE = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")


def instruction_digest(instruction: str) -> str:
    """Hash the instruction after the same visible-text normalization as Harbor."""
    lines = instruction.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    first = 0
    while first < len(lines) and _CANARY.fullmatch(lines[first].strip()):
        first += 1
    return hashlib.sha256("\n".join(lines[first:]).strip().encode()).hexdigest()


@dataclass(frozen=True)
class AttachedTerminalBenchTrace:
    """A deployment-owned catalog and executor for free, non-scored runs."""

    origin: str
    cases: Mapping[str, Mapping[str, str]]

    @classmethod
    def from_environment(cls) -> AttachedTerminalBenchTrace | None:
        """Load the optional trace policy; partial configuration fails startup."""
        keys = (
            "DSH_TRACE_CASE_MANIFEST", "DSH_TRACE_EXEC_ORIGIN",
            "DSH_TRACE_SERVICE_TOKEN", "DSH_TRACE_RESULT_CALLBACK_BASES",
        )
        values = {key: os.environ.get(key, "").strip() for key in keys}
        if not any(values.values()):
            return None
        missing = [key for key, value in values.items() if not value]
        if missing:
            raise ValueError(f"incomplete TerminalBench trace configuration: {', '.join(missing)}")
        origin = values["DSH_TRACE_EXEC_ORIGIN"]
        parsed = urlsplit(origin)
        if (
            parsed.scheme not in {"http", "https"} or not parsed.hostname
            or parsed.username or parsed.password or origin != f"{parsed.scheme}://{parsed.netloc}"
        ):
            raise ValueError("DSH_TRACE_EXEC_ORIGIN must be an exact HTTP(S) origin")
        path = Path(values["DSH_TRACE_CASE_MANIFEST"])
        if not path.is_absolute():
            raise ValueError("DSH_TRACE_CASE_MANIFEST must be an absolute path")
        raw = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict) or not raw:
            raise ValueError("trace manifest must map versions to approved cases")
        cases: dict[str, Mapping[str, str]] = {}
        for version, entries in raw.items():
            if not _VERSION.fullmatch(version) or not isinstance(entries, dict) or not entries:
                raise ValueError("trace manifest contains an invalid version or case list")
            for case, digest in entries.items():
                if not _CASE.fullmatch(case) or not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
                    raise ValueError("trace manifest contains an invalid case or instruction digest")
            cases[version] = MappingProxyType(dict(entries))
        return cls(origin, MappingProxyType(cases))

    def allows(self, *, task: dict[str, Any], instruction: str, history: object, requested_session: str | None) -> bool:
        """Return whether a task is exactly one approved, non-scored execution."""
        if any(task.get(key) for key in ("evaluation_id", "case_id", "event_url", "llm")):
            return False
        if task.get("benchmark") != "terminalbench-trace" or task.get("trigger_kind") != "manual":
            return False
        if task.get("agent_preset") != "terminalbench-trace" or task.get("exec_endpoint") != self.origin:
            return False
        version = task.get("dataset_version")
        metadata = task.get("metadata")
        case = metadata.get("case_id") if isinstance(metadata, dict) else None
        if not isinstance(version, str) or not isinstance(case, str) or task.get("task_id") != f"{version}/{case}":
            return False
        expected = self.cases.get(version, {}).get(case)
        if expected is None or instruction_digest(instruction) != expected:
            return False
        request_id = task.get("request_id")
        run_user = task.get("run_user")
        identity = re.fullmatch(r"web-tb-trace-([0-9a-f]{32})", request_id) if isinstance(request_id, str) else None
        if identity is None or run_user != request_id or requested_session != f"trace-{identity[1]}":
            return False
        if history is not None or not re.fullmatch(
            re.escape(self.origin) + r"/jobs/[0-9a-f]{32}/backend-result",
            task.get("callback_url", ""),
        ):
            return False
        return True
