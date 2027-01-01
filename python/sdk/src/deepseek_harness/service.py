"""HTTP surface for driving this harness from another process.

An evaluator runs outside this container and needs to hand work in and read
results back over the network. The harness already speaks JSON-RPC to its own
child process, but that transport is stdio and assumes a local parent; this
module wraps the same SDK in a small HTTP server so the harness can be a
long-lived service that other containers address by URL.

Only the standard library is used: the SDK's dependency list is pydantic and
the runtime binary, and a web framework for four routes would be a new
platform choice this package does not otherwise make.

@module deepseek_harness.service
"""

from __future__ import annotations

import hashlib
import hmac
import inspect
import json
import math
import os
import socket
import socketserver
import stat
import tempfile
import threading
import time
import uuid
from collections import deque
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable
from urllib.parse import SplitResult, urlencode, urlsplit

from .api import DeepSeekHarness, DeepSeekHarnessConfig, SESSION_RELEASE_CAPABILITY
from .attached_terminalbench import AttachedHarborEvaluation, AttachedTerminalBench
from .attached_terminalbench_trace import AttachedTerminalBenchTrace
from .client import (
    _HISTORY_DIAGNOSTIC_PERIOD,
    _HISTORY_REUSE_CAPABILITY,
    _HISTORY_SEED_CAPABILITY,
    _HISTORY_SNAPSHOT_CAPABILITY,
    _history_replay_limit,
    _snapshot_id,
    _JsonObjectResponse,
    _PromptReceiptTimeout,
    _REPLAY_CONCURRENCY_CAPABILITY,
    _SessionMonitorStatusResponse,
    _write_history_diagnostic,
)
from .deployment_artifact import read_artifact_identity
from .errors import HarnessError
from .models import DeploymentFacts, RuntimeConfiguration

# The create-run route accepts complete two-phase history in one JSON body.
_HISTORY_RUN_BODY_BYTES = 4 * 1024 * 1024
_MIB = 1024 * 1024
_PID_UNKNOWN = object()
_NATIVE_MONITOR_CAPABILITY = "session-monitor-v1"


def _deployment_features(runtime: Any = None) -> tuple[bool, bool]:
    """Read feature facts from the live runtime, then an explicit declaration."""
    reported = getattr(runtime, "runtime_features", None)
    if isinstance(reported, dict) and set(reported) == {"memory", "decisions"} \
            and all(type(reported[key]) is bool for key in ("memory", "decisions")):
        return reported["memory"], reported["decisions"]
    declared = os.environ.get("DSH_DEPLOYMENT_FEATURES", "").strip()
    if not declared:
        return False, False
    try:
        features = json.loads(declared)
    except ValueError:
        raise ValueError("DSH_DEPLOYMENT_FEATURES must be a JSON object") from None
    if not isinstance(features, dict) or set(features) != {"memory", "decisions"} \
            or not all(type(features[key]) is bool for key in ("memory", "decisions")):
        raise ValueError("DSH_DEPLOYMENT_FEATURES has invalid fields")
    return features["memory"], features["decisions"]




def _monitor_metadata(config: DeepSeekHarnessConfig, runtime: Any = None) -> dict[str, Any]:
    """Read only deployment facts approved for inclusion in trace records."""
    raw = os.environ.get("DSH_MONITOR_RUN_METADATA", "").strip()
    artifact = read_artifact_identity(
        config.dsh_bin,
        os.environ.get("DSH_RUNTIME_MANIFEST", "").strip(),
        os.environ.get("DSH_ARTIFACT_DIGEST", "").strip(),
    )
    memory, decisions = _deployment_features(runtime)
    derived = {
        "instanceId": os.environ.get("DSH_INSTANCE_ID", "").strip() or config.profile,
        "buildHash": artifact["artifactDigest"],
        **artifact,
        "featureConfig": {
            "unlimitedMemory": memory,
            "instantDecisions": decisions,
            "sha256": "unverified",
        },
        "historyMode": "continuum-active" if memory else "native",
        "outputBudget": config.max_tokens or int(os.environ.get("LLM_MAX_TOKENS", "8192")),
    }
    if not raw:
        return derived

    def digest(value: Any, lengths: tuple[int, ...]) -> bool:
        return (isinstance(value, str) and len(value) in lengths
                and all(char in "0123456789abcdef" for char in value))

    def invalid() -> ValueError:
        return ValueError("DSH_MONITOR_RUN_METADATA has invalid deployment fields")

    try:
        metadata = json.loads(raw)
    except ValueError:
        raise invalid() from None
    if not isinstance(metadata, dict) or set(metadata) != {
        "instanceId", "buildHash", "featureConfig", "historyMode", "outputBudget",
    }:
        raise invalid()
    instance = metadata["instanceId"]
    features = metadata["featureConfig"]
    mode = metadata["historyMode"]
    budget = metadata["outputBudget"]
    if (not isinstance(instance, str) or not 1 <= len(instance) <= 128
            or not all(char.isascii() and (char.isalnum() or char in "-_.") for char in instance)
            or (not digest(metadata["buildHash"], (40, 64)) and metadata["buildHash"] != "unverified")
            or not isinstance(features, dict)
            or set(features) != {"unlimitedMemory", "instantDecisions", "sha256"}
            or type(features["unlimitedMemory"]) is not bool
            or type(features["instantDecisions"]) is not bool
            or not digest(features["sha256"], (64,))
            or mode not in ("native", "continuum-active")
            or (mode == "continuum-active" and not (
                features["unlimitedMemory"] and features["instantDecisions"]
            ))
            or type(budget) is not int or budget < 1):
        raise invalid()
    return {**metadata, **artifact}



def _mounted_deployment_metadata(metadata: dict[str, Any], runtime: Any) -> dict[str, Any]:
    """Keep the launched runtime's identity, without certifying conflicting files."""
    reported = getattr(runtime, "deployment_facts", None)
    if not isinstance(reported, DeploymentFacts):
        return metadata
    digest = reported.artifactDigest
    commit = reported.sourceCommit
    worktree = reported.worktreeState
    startup_digest = metadata.get("artifactDigest")
    if digest == "unverified" or startup_digest not in (None, "unverified", digest):
        digest, commit, worktree = "unverified", "unverified", "unknown"
    else:
        startup_commit = metadata.get("sourceCommit")
        startup_worktree = metadata.get("worktreeState")
        if startup_commit not in (None, "unverified", commit):
            commit, worktree = "unverified", "unknown"
        elif startup_worktree not in (None, "unknown", worktree):
            worktree = "unknown"
    identity = {"sourceCommit": commit, "worktreeState": worktree, "artifactDigest": digest}
    return {
        **metadata, **identity,
        "instanceId": reported.instanceId,
        "buildHash": digest,
        "deploymentFacts": {**reported.model_dump(mode="json", exclude_unset=True), **identity},
    }


def _mounted_features_metadata(metadata: dict[str, Any], runtime: Any) -> dict[str, Any]:
    """Replace feature-derived facts with the live runtime's handshake report.

    A runtime that did not report its composition leaves the admitted facts
    unchanged: the fallback declaration, or `unverified`, still stands.
    """
    reported = getattr(runtime, "runtime_features", None)
    if not isinstance(reported, dict) or set(reported) != {"memory", "decisions"} \
            or not all(type(reported[key]) is bool for key in ("memory", "decisions")):
        return metadata
    memory, decisions = reported["memory"], reported["decisions"]
    features = metadata.get("featureConfig")
    if not isinstance(features, dict):
        return metadata
    configuration = getattr(runtime, "runtime_configuration", None)
    settings = None
    digest = "unverified"
    if isinstance(configuration, RuntimeConfiguration):
        memory_settings, jev_settings = configuration.memory, configuration.jev
        memory_matches = memory_settings is None or (memory_settings.enabled and memory_settings.mode == "active") == memory
        jev_matches = jev_settings is None or jev_settings.enabled == decisions
        if memory_matches and jev_matches:
            settings = configuration.reported_settings()
            if memory_settings is not None and jev_settings is not None:
                digest = hashlib.sha256(json.dumps(settings, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    feature_config = {
        **features,
        "unlimitedMemory": memory,
        "instantDecisions": decisions,
        "sha256": digest,
    }
    return {
        **metadata,
        **({"runtimeConfiguration": settings} if settings is not None else {}),
        "featureConfig": feature_config,
        # The replay receipt defines this fact as whether active Continuum
        # admission applied. A mounted but switched-off decision provider does
        # not change that; `decisions` reports the provider separately.
        "historyMode": "continuum-active" if memory else "native",
    }


class _RequestTooLarge(ValueError):
    def __init__(self, maximum_bytes: int) -> None:
        super().__init__(f"request body exceeds {maximum_bytes} bytes")
        self.maximum_bytes = maximum_bytes


class _InputCapacityUnavailable(RuntimeError):
    """No run was admitted; the caller may retry with the same request ID."""


def _byte_limit(name: str, default: int, ceiling: int) -> int:
    try:
        value = int(os.environ.get(name, str(default)))
    except ValueError as error:
        raise ValueError(f"{name} must be an integer") from error
    if not 1 <= value <= ceiling:
        raise ValueError(f"{name} must be between 1 and {ceiling} bytes")
    return value


@dataclass
class _OutboxDiagnostics:
    enqueued_at: deque[float | None]
    next_sample: float = 0.0
    delivery_failures: int = 0
    save_elapsed_ms: float = 0.0


@dataclass
class _Run:
    """One task the evaluator handed in, and what it has produced so far."""

    run_id: str
    task_id: str
    instruction: str
    session_id: str
    history_import: bool = False
    history_only: bool = False
    history_snapshot: bool = False
    confirmed_snapshot_id: str | None = None
    history_seed_run_id: str | None = None
    # The harness instance this run was bound to. Cancellation must reach the
    # same instance, which is not necessarily the deployment's own route.
    route: tuple[str, ...] = ()
    # Where this run reports its outcome, and the identity the caller knows it
    # by. Empty means the caller did not ask to be told.
    callback_url: str = ""
    request_id: str = ""
    # The evaluation this run's case belongs to. Its events and its verdict are
    # reported under it, which is what lets a verdict find the trace the case
    # wrote; a per-job id would separate the two.
    evaluation_id: str = ""
    event_url: str = ""
    case_id: str = ""
    run_user: str = ""
    trace_user_id: str = ""
    trace_user_id_source: str = ""
    trigger_kind: str = "sdk"
    request_digest: str = ""
    cwd: str = ""
    agent_preset: str = ""
    session_parents: dict[str, str] = field(default_factory=dict)
    model: str = ""
    monitor_metadata: dict[str, Any] = field(default_factory=dict)
    # Which side reports this run's events. Chosen once from the runtime's
    # handshake and persisted, so a retry never makes both sides report.
    monitor_owner: str = "python"
    benchmark: str = ""
    execution_mode: str = "evaluation"
    dataset_version: str = ""
    dataset_sha256: str = ""
    question_type: str = "unknown"
    # Task service that serves this run's file and command requests, when the
    # caller named one. The session records it before the prompt is delivered,
    # so one agent process addresses each run's own task container. Empty means
    # the process default stays in charge.
    exec_endpoint: str = ""
    # Where the run is in its own lifecycle, and when it last moved. A caller
    # that only sees `running` cannot tell a slow model call from a run that
    # stopped progressing, and neither can the service's own health check.
    stage: str = "accepted"
    # Where the run's replay and current query had reached when a record was
    # last written: ``accepted``, ``replay-pending``, ``replay-done``,
    # ``query-pending``, ``query-sent`` or ``finished``. Recovery reads this to
    # continue the replay, continue the query, or only settle, never restart.
    lifecycle: str = "accepted"
    # The replayed history itself, so a restart can resume the same Session and
    # the same replay identity. It is written as a record, not inline.
    replay_record: dict[str, Any] | None = None
    history_reuse: dict[str, Any] | None = None
    history_reuse_record: dict[str, Any] | None = None
    history_timeline_sha256: str = ""
    replay_options: dict[str, int] = field(default_factory=dict)
    # The replay identity the history was first sent under (C1: one case, one
    # replay id). It is reused by recovery instead of generating a new one.
    replay_id: str = ""
    accepted_at: float = field(default_factory=time.monotonic)
    started_at: float | None = None
    last_progress_at: float = field(default_factory=time.monotonic)
    last_progress_stage: str = "accepted"
    # The last source event seq this run saw, so progress can be reported
    # without carrying the events themselves.
    last_event_seq: int | None = None
    # Each source Session has its own sequence space, starting at zero.
    progress_seqs: dict[str, int] = field(default_factory=dict)
    worker_done: threading.Event = field(default_factory=threading.Event)
    worker: threading.Thread | None = None
    terminal_status: str | None = None
    # How many events this run has reported, which is the source sequence the
    # evaluator de-dupes and orders by.
    reported: int = 0
    # One request-view decision per (source session, dispatch seq): the
    # runtime's view, or None when it could not be produced. Seqs are per
    # session, so the session is part of the key. A retry repeats the recorded
    # decision instead of asking again, so a delivered report never changes.
    request_views: dict[tuple[str, int], dict[str, Any] | None] = field(
        default_factory=dict
    )
    # Dispatch views whose bodies are already on disk, keyed like request_views.
    # The decision stays in memory; the body is read back only when a report
    # must carry it again, so mutable run state never embeds view content.
    view_files: dict[tuple[str, int], Path] = field(default_factory=dict)
    # Records written for this run: request views, the replayed history, and
    # the result body. ``state.json`` keeps these references only.
    records: dict[str, dict[str, Any]] = field(default_factory=dict)
    # Where the result body lives when it was moved out of ``state.json``.
    result_record: dict[str, Any] | None = None
    # Reports whose persisted body is a record instead of an inline event.
    undelivered_records: list[dict[str, Any]] = field(default_factory=list)
    # The harness whose client answers request views for this run. Set when the
    # run starts; the sender thread uses it, never the notification callback.
    view_source: Any = None
    last_root_dispatch: dict[str, Any] | None = None
    # Reports the evaluator did not accept, oldest first. They keep their
    # sequence numbers: the receiver writes a contiguous run only, so skipping
    # one would hold every event after it.
    undelivered: list[dict[str, Any]] = field(default_factory=list)
    undelivered_sizes: list[int] = field(default_factory=list)
    undelivered_bytes: int = 0
    outbox_backpressure: bool = False
    outbox_diagnostics: _OutboxDiagnostics | None = None
    delivery_condition: threading.Condition = field(default_factory=threading.Condition)
    event_sender: threading.Thread | None = None
    result_sender: threading.Thread | None = None
    reports_closed: bool = False
    event_delivery: str = "idle"
    monitor_state: str = "idle"
    monitor_accepted_through: int = 0
    monitor_stored_through: int = 0
    monitor_trace_id: str | None = None
    result_delivery: str = "idle"
    result_report: dict[str, Any] | None = None
    result_report_record: dict[str, Any] | None = None
    delivery_error: str | None = None
    result: dict[str, Any] | None = None
    error: str | None = None
    release_state: str = "not_required"
    release_error: str | None = None
    # ``none`` → ``cancelling`` → ``cancelled`` | ``cancel-failed``. Only a
    # confirmed stop may be published as ``cancelled``.
    cancel_state: str = "none"
    waiting_human_calls: set[str] = field(default_factory=set)
    cancellation_done: threading.Event = field(default_factory=threading.Event)
    done: threading.Event = field(default_factory=threading.Event)

    @property
    def cancel_requested(self) -> bool:
        """Whether the run must withhold delivery and its own outcome."""
        return self.cancel_state != "none"


class _RunCancelled(Exception):
    """Internal signal: the run was cancelled before its prompt was delivered."""


@dataclass
class _RuntimeUsage:
    """What the service knows about one route's runtime process.

    The runtime outlives the runs it serves, so its lifetime has to be owned
    somewhere: this record is what lets the service answer "which process serves
    this route, since when, and is anything still using it" and lets it retire a
    route that no run needs any more.
    """

    route: tuple[str, ...]
    harness: Any
    started_at: float
    last_used_at: float
    starting: bool = True
    launch: threading.Lock = field(default_factory=threading.Lock)


class _RequestConflict(ValueError):
    """A caller reused one accepted request identity for different work."""


def _summary_digest(reference: dict[str, Any], summary: dict[str, Any] | None) -> str:
    """Bind the compact callback result to the exact immutable result body."""
    encoded = json.dumps([reference["sha256"], summary], ensure_ascii=False, allow_nan=False)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


class _RecordStore:
    """Immutable per-run records, with a small index mapping keys to files.

    Three growing payloads stay out of ``state.json``: a dispatch's request
    view, a run's result body, and each queued outbound report. A record is one
    file named from its key; the index is a JSON object stored beside them.
    A record is written and fsynced before the index names it, so the index
    never points at a partial or missing body, and every read checks the digest
    the index recorded. An unreadable record is reported as absent rather than
    returned as different content.
    """

    _INDEX = "index.json"
    _MAX_KEY = 200

    def __init__(self, run_dir: Path) -> None:
        self._directory = run_dir / "records"
        self._index_path = self._directory / self._INDEX
        self._lock = threading.Lock()
        self._entries: dict[str, dict[str, Any]] | None = None

    @staticmethod
    def key(kind: str, identity: str) -> str:
        """A storage key for one record, hashed so any identity is a safe name."""
        return f"{kind}-{_digest(f'{kind}:{identity}')}"

    def _load(self) -> dict[str, dict[str, Any]]:
        if self._entries is not None:
            return self._entries
        try:
            raw = json.loads(self._index_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raw = {}
        entries = raw.get("records") if isinstance(raw, dict) else None
        self._entries = {
            key: value for key, value in (entries or {}).items()
            if isinstance(key, str) and isinstance(value, dict)
        }
        return self._entries

    def _write_index(self) -> None:
        assert self._entries is not None
        self._directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=self._directory, delete=False
        ) as stream:
            pending = Path(stream.name)
            try:
                json.dump({"version": 1, "records": self._entries}, stream, ensure_ascii=False)
                stream.flush()
                os.fsync(stream.fileno())
            except BaseException:
                pending.unlink(missing_ok=True)
                raise
        try:
            pending.replace(self._index_path)
        finally:
            pending.unlink(missing_ok=True)

    def put(self, key: str, body: Any) -> dict[str, Any]:
        """Write one immutable body and return the reference ``state.json`` keeps."""
        encoded = json.dumps(body, ensure_ascii=False, allow_nan=False).encode("utf-8")
        digest = hashlib.sha256(encoded).hexdigest()
        with self._lock:
            entries = self._load()
            existing = entries.get(key)
            if (isinstance(existing, dict) and existing.get("sha256") == digest
                    and existing.get("bytes") == len(encoded)):
                return dict(existing)
            self._directory.mkdir(mode=0o700, parents=True, exist_ok=True)
            path = self._directory / f"{key}.json"
            with tempfile.NamedTemporaryFile(
                mode="wb", dir=self._directory, delete=False
            ) as stream:
                pending = Path(stream.name)
                try:
                    stream.write(encoded)
                    stream.flush()
                    os.fsync(stream.fileno())
                except BaseException:
                    pending.unlink(missing_ok=True)
                    raise
            try:
                pending.replace(path)
            finally:
                pending.unlink(missing_ok=True)
            reference = {
                "key": key,
                "file": path.name,
                "sha256": digest,
                "bytes": len(encoded),
            }
            entries[key] = reference
            self._write_index()
            return dict(reference)

    def verified_summary(
        self, run_id: str, reference: dict[str, Any] | None, callback: dict[str, Any] | None,
    ) -> dict[str, Any] | None:
        """Verify an existing successful callback without materializing the entire history."""
        if not isinstance(reference, dict) or not isinstance(callback, dict):
            return None
        summary = callback.get("result")
        key = self.key("result", run_id)
        if (
            callback.get("run_id") != run_id or callback.get("status") != "succeeded"
            or not isinstance(summary, dict) or summary.get("finish_reason") != "completed"
            or reference.get("key") != key or reference.get("file") != f"{key}.json"
            or not isinstance(reference.get("sha256"), str)
            or reference.get("summary_sha256") != _summary_digest(reference, summary)
        ):
            return None
        # Keep the same digest requirement as get(), with bounded scratch space.
        digest = hashlib.sha256()
        try:
            with (self._directory / reference["file"]).open("rb") as stream:
                for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(chunk)
        except OSError:
            return None
        return dict(summary) if digest.hexdigest() == reference["sha256"] else None

    def get(self, reference: dict[str, Any] | None) -> tuple[Any, bool]:
        """Read one record back, verifying it matches the indexed digest.

        Returns the body and whether the record is usable. A missing body, a
        digest mismatch, or unparseable JSON is ``(None, False)``: the caller
        must treat it as an unverifiable gap, never as the recorded content.
        """
        if not isinstance(reference, dict):
            return None, False
        file = reference.get("file")
        digest = reference.get("sha256")
        if not isinstance(file, str) or "/" in file or not isinstance(digest, str):
            return None, False
        with self._lock:
            path = self._directory / file
        try:
            encoded = path.read_bytes()
        except OSError:
            return None, False
        if hashlib.sha256(encoded).hexdigest() != digest:
            return None, False
        try:
            return json.loads(encoded), True
        except ValueError:
            return None, False


# The per-run route fields, and the environment names the harness profile reads
# them from. Both are needed: ``initialize`` names the provider and model, while
# the profile's route (its gateway base URL and key) is read from the runtime
# subprocess environment. Setting only one would advertise a model the profile
# never reaches.
_ROUTE_FIELDS = ("model", "base_url", "api_key")
_ROUTE_ENV = {
    "model": "LLM_MODEL",
    "base_url": "LLM_BASE_URL",
    "api_key": "LLM_API_KEY",
}


def _route_env(route: dict[str, str]) -> dict[str, str]:
    return {
        _ROUTE_ENV[name]: value for name, value in route.items() if name in _ROUTE_ENV
    }


def _route_key(config: DeepSeekHarnessConfig) -> tuple[str, ...]:
    """Which route a harness belongs to, as the values that fix it at start.

    The model and endpoint are what the runtime cannot change after it
    initializes; the key is part of the same identity so two evaluations using
    different credentials never share a runtime.
    """
    return (
        config.provider,
        config.model,
        config.base_url or "",
        config.api_key or "",
    )


def _callback_url_from_task(task: dict[str, Any]) -> str:
    """Where this run reports its outcome, validated before the run starts.

    A malformed URL must fail the submission: a run that only discovers its
    callback is unusable at the end has already spent the whole task budget.
    """
    raw = task.get("callback_url")
    if raw is None:
        return ""
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError("task.callback_url must be a nonempty string")
    url = raw.strip()
    parsed = urlsplit(url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise ValueError("task.callback_url must be an http(s) URL")
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError(
            "task.callback_url must not carry credentials, a query or a fragment"
        )
    return url


def _event_url_from_task(task: dict[str, Any]) -> str:
    """Where this run reports its events, validated before it starts."""
    raw = task.get("event_url")
    if raw is None:
        return ""
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError("task.event_url must be a nonempty string")
    url = raw.strip()
    parsed = urlsplit(url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise ValueError("task.event_url must be an http(s) URL")
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError(
            "task.event_url must not carry credentials, a query or a fragment"
        )
    return url


def _exec_endpoint_from_task(task: dict[str, Any]) -> str:
    """The task service this run's session should address, when it named one.

    The address is validated here rather than at first use: a malformed value
    would otherwise surface as a failed file operation deep inside the turn.
    """
    raw = task.get("exec_endpoint")
    if raw is None:
        return ""
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError("task.exec_endpoint must be a nonempty string")
    url = raw.strip()
    parsed = urlsplit(url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise ValueError("task.exec_endpoint must be an http(s) URL")
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError(
            "task.exec_endpoint must not carry credentials, a query or a fragment"
        )
    return url


def _route_from_task(task: dict[str, Any]) -> dict[str, str]:
    """The model route one run asked for, rejecting values a run cannot carry.

    Validation happens here, before the run is registered: a malformed route
    must not produce a run that fails only after it starts.
    """
    llm = task.get("llm")
    if llm is None:
        return {}
    if not isinstance(llm, dict):
        raise ValueError("task.llm must be an object")
    route: dict[str, str] = {}
    for route_field in _ROUTE_FIELDS:
        value = llm.get(route_field)
        if value is None:
            continue
        if not isinstance(value, str) or not value.strip():
            raise ValueError(f"task.llm.{route_field} must be a nonempty string")
        route[route_field] = value.strip()
    base_url = route.get("base_url")
    if base_url is not None and not (
        base_url.startswith("http://") or base_url.startswith("https://")
    ):
        raise ValueError("task.llm.base_url must be an http(s) URL")
    return route


def _digest(text: str) -> str:
    """Stable short file-name component for one source session id."""
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def _view_paths(run: _Run) -> list[tuple[tuple[str, int], Path | None]]:
    """Every decided dispatch with its stored body path, including null decisions.

    ``items()`` is iterated under the run's delivery condition; a sender that
    adds a decision waits for the iteration instead of resizing it.
    """
    return [
        (key, run.view_files.get(key))
        for key, _view in sorted(run.request_views.items(), key=lambda item: item[0])
    ]


def _dispatch_reference(body: dict[str, Any]) -> int | None:
    """Return the dispatch seq a report is about, or None for other events.

    Only the two dispatch events may carry a view. A settled record names the
    dispatch it closed in its own data, so its view is that dispatch's, not a
    view of the settled record's own sequence.
    """
    event = body.get("event")
    if not isinstance(event, dict):
        return None
    event_type = event.get("type")
    if event_type not in ("llm/dispatch", "llm/dispatch-settled"):
        return None
    if event_type == "llm/dispatch":
        value = event.get("seq")
    else:
        data = event.get("data")
        value = data.get("dispatchSeq") if isinstance(data, dict) else None
    return value if type(value) is int else None


def _finish_error(reason: str | None, events: Any) -> str:
    """Name why a normal harness return is not a completed case.

    The runtime ends a failed turn with ``error`` and still reports idle, so
    the SDK returns a result instead of raising. The turn-end event carries the
    structured failure; keep its code, status, and message so the published
    error names the same cause the trace does.
    """
    for event in reversed(events or []):
        if not isinstance(event, dict) or event.get("type") != "turn/end":
            continue
        data = event.get("data")
        detail = data.get("reason") if isinstance(data, dict) else None
        error = detail.get("error") if isinstance(detail, dict) else None
        if not isinstance(error, dict):
            break
        facts = " ".join(
            str(error[key])
            for key in ("code", "status", "message")
            if error.get(key) not in (None, "")
        )
        return f"turn ended with {reason!r}" + (f": {facts}" if facts else "")
    return f"turn ended with {reason!r}"


def _max_tokens_as_success() -> bool:
    """Read the deployment's mapping for a token-capped turn.

    ``deploy/evaluation.patch.yml`` passes ``DSH_MAX_TOKENS_AS_SUCCESS`` to the
    runtime and treats an unset value as ``true``; the service shares that
    environment, so the root outcome follows the same switch.
    """
    raw = os.environ.get("DSH_MAX_TOKENS_AS_SUCCESS")
    if raw is None or not raw.strip():
        return True
    try:
        value = json.loads(raw)
    except ValueError as error:
        raise ValueError("DSH_MAX_TOKENS_AS_SUCCESS must be a JSON boolean") from error
    if not isinstance(value, bool):
        raise ValueError("DSH_MAX_TOKENS_AS_SUCCESS must be a JSON boolean")
    return value


def _validate_history_receipt(run: _Run, receipt: Any, count: int) -> None:
    """Only the native runtime can identify the last event of a reusable prefix."""
    if (not isinstance(receipt, dict) or receipt.get("sessionId") != run.session_id
            or receipt.get("replayId") != run.request_id or receipt.get("canPrompt") is not True
            or type(receipt.get("receiptSeq")) is not int or receipt["receiptSeq"] < 0
            or type(receipt.get("replayedMessages")) is not int or receipt["replayedMessages"] != count
            or receipt.get("historyMode") != "continuum-active"
            or receipt.get("sourcePersistence") != "durable" or receipt.get("indexPersistence") != "durable"
            or any(type(receipt.get(k)) is not int or receipt[k] != 0 for k in ("failedCandidates", "uncoveredSources"))):
        raise ValueError("history seed lacks a complete durable replay receipt")
    if run.history_snapshot:
        _snapshot_id(receipt)
        if not 0 < receipt["receiptSeq"] < 2**53:
            raise ValueError("history snapshot requires a valid receipt sequence")


def _check_snapshot_scope(benchmark: str, case_id: str, *, source: bool) -> str:
    """Restrict HTTP snapshot requests to a single BEAM conversation."""
    parts = case_id.split(":")
    if (benchmark != "beam" or parts[:1] != ["beam"] or not all(parts)
            or (source and (len(parts) != 4 or parts[-1] != "history"))
            or (not source and (len(parts) != 5 or parts[-1] not in ("0", "1")))):
        raise ValueError("history_snapshot requires a BEAM history seed or a probe of the same conversation")
    return ":".join(parts[:3])


def _status_for_finish(
    result: dict[str, Any],
    max_tokens_as_success: bool,
    run: _Run | None = None,
) -> tuple[str, str | None]:
    """Check the turn reason and, before publishing a response case, its answer.

    An already delivered result is historical. Cancellation still takes
    precedence in ``_finish_run``.
    """
    reason = result.get("finish_reason")
    if reason != "completed" and not (reason == "max-tokens" and max_tokens_as_success):
        return "failed", _finish_error(reason, result.get("events"))
    if (run is not None and not run.history_only and run.evaluation_id and run.case_id
            and run.benchmark in ("longmemeval", "longmemevalv2", "membench")):
        answer = result.get("final_response")
        if not isinstance(answer, str) or not answer.strip():
            return "failed", "response evaluation requires nonempty final_response"
    return "succeeded", None


def _rewrite_pending_outcome(run: _Run, status: str) -> None:
    """Correct queued drafts to the outcome a recovered run really produced.

    A result report or final event the evaluator never received is still a
    draft, so it must carry the recovered status. Anything already delivered
    is history: its bytes stay exactly as the evaluator received them.
    """
    if isinstance(run.result_report, dict) and run.result_delivery != "delivered":
        run.result_report["status"] = status
        run.result_report["error"] = run.error
    for queued in run.undelivered:
        event = queued.get("event")
        if queued.get("final") is not True or not isinstance(event, dict):
            continue
        data = event.get("data")
        if isinstance(data, dict):
            data["status"] = status
            data["error"] = run.error


_TRIGGER_KINDS = frozenset({"manual", "sdk", "schedule", "condition", "evaluation", "debug-replay"})


def _trigger_kind_from_task(task: dict[str, Any], history: list[dict[str, str]] | None) -> str:
    raw = task.get("trigger_kind")
    if raw is not None and (not isinstance(raw, str) or raw not in _TRIGGER_KINDS):
        raise ValueError(f"task.trigger_kind must be one of {sorted(_TRIGGER_KINDS)}")
    if task.get("evaluation_id") or task.get("case_id"):
        return "evaluation"
    return raw or "sdk"


def _trace_identity(run: _Run) -> dict[str, str]:
    """Keep evaluation coordinates on evaluation cases; plain runs use only run identity."""
    is_case = bool(run.evaluation_id and run.case_id)
    return {
        "trace_kind": "evaluation_case" if is_case else "run",
        "trigger_kind": run.trigger_kind,
        "run_id": run.run_id,
        "request_id": run.request_id,
        "evaluation_id": run.evaluation_id if is_case else "",
        "case_id": run.case_id if is_case else "",
    }


def _native_sdk_monitor_context(run: _Run) -> dict[str, Any]:
    """Use the accepted request identity for both the initial SDK delivery and recovery."""
    is_evaluation = bool(run.evaluation_id and run.case_id)
    context: dict[str, Any] = {
        "version": 1,
        "runId": run.run_id,
        "rootSessionId": run.session_id,
        "triggerKind": (
            run.trigger_kind if run.execution_mode == "terminalbench-trace"
            else "evaluation" if is_evaluation else "debug-replay" if run.history_import else "sdk"
        ),
        "traceUserId": run.trace_user_id,
        "harness": "APUS",
    }
    if is_evaluation:
        context.update(evaluationId=run.evaluation_id, caseId=run.case_id)
    optional = {
        "requestId": run.request_id,
        "traceUserIdSource": run.trace_user_id_source,
        "benchmark": run.benchmark,
        "datasetVersion": run.dataset_version,
        "datasetSha256": run.dataset_sha256,
        "runUser": run.run_user,
    }
    context.update({key: value for key, value in optional.items() if value})
    return context


def _accepts_on_notification(harness: Any) -> bool:
    """Whether the harness run call accepts an on_notification callback."""
    run = getattr(harness, "run", None)
    if not callable(run):
        return False
    try:
        parameters = inspect.signature(run).parameters
    except (TypeError, ValueError):
        return False
    return "on_notification" in parameters or any(
        parameter.kind is inspect.Parameter.VAR_KEYWORD
        for parameter in parameters.values()
    )


def _refuse_when_cancelled(run: _Run) -> Callable[[], None]:
    """Build the delivery-point check for one run's prompt."""

    def check() -> None:
        if run.cancel_requested:
            raise _RunCancelled

    return check


class HarnessService:
    """Drives the harness over HTTP for an external evaluator.

    One harness instance is kept alive per model route: starting it is the
    expensive part, and a per-request process would pay that cost every time.
    Runs are isolated by session id and by their own working directory.

    A run may name the route it wants (``model``, ``base_url``, ``api_key``),
    so one long-lived service serves several models without a restart. A run
    that names none uses the deployment's own route and shares that harness.
    """

    def __init__(
        self,
        config: DeepSeekHarnessConfig,
        *,
        harness_factory: Callable[[DeepSeekHarnessConfig], Any] | None = None,
        result_callback: Any = None,
        trace_result_callback: Any = None,
        event_callback: Any = None,
        api_token: str | None = None,
        release_sessions_after_run: bool | None = None,
    ) -> None:
        self._config = config
        _load_deployment_file()
        self._trace_policy = AttachedTerminalBenchTrace.from_environment()
        self._trace_result_callback = trace_result_callback
        if self._trace_policy is not None and self._trace_result_callback is None:
            self._trace_result_callback = _HttpSink(
                "result",
                allowed_env="DSH_TRACE_RESULT_CALLBACK_BASES",
                token_env="DSH_TRACE_SERVICE_TOKEN",
            )
        self._api_token = (
            api_token
            if api_token is not None
            else os.environ.get("DSH_SERVICE_TOKEN", "").strip()
        )
        # Where each finished event is reported. Separate from the result
        # callback on purpose: a trace service that is down must not cost the
        # caller the outcome the run actually produced.
        self._event_callback = event_callback
        self._monitor_metadata = _monitor_metadata(config)
        raw_monitor_url = os.environ.get("DSH_MONITOR_EVENT_URL", "").strip()
        self._default_event_url = (
            _event_url_from_task({"event_url": raw_monitor_url}) if raw_monitor_url else ""
        )
        if self._default_event_url and isinstance(event_callback, _HttpSink):
            event_callback.validate_target(self._default_event_url)
        self._result_callback = result_callback
        if release_sessions_after_run is None:
            raw_release = os.environ.get("DSH_RELEASE_SESSION_AFTER_RUN", "false").strip().lower()
            if raw_release not in {"true", "false"}:
                raise ValueError("DSH_RELEASE_SESSION_AFTER_RUN must be true or false")
            release_sessions_after_run = raw_release == "true"
        elif not isinstance(release_sessions_after_run, bool):
            raise TypeError("release_sessions_after_run must be a boolean")
        self._release_sessions_after_run = release_sessions_after_run
        self._web = os.environ.get("DSH_WEB_WORKER") == "1"
        dedicated = self._web or config.session_runtime
        scope = os.environ.get("DSH_RUNTIME_SCOPE", "session" if dedicated else "route").strip()
        if scope not in {"route", "session"}:
            raise ValueError("DSH_RUNTIME_SCOPE must be route or session")
        if dedicated and scope != "session":
            raise ValueError("HTTP services require DSH_RUNTIME_SCOPE=session")
        self._web_token = os.environ.get("DSH_WEB_BRIDGE_TOKEN", "") if self._web else ""
        self._web_leases: dict[tuple[str, ...], int] = {}
        self._attached_preset = os.environ.get("DSH_ATTACHED_AGENT_PRESET", "").strip()
        if self._web:
            if not config.cwd or not Path(config.cwd).is_absolute() or not self._attached_preset:
                raise ValueError("Web workers require a fixed workspace and preset")
            self._attached_policies = [policy for policy in (
                AttachedHarborEvaluation.from_environment(), AttachedTerminalBench.from_environment(),
            ) if policy is not None]
        self._per_session = scope == "session"
        self._prompt_timeouts = 0
        self._consecutive_prompt_timeouts = 0
        if self._per_session and (config.env.get("DSH_RUNTIME_SOCKET") or os.environ.get("DSH_RUNTIME_SOCKET", "")).strip():
            raise ValueError("DSH_RUNTIME_SCOPE=session requires an owned Node process")
        self._harnesses: dict[tuple[str, ...], _RuntimeUsage] = {}
        # A route's runtime is a whole Node process. Without a ceiling, every
        # model, endpoint or credential a caller names would leave one behind
        # for the life of the service; the oldest idle route is retired first.
        self._max_runtimes = int(os.environ.get("DSH_MAX_RUNTIMES", "4"))
        if self._max_runtimes < 1:
            raise ValueError("DSH_MAX_RUNTIMES must be at least 1")
        # How long an idle route's runtime may stay up before it is retired.
        # Zero disables idle retirement: the deployment may prefer to pay the
        # start cost again later rather than hold a process it is not using.
        self._idle_runtime_seconds = float(os.environ.get("DSH_IDLE_RUNTIME_SEC", "0"))
        if (
            not math.isfinite(self._idle_runtime_seconds)
            or self._idle_runtime_seconds < 0
        ):
            raise ValueError("DSH_IDLE_RUNTIME_SEC must be finite and nonnegative")
        # How long a run may stay in acceptance or start-up before it is
        # reported stuck, and the same for a run that is executing but has gone
        # quiet. Zero disables the check for that stage.
        self._run_stuck_after_seconds = float(
            os.environ.get("DSH_RUN_STUCK_SEC", "600")
        )
        self._run_executing_stuck_after_seconds = float(
            os.environ.get("DSH_RUN_EXECUTING_STUCK_SEC", "3600")
        )
        for name, value in (
            ("DSH_RUN_STUCK_SEC", self._run_stuck_after_seconds),
            ("DSH_RUN_EXECUTING_STUCK_SEC", self._run_executing_stuck_after_seconds),
        ):
            if not math.isfinite(value) or value < 0:
                raise ValueError(f"{name} must be finite and nonnegative")
        self._factory = harness_factory or DeepSeekHarness
        timeline_mode = os.environ.get("DSH_ENABLE_HISTORY_TIMELINE", "false").strip().lower()
        if timeline_mode not in {"true", "false"}:
            raise ValueError("DSH_ENABLE_HISTORY_TIMELINE must be true or false")
        self._timeline_enabled = timeline_mode == "true"
        if (
            not math.isfinite(config.history_import_timeout_seconds)
            or config.history_import_timeout_seconds <= 0
        ):
            raise ValueError("history_import_timeout_seconds must be finite and positive")
        self._runs: dict[str, _Run] = {}
        self._requests: dict[str, str] = {}
        # Request identity and digest survive even when the run itself is
        # settled: a repeated request must still be answered idempotently, and
        # the same identity with different content must still conflict.
        self._request_digests: dict[str, str] = {}
        # Run ids for settled requests, read from the durable request index.
        self._settled_request_runs: dict[str, str] = {}
        self._isolated_history_sessions: set[str] = set()
        self._lock = threading.Lock()
        self._session_activity = threading.Condition(self._lock)
        self._accepting_runs = True
        # The default stays 4 MiB, so a deployment that never asks for large
        # history still rejects it. The ceiling admits history-replay benchmarks
        # whose single case exceeds 64 MiB (LongMemEval-V2 small 77-94 MB,
        # medium up to 561 MB); a deployment must also raise
        # DSH_MAX_PENDING_RUN_BYTES and DSH_MAX_READING_RUN_BYTES to match.
        self._max_run_request_bytes = _byte_limit(
            "DSH_MAX_RUN_REQUEST_BYTES", _HISTORY_RUN_BODY_BYTES, 1024 * _MIB,
        )
        self._max_reading_run_bytes = _byte_limit(
            "DSH_MAX_READING_RUN_BYTES", max(16 * _MIB, self._max_run_request_bytes), 1024 * _MIB,
        )
        self._max_pending_run_bytes = _byte_limit(
            "DSH_MAX_PENDING_RUN_BYTES", 128 * _MIB, 1024 * _MIB,
        )
        if self._max_run_request_bytes > min(self._max_reading_run_bytes, self._max_pending_run_bytes):
            raise ValueError("run input budgets must each admit one maximum-size request")
        self._reading_run_bytes = 0
        self._pending_run_bytes = 0
        self._active_session_runs: dict[tuple[tuple[str, ...], str], int] = {}
        self._releasing_sessions: set[tuple[tuple[str, ...], str]] = set()
        # Guards harness construction and its one-time start per route. Kept
        # apart from ``_lock``, which guards the run registry: holding the
        # registry lock across a spawn would block every status poll.
        self._start_lock = threading.Lock()
        self._shutdown = threading.Event()
        self._delivery_attempts = int(os.environ.get("DSH_DELIVERY_MAX_ATTEMPTS", "3"))
        self._delivery_recovery_attempts = int(
            os.environ.get("DSH_DELIVERY_RECOVERY_ATTEMPTS", "3")
        )
        self._retry_delay = float(os.environ.get("DSH_DELIVERY_RETRY_DELAY_SEC", "0.1"))
        self._event_timeout = float(os.environ.get("DSH_EVENT_TIMEOUT_SEC", "5"))
        self._result_timeout = float(os.environ.get("DSH_CALLBACK_TIMEOUT_SEC", "10"))
        self._history_diagnostics = os.environ.get("DSH_HISTORY_DIAGNOSTICS") == "1"
        self._max_outbox_bytes = int(os.environ.get("DSH_MAX_OUTBOX_BYTES", str(256 * 1024 * 1024)))
        if self._max_outbox_bytes < 1:
            raise ValueError("DSH_MAX_OUTBOX_BYTES must be positive")
        session_reserve = int(os.environ.get("DSH_SESSION_OUTBOX_RESERVE_BYTES", str(8 * 1024 * 1024)))
        if session_reserve < 1:
            raise ValueError("DSH_SESSION_OUTBOX_RESERVE_BYTES must be positive")
        self._max_history_replay_concurrency = _history_replay_limit()
        raw_session_limit = os.environ.get("DSH_MAX_SESSIONS_PER_RUNTIME", "").strip()
        self._max_sessions_per_runtime = (
            int(raw_session_limit)
            if raw_session_limit
            else max(1, self._max_outbox_bytes // session_reserve)
        )
        if self._max_sessions_per_runtime < 1:
            raise ValueError("DSH_MAX_SESSIONS_PER_RUNTIME must be positive")
        if self._per_session:
            self._max_sessions_per_runtime = 1
        self._outbox_bytes = 0
        self._outbox_condition = threading.Condition()
        # 取消确认要等 worker 真正停下，而 SDK 的取消请求受调用方自己的请求预算
        # 约束；沿用投递超时会在慢确认时提前报“未停止”。DSH_CANCEL_WAIT_SEC 为
        # 显式上限，未设置时把投递超时与请求预算相加作为下限。
        self._cancel_wait = float(os.environ.get("DSH_CANCEL_WAIT_SEC", "0"))
        # The runtime's own mapping for a token-capped turn; read once here so
        # a malformed value fails at start rather than at the first outcome.
        self._max_tokens_as_success = _max_tokens_as_success()
        if (
            self._delivery_attempts < 1
            or self._delivery_recovery_attempts < 0
            or not math.isfinite(self._retry_delay)
            or self._retry_delay < 0
        ):
            raise ValueError("delivery retry settings must be finite and nonnegative")
        if any(
            not math.isfinite(value) or value <= 0
            for value in (self._event_timeout, self._result_timeout)
        ):
            raise ValueError("delivery timeouts must be finite positive seconds")
        self._delivery_failure_delay = max(
            self._retry_delay * (2**self._delivery_attempts), 0.01
        )
        home = config.dsh_home or os.environ.get("DSH_HOME", "").strip()
        self._run_store = Path(home) / "evaluation-runs" if home else None
        self._monitor_root = (
            config.env.get("DSH_NATIVE_MONITOR_OUTBOX_ROOT")
            or os.environ.get("DSH_NATIVE_MONITOR_OUTBOX_ROOT")
            or (str(Path(home).expanduser().resolve() / "native-monitor-outbox") if home else None)
        )
        # Recovery reads every persisted run; bound at runtime, not at startup.
        self._recovery_thread: threading.Thread | None = None
        self._read_only_runs: dict[str, str] = {}
        manifest = os.environ.get("DSH_READ_ONLY_RUN_MANIFEST", "").strip()
        if manifest:
            self._index_archived_runs(Path(manifest))
        if self._run_store is not None:
            self._run_store.mkdir(mode=0o700, parents=True, exist_ok=True)
            self._start_background_recovery()

    def _index_archived_runs(self, manifest: Path) -> None:
        """Fence pre-cutover outcomes and duplicate requests before opening intake."""
        if self._run_store is None or not manifest.is_absolute():
            raise ValueError("read-only runs require a run store and an absolute manifest path")
        entries = json.loads(manifest.read_bytes())
        if not isinstance(entries, dict):
            raise ValueError("invalid read-only run manifest")
        for run_id, expected in entries.items():
            if len(run_id) != 32 or any(c not in "0123456789abcdef" for c in run_id):
                raise ValueError("invalid read-only run identity")
            raw = (self._run_store / run_id / "state.json").read_bytes()
            data = json.loads(raw)
            if (hashlib.sha256(raw).hexdigest() != expected or data.get("run_id") != run_id
                    or data.get("protocol_version") != "2.0" or data.get("done") is not True
                    or not data.get("terminal_status") or data.get("undelivered")
                    or data.get("undelivered_records") or data.get("history_only")):
                raise ValueError(f"read-only run {run_id} changed or is not terminal")
            self._read_only_runs[run_id] = expected
            request_id = data.get("request_id")
            if request_id:
                self._request_digests.setdefault(request_id, data.get("request_digest", ""))
                self._settled_request_runs.setdefault(request_id, run_id)

    def _start_background_recovery(self) -> None:
        """Resume persisted runs without delaying the listening socket.

        A deployment that has run for a while keeps hundreds of run records,
        some with hundreds of megabytes of event history. Reading them inline
        kept the service from answering for minutes, which from the caller's
        side is indistinguishable from a hung Harness. The runs still resume —
        just after the service can already accept work.
        """
        self._recovery_thread = threading.Thread(
            target=self._recover_reports,
            name="dsh-run-recovery",
            daemon=True,
        )
        self._recovery_thread.start()

    def _await_recovery(self, timeout: float) -> None:
        """Wait for the startup pass; callers that need its result use this."""
        thread = self._recovery_thread
        if thread is not None and thread.is_alive():
            thread.join(timeout)

    def _record_store(self, run_id: str) -> _RecordStore | None:
        """The immutable record store for one run, when outcomes are durable."""
        if self._run_store is None:
            return None
        return _RecordStore(self._run_store / run_id)

    def _view_file(self, run: _Run, key: tuple[str, int]) -> Path:
        """Where one dispatch's immutable view body lives for this run."""
        assert self._run_store is not None
        return self._run_store / run.run_id / "request-views" / f"{key[1]}-{_digest(key[0])}.json"

    def _store_view(self, run: _Run, key: tuple[str, int], view: dict[str, Any]) -> None:
        """Publish one view body atomically, then keep only its path in memory.

        A service without a run store cannot persist this run at all; it keeps
        the decision and body in memory so one event is still delivered once.
        """
        if self._run_store is None:
            run.request_views[key] = view
            return
        path = self._view_file(run, key)
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=path.parent, delete=False
        ) as stream:
            pending = Path(stream.name)
            try:
                json.dump(view, stream, ensure_ascii=False, allow_nan=False)
                stream.flush()
                os.fsync(stream.fileno())
            except BaseException:
                pending.unlink(missing_ok=True)
                raise
        try:
            pending.replace(path)
        finally:
            pending.unlink(missing_ok=True)
        run.view_files[key] = path
        run.request_views[key] = None
        store = self._record_store(run.run_id)
        if store is not None:
            try:
                run.records[_RecordStore.key("view", f"{key[0]}:{key[1]}")] = store.put(
                    _RecordStore.key("view", f"{key[0]}:{key[1]}"), view,
                )
            except OSError:
                # The file beside ``request-views`` is the read path; the
                # record index is the durable reference kept in ``state.json``.
                pass

    def _read_view(self, run: _Run, key: tuple[str, int]) -> dict[str, Any] | None:
        """Read back the body first decided for one dispatch."""
        path = run.view_files.get(key)
        if path is None:
            return None
        try:
            view = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            run.view_files.pop(key, None)
            run.request_views[key] = None
            return None
        return view if isinstance(view, dict) else None

    def _remember_view(self, run: _Run, key: tuple[str, int], view: dict[str, Any]) -> None:
        """Record one view decision, keeping its body outside mutable run state."""
        run.request_views[key] = view
        try:
            self._store_view(run, key, view)
        except OSError as error:
            # Without a durable body the state would point at nothing; degrade
            # the delivery reason instead of publishing a broken reference.
            run.delivery_error = f"report storage failed: {type(error).__name__}"
            run.request_views[key] = None

    def _persist_run(self, run: _Run) -> None:
        if self._run_store is None:
            return
        with run.delivery_condition:
            directory = self._run_store / run.run_id
            directory.mkdir(mode=0o700, exist_ok=True)
            store = self._record_store(run.run_id)
            undelivered_inline: list[dict[str, Any]] = []
            undelivered_refs: list[dict[str, Any]] = []
            for index, body in enumerate(run.undelivered):
                reference = (
                    store.put(_RecordStore.key("report", f"{run.run_id}:{index}"), body)
                    if store is not None else None
                )
                if reference is None:
                    undelivered_inline.append(body)
                else:
                    undelivered_refs.append({"delivery_seq": body.get("delivery_seq"), **reference})
            # The immutable result is written once. Later receipt updates must
            # never overwrite its full history with the compact polling result.
            result_reference = run.result_record
            result_inline = run.result if result_reference is None else None
            if result_inline is not None and store is not None:
                try:
                    result_reference = store.put(_RecordStore.key("result", run.run_id), result_inline)
                except OSError as error:
                    run.delivery_error = f"result storage failed: {type(error).__name__}"
                else:
                    result_inline = None
            if result_reference is not None and run.result is not None:
                summary = self._callback_result(run.result)
                result_reference = {
                    **result_reference,
                    "summary_sha256": _summary_digest(result_reference, summary),
                }
            callback_reference = run.result_report_record
            if run.result_report is not None and store is not None:
                encoded_report = json.dumps(run.result_report, ensure_ascii=False, allow_nan=False)
                report_digest = hashlib.sha256(encoded_report.encode("utf-8")).hexdigest()
                callback_reference = store.put(f"result-report-{report_digest}", run.result_report)
                run.result_report_record = callback_reference
            run.undelivered_records = undelivered_refs
            data = {
                "protocol_version": "2.0",
                "run_id": run.run_id,
                "task_id": run.task_id,
                "session_id": run.session_id,
                "history_import": run.history_import,
                **({"history_only": True} if run.history_only else {}),
                **({"history_snapshot": True} if run.history_snapshot else {}),
                **({"confirmed_snapshot_id": run.confirmed_snapshot_id} if run.confirmed_snapshot_id else {}),
                **({"history_seed_run_id": run.history_seed_run_id} if run.history_seed_run_id else {}),
                "instruction": run.instruction,
                "callback_url": run.callback_url,
                "event_url": run.event_url,
                "request_id": run.request_id,
                "request_digest": run.request_digest,
                "evaluation_id": run.evaluation_id,
                "case_id": run.case_id,
                "run_user": run.run_user,
                "trace_user_id": run.trace_user_id,
                "trace_user_id_source": run.trace_user_id_source,
                "trigger_kind": run.trigger_kind,
                "cwd": run.cwd,
                "agent_preset": run.agent_preset,
                "model": run.model,
                "monitor_metadata": run.monitor_metadata,
                "monitor_owner": run.monitor_owner,
                "last_root_dispatch": run.last_root_dispatch,
                "benchmark": run.benchmark,
                "question_type": run.question_type,
                "exec_endpoint": run.exec_endpoint,
                "dataset_version": run.dataset_version,
                "dataset_sha256": run.dataset_sha256,
                "reported": run.reported,
                # Bodies live in records/; these pairs carry their references.
                # A service without a record store keeps the legacy inline list.
                "undelivered": undelivered_inline,
                "undelivered_records": undelivered_refs,
                "reports_closed": run.reports_closed,
                "event_delivery": run.event_delivery,
                "monitor_state": run.monitor_state,
                "monitor_accepted_through": run.monitor_accepted_through,
                "monitor_stored_through": run.monitor_stored_through,
                "monitor_trace_id": run.monitor_trace_id,
                "result_delivery": run.result_delivery,
                "result_report": run.result_report if callback_reference is None else None,
                "result_report_record": callback_reference,
                "result": result_inline,
                "result_record": result_reference,
                "error": run.error,
                "release_state": run.release_state,
                "release_error": run.release_error,
                "stage": run.stage,
                "lifecycle": run.lifecycle,
                "replay_id": run.replay_id,
                "replay_record": run.replay_record,
                "history_reuse_record": run.history_reuse_record,
                "history_timeline_sha256": run.history_timeline_sha256,
                **run.replay_options,
                "records": run.records,
                # Each dispatch's decided view, including an explicit null: a
                # restart must repeat the decision instead of asking again. The
                # body lives in request-views/, never in this mutable record.
                "request_views": [
                    {
                        "source_session_id": session_id,
                        "dispatch_seq": dispatch,
                        "view_file": None if path is None else path.name,
                    }
                    for (session_id, dispatch), path in sorted(
                        _view_paths(run)
                    )
                ],
                "cancel_state": run.cancel_state,
                "terminal_status": run.terminal_status,
                "done": run.done.is_set(),
            }
            with tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8", dir=directory, delete=False
            ) as stream:
                pending = Path(stream.name)
                try:
                    json.dump(data, stream, ensure_ascii=False, allow_nan=False)
                    stream.flush()
                    os.fsync(stream.fileno())
                except BaseException:
                    pending.unlink(missing_ok=True)
                    raise
            try:
                pending.replace(directory / "state.json")
                # Publish the smaller in-memory form only after its durable
                # reference is reachable through the run's state file.
                run.result_record = result_reference
                if result_reference is not None and run.result is not None:
                    run.result = summary
            finally:
                pending.unlink(missing_ok=True)

    def _is_settled(self, data: dict[str, Any]) -> bool:
        """Whether a persisted run has no outstanding work on restart.

        Conservative on purpose: every condition must be positively satisfied
        from the stored state, so an unfamiliar or partially written record
        still takes the full recovery path.

        A run whose recorded outcome disagrees with the reason its own turn
        ended is *not* settled: recovery rewrites it, and that correction must
        not be skipped just because the deliveries already went out.
        """
        # A seed remains addressable by run ID for later branches. Its result is just a receipt.
        if data.get("history_only"):
            return False
        if not (
            data.get("done") is True
            and data.get("terminal_status") is not None
            and data.get("event_delivery") == "delivered"
            and (not data.get("monitor_accepted_through") or data.get("monitor_state") == "closed")
            and data.get("result_delivery") == "delivered"
            and data.get("reports_closed") is True
            and not data.get("undelivered")
            and data.get("release_state") in ("released", "not_required")
            and data.get("cancel_state") in ("none", None)
        ):
            return False
        result = data.get("result")
        if not isinstance(result, dict):
            return False
        finish_reason = result.get("finish_reason")
        if finish_reason is None:
            return True
        # Only skip when recovery would not change the recorded outcome. Any
        # disagreement — including a reason recovery would fail outright — means
        # this run still needs the full path.
        settled, _error = _status_for_finish(result, self._max_tokens_as_success)
        return settled == data.get("terminal_status")

    def _recover_reports(self, *, archived: str | None = None) -> _Run | None:
        """Recover live records, or decode one archived outcome without registering it."""
        assert self._run_store is not None
        resumed: list[_Run] = []
        if archived is not None:
            expected = self._read_only_runs[archived]
            paths = [self._run_store / archived / "state.json"]
        else:
            paths = [p for p in self._run_store.glob("*/state.json") if p.parent.name not in self._read_only_runs]
        for path in paths:
            # Admission publishes the file and registers its worker under this
            # lock. A late startup scan must not replace that live run.
            with self._lock:
                if path.parent.name in self._runs:
                    continue
            raw = path.read_bytes()
            if archived is not None and hashlib.sha256(raw).hexdigest() != expected:
                raise ValueError("read-only run changed after startup")
            data = json.loads(raw)
            if data.get("protocol_version") != "2.0":
                continue
            if data.get("history_only") or data.get("history_seed_run_id"):
                self._isolated_history_sessions.add(data["session_id"])
            # The request index is recovered even for settled runs: a repeated
            # request must stay idempotent and conflicting content must still
            # be refused after its run left memory.
            request_id = data.get("request_id")
            if isinstance(request_id, str) and request_id:
                self._request_digests.setdefault(request_id, data.get("request_digest", ""))
                if self._is_settled(data):
                    self._settled_request_runs.setdefault(request_id, path.parent.name)
            # A run that finished, delivered both channels and released its
            # Session has nothing left to recover. Rebuilding it here would read
            # and rewrite its whole state — hundreds of megabytes each once the
            # event history is in it — for no behavioural gain, and a few hundred
            # such runs keep the service from ever listening.
            if archived is None and self._is_settled(data):
                continue
            store = self._record_store(path.parent.name)
            undelivered: list[dict[str, Any]] = [
                body for body in data["undelivered"] if isinstance(body, dict)
            ]
            unverified_reports = 0
            for reference in data.get("undelivered_records") or []:
                # A record that no longer matches its digest is an unverifiable
                # gap: it is reported as degraded, never resent as replaced text.
                body, usable = store.get(reference) if store is not None else (None, False)
                if usable and isinstance(body, dict):
                    undelivered.append(body)
                else:
                    unverified_reports += 1
            callback_reference = data.get("result_report_record")
            callback_body = data.get("result_report")
            callback_unverified = False
            if callback_reference is not None:
                callback_body, verified = (
                    store.get(callback_reference) if store is not None else (None, False)
                )
                callback_unverified = not verified or not isinstance(callback_body, dict)
                if callback_unverified:
                    callback_body = None
            result_reference = data.get("result_record")
            result = None
            if (store is not None and data["done"] and data.get("terminal_status") == "succeeded"
                    and callback_reference is not None and not callback_unverified):
                result = store.verified_summary(path.parent.name, result_reference, callback_body)
            result_usable = result is not None
            if not result_usable and store is not None:
                result, result_usable = store.get(result_reference)
            if not result_usable and isinstance(data.get("result"), dict):
                # Migrate legacy inline bodies without replacing a full record with a summary.
                result = data["result"]
                result_reference = None
            delivery_error = data.get("delivery_error")
            if callback_unverified:
                delivery_error = "result callback record missing or digest mismatch"
            elif data.get("result_record") is not None and not result_usable:
                delivery_error = "result record missing or digest mismatch"
            elif unverified_reports:
                delivery_error = f"{unverified_reports} queued report record(s) unverified"
            run = _Run(
                run_id=path.parent.name,
                route=self._runtime_key({}, data["session_id"]) if self._per_session else (),
                task_id=data["task_id"],
                instruction=data["instruction"],
                session_id=data["session_id"],
                history_import=bool(data.get("history_import", False)),
                history_only=data.get("history_only") is True,
                history_snapshot=data.get("history_snapshot", False),
                confirmed_snapshot_id=data.get("confirmed_snapshot_id"),
                history_seed_run_id=data.get("history_seed_run_id"),
                request_id=data["request_id"],
                callback_url=data["callback_url"],
                event_url=data["event_url"],
                request_digest=data.get("request_digest", ""),
                evaluation_id=data["evaluation_id"],
                case_id=data["case_id"],
                run_user=data["run_user"],
                trace_user_id=data.get("trace_user_id", ""),
                trace_user_id_source=data.get("trace_user_id_source", ""),
                trigger_kind=data.get("trigger_kind") or (
                    "evaluation" if data["evaluation_id"] or data["case_id"]
                    else "debug-replay" if data.get("history_import") else "sdk"
                ),
                cwd=data.get("cwd", ""),
                agent_preset=data.get("agent_preset", ""),
                model=data.get("model", ""),
                monitor_metadata=data.get("monitor_metadata", {}),
                monitor_owner=data.get("monitor_owner", "python"),
                last_root_dispatch=data.get("last_root_dispatch"),
                benchmark=data.get("benchmark", ""),
                dataset_version=data.get("dataset_version", ""),
                dataset_sha256=data.get("dataset_sha256", ""),
                question_type=data.get("question_type", "unknown"),
                exec_endpoint=data.get("exec_endpoint", ""),
                reported=data["reported"],
                undelivered=undelivered,
                reports_closed=data["reports_closed"],
                event_delivery=data["event_delivery"],
                monitor_state=data.get("monitor_state", "idle"),
                monitor_accepted_through=data.get("monitor_accepted_through", 0),
                monitor_stored_through=data.get("monitor_stored_through", 0),
                monitor_trace_id=data.get("monitor_trace_id"),
                result_delivery="failed" if callback_unverified else data["result_delivery"],
                result_report=callback_body,
                result_report_record=callback_reference,
                result=result if isinstance(result, dict) else data["result"],
                result_record=result_reference,
                records=data.get("records") or {},
                error=data["error"],
                delivery_error=delivery_error,
                release_state=data.get("release_state", "not_required"),
                release_error=data.get("release_error"),
                cancel_state=data["cancel_state"],
                terminal_status=data.get("terminal_status"),
                stage=data.get("stage", "accepted"),
                lifecycle=data.get("lifecycle", "finished" if data["done"] else "accepted"),
                replay_id=data.get("replay_id", ""),
                replay_record=data.get("replay_record"),
                history_reuse_record=data.get("history_reuse_record"),
                history_timeline_sha256=data.get("history_timeline_sha256", ""),
                replay_options={key: data[key] for key in self._replay_limits() if key in data},
            )
            if archived is not None:
                run.done.set()
                run.worker_done.set()
                return run
            for decision in data.get("request_views") or []:
                # Older states have no record; the outbox body still carries
                # whatever its first attempt sent, which the sender reuses.
                if not isinstance(decision, dict):
                    continue
                session_id = decision.get("source_session_id")
                dispatch = decision.get("dispatch_seq")
                if not isinstance(session_id, str) or type(dispatch) is not int:
                    continue
                key = (session_id, dispatch)
                view_file = decision.get("view_file")
                if isinstance(view_file, str) and view_file and "/" not in view_file:
                    run.view_files[key] = path.parent / "request-views" / view_file
                    run.request_views[key] = None
                else:
                    # Legacy inline body: adopt it as the immutable file so the
                    # next state write drops the inline copy.
                    view = decision.get("view")
                    if isinstance(view, dict):
                        self._remember_view(run, key, view)
                    else:
                        run.request_views[key] = None
            if isinstance(run.result_report, dict) and run.result_delivery != "delivered":
                # A report persisted before callbacks stopped repeating the
                # event history is still oversized; compact the outbound copy.
                run.result_report["result"] = self._callback_result(
                    run.result_report.get("result")
                )
            if not data["done"]:
                # A run that stopped before its turn ended may still be resumed
                # from its recorded stage. A stage recorded after the query was
                # sent is never resent: whether it ran is unknown, so the run
                # keeps its identity and evidence and states that failure.
                if data.get("lifecycle") in ("replay-pending", "query-pending"):
                    run.lifecycle = data["lifecycle"]
                elif data.get("lifecycle") == "query-sent":
                    run.error = (
                        "query may have been sent before the service restarted; not resent"
                    )
                    run.terminal_status = "failed"
                elif data.get("lifecycle") == "replay-resumed":
                    # The replay may already have run; sending it again would
                    # replay the same case twice under the original identity.
                    run.error = (
                        "replay was already resumed before the service restarted; "
                        "not resent"
                    )
                    run.terminal_status = "failed"
                else:
                    run.error = (
                        "execution state unknown after service restart; task was not rerun"
                    )
                    run.terminal_status = "failed"
            elif (
                run.terminal_status is not None
                and run.cancel_state not in ("cancelling", "cancelled")
                and isinstance(run.result, dict)
            ):
                # A state written before the outcome followed the turn's own
                # reason may claim the wrong status, and an earlier build may
                # have corrected the run without its queued drafts. Re-read the
                # persisted result; the evidence stays exactly as recorded.
                settled, reason_error = _status_for_finish(
                    run.result, self._max_tokens_as_success,
                    run if run.result_delivery != "delivered" else None,
                )
                if settled != "succeeded":
                    run.terminal_status = settled
                    run.error = run.error or reason_error
                    _rewrite_pending_outcome(run, settled)
            run.done.set()
            if run.lifecycle in ("replay-pending", "query-pending") and run.terminal_status is None:
                # The interrupted run keeps its own outcome pending; its worker
                # resumes the same Session and replay instead of ending failed.
                run.done.clear()
                resumed.append(run)
            else:
                run.worker_done.set()
            run.undelivered_sizes = [self._report_bytes(item) for item in run.undelivered]
            run.undelivered_bytes = sum(run.undelivered_sizes)
            self._outbox_bytes += run.undelivered_bytes
            self._runs[run.run_id] = run
            if run.request_id:
                self._requests[run.request_id] = run.run_id
                self._request_digests[run.request_id] = run.request_digest
            needs_receipt = (
                run.monitor_owner == "python" and run.reports_closed
                and run.monitor_state != "closed"
                and run.reported > 0 and run.monitor_accepted_through == run.reported
            )
            if self._event_callback is not None and (run.undelivered or needs_receipt):
                run.event_sender = threading.Thread(
                    target=self._send_events,
                    args=(run,),
                    name=f"events-{run.run_id}",
                    daemon=True,
                )
                run.event_sender.start()
            if (
                run.result_report is not None
                and run.result_delivery != "delivered"
                and self._result_callback is not None
            ):
                run.result_sender = threading.Thread(
                    target=self._send_result,
                    args=(run,),
                    name=f"result-{run.run_id}",
                    daemon=True,
                )
                run.result_sender.start()
            if run.terminal_status is not None:
                self._report_run_end(run, run.terminal_status)
                self._report_result(run, run.terminal_status)
            self._persist_run(run)
        self._resume_sessions(resumed)
        return None

    def _resume_sessions(self, resumed: list[_Run]) -> None:
        """Resume independent Sessions together without overlapping work on the same Session."""
        if not resumed:
            return
        sessions: dict[tuple[tuple[str, ...], str], list[_Run]] = {}
        width = self._replay_limits()["case_concurrency"]
        for run in resumed:
            sessions.setdefault((run.route, run.session_id), []).append(run)
            requested = run.replay_options.get("case_concurrency")
            # Keep legacy and unvalidated history replays serial. Query-only recovery never reloads the history body.
            if run.lifecycle != "query-pending" or type(requested) is not int or requested < 1:
                width = 1
            else:
                width = min(width, requested)
        pending = deque(sessions.values())

        def resume_next() -> None:
            while True:
                with self._session_activity:
                    if not self._accepting_runs or not pending:
                        return
                    group = pending.popleft()
                for item in group:
                    with self._session_activity:
                        if not self._accepting_runs:
                            return
                    try:
                        self._resume_run(item, route=None if not item.route else {
                            "model": item.route[1], "base_url": item.route[2], "api_key": item.route[3],
                        } if len(item.route) >= 4 else {})
                    finally:
                        item.worker_done.set()

        # The existing recovery thread owns the workers and joins them before reporting recovery complete.
        workers: list[threading.Thread] = []
        try:
            for index in range(1, min(width, len(sessions))):
                worker = threading.Thread(target=resume_next, name=f"dsh-query-recovery-{index}", daemon=True)
                try:
                    worker.start()
                except RuntimeError:
                    # Already started workers and the caller still own the remaining groups.
                    break
                workers.append(worker)
            resume_next()
        finally:
            for worker in workers:
                worker.join()

    @contextmanager
    def web_owner(self, session_id: str):
        """Pin the same worker used by the SDK for a trusted browser operation."""
        if not self._web or not isinstance(session_id, str) or not session_id.strip():
            raise ValueError("a Web root Session is required")
        key = self._runtime_key({}, session_id)
        with self._session_activity:
            if not self._accepting_runs:
                raise _InputCapacityUnavailable("run intake is closed")
            owners = self._owners_locked()
            if key not in owners and len(owners) >= self._max_runtimes:
                raise _InputCapacityUnavailable("no idle runtime slot available")
            self._web_leases[key] = self._web_leases.get(key, 0) + 1
        try:
            yield self._ensure_started({}, session_id)
        finally:
            with self._session_activity:
                self._web_leases[key] -= 1
                if not self._web_leases[key]:
                    del self._web_leases[key]
                self._session_activity.notify_all()

    def _owners_locked(self) -> set[tuple[str, ...]]:
        return set(self._web_leases) | {
            route for route, _ in self._active_session_runs.keys() | self._releasing_sessions
        }

    def _reserve_web_root(self, harness: Any, run: _Run) -> None:
        if self._web:
            harness.client.request("embedded/reserve-root", {"sessionId": run.session_id},
                                   response_model=_JsonObjectResponse)

    def _runtime_key(self, route: dict[str, str], session_id: str) -> tuple[str, ...]:
        key = _route_key(self._config_for(route))
        return (*key, session_id) if self._per_session and session_id else key

    def _ensure_started(self, route: dict[str, str], session_id: str = "") -> Any:
        """Reserve a process before starting it. Only its own callers wait for startup."""
        config = self._config_for(route)
        key = self._runtime_key(route, session_id)
        if self._web:
            config = replace(
                config, dsh_home=os.environ.get("DSH_WEB_HOME") or config.dsh_home,
                env={**config.env, "DSH_WEB_ROOT_SESSION": session_id},
            )
        if self._per_session and self._monitor_root:
            # Recovery scans an entire delivery index. Never let another process
            # claim an active Session's outbox, even during capability discovery.
            owner = hashlib.sha256(session_id.encode()).hexdigest() if session_id else "probe"
            config = replace(config, env={
                **config.env,
                "DSH_NATIVE_MONITOR_OUTBOX_ROOT": str(Path(self._monitor_root) / owner),
            })
        now = time.monotonic()
        with self._start_lock:
            if not self._accepting_runs:
                raise _InputCapacityUnavailable("run intake is closed")
            if self._per_session and not session_id:
                # Capability queries do not own a Session or need a 33rd process.
                for candidate in self._harnesses.values():
                    if (candidate.route[:4] == key and not candidate.starting
                            and getattr(candidate.harness, "is_alive", True)):
                        return candidate.harness
            usage = self._harnesses.get(key)
            if usage is not None and not usage.starting:
                pid = getattr(usage.harness, "pid", _PID_UNKNOWN)
                transport_alive = getattr(usage.harness, "is_alive", _PID_UNKNOWN)
                if (
                    (pid is not _PID_UNKNOWN and pid is None)
                    or transport_alive is False
                ):
                    # A retained handle is not a live runtime. Close only the
                    # unavailable instance; in-flight runs keep their own
                    # reference and settle once with their original error.
                    self._harnesses.pop(key, None)
                    self._close_runtime(usage)
                    usage = None
            if usage is None:
                self._retire_route_for_capacity_locked(now)
                usage = _RuntimeUsage(
                    route=key,
                    harness=self._factory(config),
                    started_at=now,
                    last_used_at=now,
                )
                self._harnesses[key] = usage
            usage.last_used_at = now
            if not self._per_session or not session_id:
                return self._launch(usage)
        # A slow initialize on one root must not block a sibling's cancellation.
        with usage.launch:
            if not self._accepting_runs:
                raise _InputCapacityUnavailable("run intake is closed")
            return self._launch(usage)

    def _launch(self, usage: _RuntimeUsage) -> Any:
        try:
            usage.harness.start()
            if self._release_sessions_after_run:
                capabilities = getattr(usage.harness, "capabilities", None)
                if SESSION_RELEASE_CAPABILITY not in (capabilities or []):
                    raise RuntimeError(
                        "DSH_RELEASE_SESSION_AFTER_RUN is enabled but the runtime "
                        "does not advertise session-release/v1; durable session "
                        "resume is unavailable"
                    )
            return usage.harness
        finally:
            usage.starting = False

    def _stop_owner(self, run: _Run, harness: Any) -> None:
        """Fence an unconfirmed request before publishing failure. Never stop a replacement."""
        with self._start_lock:
            usage = self._harnesses.get(run.route)
            if usage is None or usage.harness is not harness:
                return
            usage.starting = True  # reserve the slot until the process has exited
        with usage.launch:
            self._close_runtime(usage)
        with self._start_lock:
            if self._harnesses.get(run.route) is usage:
                self._harnesses.pop(run.route)

    def _prompt_failure(self, run: _Run, harness: Any, error: _PromptReceiptTimeout) -> str:
        if not self._per_session:
            return f"TimeoutError: {error}"
        with self._lock:
            self._prompt_timeouts += 1
            self._consecutive_prompt_timeouts += 1
        self._stop_owner(run, harness)
        return f"TimeoutError: {error}; prompt delivery unconfirmed; not resent"

    def _retire_route_for_capacity_locked(self, now: float) -> None:
        """Free a runtime slot before a new route starts.

        Only the legacy shared-route policy may exceed the ceiling. Dedicated
        Sessions must wait at admission, never evict an active owner.
        """
        if len(self._harnesses) < self._max_runtimes:
            return
        idle = [
            (usage.last_used_at, key)
            for key, usage in self._harnesses.items()
            if not usage.starting and not self._route_is_busy(key)
        ]
        if not idle:
            if self._per_session:
                raise _InputCapacityUnavailable("no idle runtime slot available")
            return
        _last_used, key = min(idle)
        usage = self._harnesses.pop(key)
        self._close_runtime(usage)

    def _route_session_count_locked(self, route: tuple[str, ...]) -> int:
        return sum(
            1 for (session_route, _session_id), count in self._active_session_runs.items()
            if session_route == route and count > 0
        )

    def _route_is_busy(self, key: tuple[str, ...]) -> bool:
        """Whether any run this service accepted is still assigned to the route."""
        with self._lock:
            if self._per_session and len(key) == 5:
                owner = (key, key[-1])
                if key in self._web_leases or owner in self._active_session_runs or owner in self._releasing_sessions:
                    return True
            return any(
                not run.done.is_set() and run.route == key
                for run in self._runs.values()
            )

    def _close_runtime(self, usage: _RuntimeUsage) -> None:
        """Stop one route's runtime, naming the process if closing fails.

        Only the handle this service saved is touched: a broad process match
        could stop another route's runtime or an unrelated process.
        """
        if self._per_session:
            # Never let a late status query restart a retired process.
            with self._lock:
                for run in self._runs.values():
                    if run.view_source is usage.harness:
                        run.view_source = None
        close = getattr(usage.harness, "close", None)
        if close is None:
            return
        try:
            close()
        except Exception as error:  # noqa: BLE001 - one route must not block the rest
            print(
                f"dsh-service: closing runtime for route {usage.route[:2]} failed: {error}",
                flush=True,
            )

    def retire_idle_runtimes(self, now: float | None = None) -> list[tuple[str, ...]]:
        """Retire routes whose runtime has served nothing for the idle window.

        A runtime waiting for its next run is idle, not stuck: this decides only
        whether the process is worth keeping, and it never touches a route an
        accepted run is still assigned to.
        """
        if self._idle_runtime_seconds <= 0:
            return []
        moment = time.monotonic() if now is None else now
        retired: list[tuple[str, ...]] = []
        with self._start_lock:
            for key, usage in list(self._harnesses.items()):
                if moment - usage.last_used_at < self._idle_runtime_seconds:
                    continue
                if usage.starting or self._route_is_busy(key):
                    continue
                self._harnesses.pop(key)
                self._close_runtime(usage)
                retired.append(key)
        return retired

    def runtime_states(self) -> list[dict[str, Any]]:
        """Report each route's runtime process and whether it is in use.

        Matches the shape a health check needs: an idle runtime is a normal
        process, a route with no live pid is one that failed to stay up, and a
        count above the ceiling says the deployment is holding more runtimes
        than ``DSH_MAX_RUNTIMES`` allows.
        """
        with self._start_lock:
            usages = list(self._harnesses.values())
        states: list[dict[str, Any]] = []
        for usage in usages:
            pid = getattr(usage.harness, "pid", None)
            transport_alive = getattr(usage.harness, "is_alive", _PID_UNKNOWN)
            alive = isinstance(pid, int) and transport_alive is not False
            states.append(
                {
                    "route": {"provider": usage.route[0], "model": usage.route[1]},
                    "pid": pid,
                    **({"starting": usage.starting} if self._per_session else {}),
                    "alive": alive,
                    "busy": self._route_is_busy(usage.route),
                    "uptime_seconds": round(time.monotonic() - usage.started_at, 3),
                    "idle_seconds": round(time.monotonic() - usage.last_used_at, 3),
                }
            )
        return states

    def _config_for(self, route: dict[str, str]) -> DeepSeekHarnessConfig:
        """The deployment's configuration with the run's own route applied."""
        if not route:
            return self._config
        return replace(
            self._config,
            **{
                "model": route.get("model", self._config.model),
                "base_url": route.get("base_url", self._config.base_url),
                "api_key": route.get("api_key", self._config.api_key),
                "env": {**self._config.env, **_route_env(route)},
            },
        )

    def close(self) -> None:
        """Stop every harness this service started.

        One service can now hold a harness per model route, each owning its own
        runtime subprocess. Leaving them to process exit leaks a runtime per
        route for as long as the service lives, so shutdown closes them all.
        """
        with self._session_activity:
            self._accepting_runs = False
            self._session_activity.notify_all()
        # Let the recovery pass finish before shutdown: it writes run state, and
        # a half-written record would be recovered as damaged on the next start.
        self._await_recovery(timeout=30.0)
        with self._start_lock:
            usages, self._harnesses = list(self._harnesses.values()), {}
        for usage in usages:
            with usage.launch:
                self._close_runtime(usage)
        with self._lock:
            runs = list(self._runs.values())
        for run in runs:
            if run.worker is not None and run.worker is not threading.current_thread():
                run.worker.join(timeout=self._result_timeout + 1)
        self._shutdown.set()
        with self._outbox_condition:
            self._outbox_condition.notify_all()
        for run in runs:
            with run.delivery_condition:
                run.delivery_condition.notify_all()
        for run in runs:
            for sender in (run.event_sender, run.result_sender):
                if sender is not None and sender is not threading.current_thread():
                    sender.join(
                        timeout=max(self._event_timeout, self._result_timeout) + 1
                    )

    def _reserve_reading_run(self, request_bytes: int) -> None:
        with self._lock:
            if not self._accepting_runs or self._reading_run_bytes + request_bytes > self._max_reading_run_bytes:
                raise _InputCapacityUnavailable("run request intake is temporarily full")
            self._reading_run_bytes += request_bytes

    def _release_reading_run(self, request_bytes: int) -> None:
        with self._lock:
            self._reading_run_bytes -= request_bytes

    @staticmethod
    def _supports_timeline(harness: Any) -> bool:
        return "history-timeline-v1" in (getattr(harness, "capabilities", None) or ())

    def timeline_available(self, route: dict[str, str]) -> bool:
        """Check the deployed route, not just the HTTP service's own configuration."""
        if not self._timeline_enabled or self._run_store is None or self._shutdown.is_set():
            return False
        try:
            return self._supports_timeline(self._ensure_started(route))
        except (OSError, RuntimeError, ValueError, TimeoutError):
            return False

    @staticmethod
    def _supports_replay_concurrency(harness: Any) -> bool:
        features = getattr(harness, "capabilities", None) or ()
        return _REPLAY_CONCURRENCY_CAPABILITY in features and "native-history/open-v1" not in features

    def replay_concurrency_available(self, route: dict[str, str]) -> bool:
        """Require a durable request and the selected runtime's actual debug replay support."""
        if self._run_store is None or self._shutdown.is_set():
            return False
        try:
            return self._supports_replay_concurrency(self._ensure_started(route))
        except (OSError, RuntimeError, ValueError, TimeoutError):
            return False

    def _supports_history_seed(self, harness: Any) -> bool:
        features = getattr(harness, "capabilities", None) or ()
        return (
            self._run_store is not None and not self._shutdown.is_set()
            and self._supports_replay_concurrency(harness)
            and _HISTORY_SEED_CAPABILITY in features and _HISTORY_REUSE_CAPABILITY in features
        )

    def _replay_limits(self) -> dict[str, int]:
        # The pipeline owns per-evaluation scheduling; this service only caps the request.
        return {
            "case_concurrency": min(32, self._max_runtimes) if self._per_session else min(
                self._max_runtimes, self._max_sessions_per_runtime, 32,
            ),
            "history_replay_concurrency": self._max_history_replay_concurrency,
        }

    def _replay_options(self, task: dict[str, Any]) -> dict[str, int]:
        limits = self._replay_limits()
        if not limits.keys() & task.keys():
            return {}
        options = {}
        for key, cap in limits.items():
            value = task.get(key)
            if type(value) is not int or not 1 <= value <= cap:
                raise ValueError(f"task.{key} must be an integer from 1 to {cap}; supply both concurrency settings")
            options[key] = value
        return options

    @staticmethod
    def _timeline_digest(timeline: Any, history: Any) -> str:
        if (not history or not isinstance(history, list) or not isinstance(timeline, dict)
                or type(timeline.get("version")) is not int or timeline["version"] != 1
                or timeline.get("basis") != "session"
                or type(timeline.get("messageCount")) is not int or timeline["messageCount"] != len(history)
                or not isinstance(timeline.get("segments"), list) or not timeline["segments"]):
            raise ValueError("task.history_timeline must describe nonempty task.history_messages")

        def digest(value: Any) -> str:
            return hashlib.sha256(json.dumps(
                value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False,
            ).encode()).hexdigest()

        expected = digest({k: v for k, v in timeline.items() if k != "sha256"})
        if timeline.get("sha256") != expected or timeline.get("historySha256") != digest(history):
            raise ValueError("task.history_timeline digest mismatch")
        return expected

    def _history_seed(self, run: _Run, reuse: Any) -> _Run:
        """Check the source and its scope before opening its private replay record."""
        with self._lock:
            seed = self._runs.get(run.history_seed_run_id or "")
        if (seed is None or not seed.history_only or not seed.done.is_set()
                or seed.terminal_status != "succeeded" or not seed.result or not seed.replay_record
                or seed.session_id == run.session_id or seed.request_id == run.request_id
                or not seed.evaluation_id or not seed.run_user or not seed.dataset_sha256
                or any(getattr(seed, key) != getattr(run, key) for key in (
                    "evaluation_id", "run_user", "benchmark", "dataset_version", "dataset_sha256",
                    "model", "cwd", "agent_preset", "trace_user_id_source",
                ))
                or (seed.trace_user_id_source == "explicit" and seed.trace_user_id != run.trace_user_id)
                or (seed.trace_user_id_source == "account-hour"
                    and seed.trace_user_id.rpartition("-")[0] != run.trace_user_id.rpartition("-")[0])):
            raise ValueError("history seed is not a successful source in this evaluation and user scope")
        if seed.history_snapshot is not run.history_snapshot:
            raise ValueError("history snapshot mode must match the source")
        if run.history_snapshot:
            source = _check_snapshot_scope(seed.benchmark, seed.case_id, source=True)
            if source != _check_snapshot_scope(run.benchmark, run.case_id, source=False):
                raise ValueError("history snapshot belongs to a different conversation")
        receipt = seed.result.get("history_receipt")
        if (not isinstance(receipt, dict) or not isinstance(reuse, dict)
                or type(reuse.get("source_through_seq")) is not int or reuse != {
                    "source_session_id": seed.session_id, "source_replay_id": seed.request_id,
                    "source_through_seq": receipt.get("receiptSeq"),
                }):
            raise ValueError("history seed reference does not match the original receipt")
        return seed

    def _read_seed(self, seed: _Run) -> tuple[list, dict | None]:
        # Read only after Session admission. Each branch persists a reference, never another full copy.
        store = self._record_store(seed.run_id)
        saved, usable = store.get(seed.replay_record) if store is not None else (None, False)
        if not usable:
            raise ValueError("history seed replay record is missing or corrupt")
        timeline = None
        if seed.history_timeline_sha256 and isinstance(saved, dict):
            saved, timeline = saved.get("history"), saved.get("timeline")
            if self._timeline_digest(timeline, saved) != seed.history_timeline_sha256:
                raise ValueError("history seed timeline does not match")
        if not isinstance(saved, list) or not saved or seed.result is None:
            raise ValueError("history seed contains no history")
        _validate_history_receipt(seed, seed.result.get("history_receipt"), len(saved))
        return saved, timeline

    def _execute_task(self, run: _Run, harness: Any, deliver: dict[str, Any]) -> dict[str, Any]:
        """A history-only run stops at the durable native replay receipt, including on recovery."""
        if type(run.history_snapshot) is not bool or (run.confirmed_snapshot_id is not None and not run.history_snapshot):
            raise ValueError("invalid stored history_snapshot mode")
        if run.history_snapshot:
            _check_snapshot_scope(run.benchmark, run.case_id, source=run.history_only)
            if not run.history_only and not run.history_seed_run_id:
                raise ValueError("history snapshot requires a verified seed")
            if _HISTORY_SNAPSHOT_CAPABILITY not in harness.capabilities:
                raise RuntimeError("runtime lacks history-snapshot-v1")
        if run.history_only:
            if run.history_snapshot:
                deliver["history_snapshot"] = True
            if not self._supports_history_seed(harness) or not run.replay_record:
                raise RuntimeError("history seed requires durable replay storage and history-seed-v1")
            if run.instruction or not deliver.get("history_messages") or "history_reuse" in deliver:
                raise ValueError("history seed must contain only the original history")
            deliver.pop("after_history_replay", None)
            deliver.pop("before_deliver")()
            receipt = harness.client.debug_session_replay_history(**deliver)
            _validate_history_receipt(run, receipt, len(deliver["history_messages"]))
            return {"session_id": run.session_id, "finish_reason": "completed", "history_receipt": receipt}
        snapshot_id = None
        if run.history_seed_run_id and ("history_messages" in deliver or run.history_snapshot):
            if not self._supports_history_seed(harness) or not run.history_reuse_record:
                raise RuntimeError("cannot fork history without a persistent source reference")
            if "history_messages" in deliver:
                seed = self._history_seed(run, deliver.get("history_reuse"))
                history, timeline = self._read_seed(seed)
                deliver["history_messages"] = history
                if timeline is not None:
                    deliver["history_timeline"] = timeline
                if run.history_snapshot:
                    snapshot_id = _snapshot_id(seed.result["history_receipt"])
                    deliver["after_history_replay"] = lambda: self._record_query_delivery(run, snapshot_id)
            else:
                # A query-pending restart must not repeat the replay. Verify the original binding again.
                store = self._record_store(run.run_id)
                saved, usable = store.get(run.history_reuse_record) if store else (None, False)
                if not usable:
                    raise ValueError("history snapshot reference is missing or corrupt")
                seed = self._history_seed(run, saved)
                snapshot_id = _snapshot_id(seed.result["history_receipt"])
                if run.confirmed_snapshot_id != snapshot_id:
                    raise ValueError("history snapshot binding changed before query recovery")
        if snapshot_id is not None:
            deliver["history_snapshot_id"] = snapshot_id
        result = harness.run(run.instruction, **deliver)
        if snapshot_id is not None and run.confirmed_snapshot_id != snapshot_id:
            raise ValueError("history snapshot not confirmed before the query")
        return {
            **({"history_snapshot_id": snapshot_id} if snapshot_id is not None else {}),
            "final_response": result.final_response,
            "finish_reason": result.finish_reason,
            "session_id": result.session_id,
            "events": result.events,
            "notifications": [{"method": n.method, "payload": n.payload} for n in result.notifications],
        }

    def start_run(self, task: dict[str, Any], *, request_bytes: int = 0) -> str:
        """Accept an immutable request identity and execute it once in its own Session."""
        history_only = task.get("history_only", False)
        if type(history_only) is not bool:
            raise ValueError("task.history_only must be a boolean")
        seed_id = task.get("history_seed_run_id")
        history_snapshot = task.get("history_snapshot", False)
        if type(history_snapshot) is not bool:
            raise ValueError("task.history_snapshot must be a boolean")
        if history_snapshot:
            if not (history_only or seed_id) or not isinstance(task.get("case_id"), str):
                raise ValueError("history_snapshot requires a seed or a verified branch")
            _check_snapshot_scope(task.get("benchmark", ""), task["case_id"], source=history_only)
        if "history_seed_run_id" in task:
            if (not isinstance(seed_id, str) or not seed_id or history_only
                    or "history_messages" in task or "history_timeline" in task
                    or not isinstance(task.get("history_reuse"), dict) or "current_user_query" not in task
                    or not task.get("session_id") or not task.get("request_id")):
                raise ValueError("history_seed_run_id requires a query and a reference without supplied history")
        if history_only or seed_id:
            if task.get("llm") is not None:
                raise ValueError("history seeds and their branches must use the deployment route")
            for key in ("evaluation_id", "case_id", "dataset_sha256", "run_user", "session_id", "request_id"):
                if not isinstance(task.get(key), str) or not task[key].strip():
                    raise ValueError(f"history seed tasks require task.{key}")
        if history_only:
            if (not task.get("history_messages") or "current_user_query" in task
                    or "history_reuse" in task or "exec_endpoint" in task):
                raise ValueError("task.history_only requires history without a query, reuse or tool endpoint")
        instruction = task.get("instruction")
        messages = task.get("messages")
        history = None
        if "history_messages" in task or "current_user_query" in task:
            if "instruction" in task or "messages" in task:
                raise ValueError(
                    "a two-phase task cannot also carry instruction or messages"
                )
            history = [] if seed_id else task.get("history_messages")
            instruction = task.get("current_user_query")
            if not isinstance(history, list):
                raise ValueError("task.history_messages must be a role/content list")
            for message in history:
                if (not isinstance(message, dict) or set(message) != {"role", "content"}
                    or not isinstance(message["role"], str)
                    or message["role"] not in {"user", "assistant"}
                    or not isinstance(message["content"], (str, list))):
                    raise ValueError(
                        "task.history_messages must contain only user/assistant roles "
                        "and text or durable content blocks"
                    )
            if history_only:
                # The trace has no question. The worker never calls run() for this kind.
                instruction = ""
            elif not isinstance(instruction, str) or not instruction.strip():
                raise ValueError("task.current_user_query must be a nonempty string")
        elif messages is not None:
            raise ValueError(
                "task.messages is unsupported; use history_messages and current_user_query"
            )
        elif not isinstance(instruction, str) or not instruction:
            raise ValueError("task.instruction must be a nonempty string")
        replay_options = self._replay_options(task)
        history_reuse = task.get("history_reuse")
        if history_reuse is not None:
            if history is None:
                raise ValueError("task.history_reuse requires history_messages")
            if (not isinstance(history_reuse, dict)
                    or set(history_reuse) not in (
                        {"source_session_id", "source_replay_id", "source_events"},
                        {"source_session_id", "source_replay_id", "source_through_seq"},
                    )):
                raise ValueError("task.history_reuse requires independent identities and a source reference")
            if (not isinstance(history_reuse["source_session_id"], str)
                    or not history_reuse["source_session_id"]
                    or history_reuse["source_session_id"] == task.get("session_id")
                    or not isinstance(history_reuse["source_replay_id"], str)
                    or not history_reuse["source_replay_id"]):
                raise ValueError("task.history_reuse requires independent identities")
            source_events = history_reuse.get("source_events")
            if source_events is not None and (
                    not isinstance(source_events, list) or len(source_events) < 2
                    or not all(isinstance(event, dict) for event in source_events)):
                raise ValueError("task.history_reuse source_events must be a native prefix")
            source_through_seq = history_reuse.get("source_through_seq")
            if source_through_seq is not None and (
                    type(source_through_seq) is not int or source_through_seq < 0):
                raise ValueError("task.history_reuse source_through_seq must be a nonnegative integer")
        if replay_options and not history:
            raise ValueError("task.history_replay_concurrency requires nonempty history_messages")
        timeline = task.get("history_timeline")
        timeline_digest = self._timeline_digest(timeline, history) if "history_timeline" in task else ""
        requested_session = task.get("session_id")
        if requested_session is not None and (
            not isinstance(requested_session, str) or not requested_session
        ):
            raise ValueError("task.session_id must be a nonempty string")
        request_id = task.get("request_id", "")
        if not isinstance(request_id, str) or (
            request_id and (not request_id.strip() or len(request_id) > 256)
        ):
            raise ValueError(
                "task.request_id must be a nonempty string of at most 256 characters"
            )
        evaluation_id = task.get("evaluation_id", "")
        case_id = task.get("case_id", "")
        if (
            not isinstance(evaluation_id, str)
            or not isinstance(case_id, str)
            or bool(evaluation_id) != bool(case_id)
            or (evaluation_id and (not evaluation_id.strip() or not case_id.strip()))
        ):
            raise ValueError("task.evaluation_id and task.case_id must both be nonempty strings or both be absent or empty")
        trace_user_id = task.get("trace_user_id")
        if "trace_user_id" in task and (
            not isinstance(trace_user_id, str)
            or not trace_user_id.strip()
            or len(trace_user_id) > 256
            or any(ord(character) < 32 or ord(character) == 127 for character in trace_user_id)
        ):
            raise ValueError(
                "task.trace_user_id must be a nonempty string of at most 256 characters without control characters"
            )
        trace_user_id_source = "explicit" if trace_user_id is not None else ""
        if trace_user_id is None:
            account_user_id = (
                self._config.current_user_id
                or os.environ.get("DSH_CURRENT_USER_ID", "").strip()
                or None
            )
            hour = datetime.now(UTC).strftime("%Y%m%d%H")
            trace_user_id = f"{account_user_id}-{hour}" if account_user_id else hour
            trace_user_id_source = "account-hour" if account_user_id else "hour-only"
        cwd = task.get("cwd", "")
        if not isinstance(cwd, str) or (cwd and not cwd.startswith("/")):
            raise ValueError("task.cwd must be an absolute task path")
        agent_preset = task.get("agent_preset", "")
        if not isinstance(agent_preset, str):
            raise ValueError("task.agent_preset must be a string")
        metadata = task.get("metadata") or {}
        if not isinstance(metadata, dict):
            raise ValueError("task.metadata must be an object")
        digest = hashlib.sha256(
            json.dumps(task, sort_keys=True, allow_nan=False).encode()
        ).hexdigest()
        route = _route_from_task(task)
        callback_url = _callback_url_from_task(task)
        is_trace = self._trace_policy is not None and self._trace_policy.allows(
            task=task, instruction=instruction, history=history,
            requested_session=requested_session,
        )
        if task.get("benchmark") == "terminalbench-trace" and not is_trace:
            raise ValueError("TerminalBench trace task is not approved by the deployment")
        event_url = "" if is_trace else _event_url_from_task(task) or self._default_event_url
        exec_endpoint = _exec_endpoint_from_task(task)
        if self._web and not is_trace:
            approved = any(policy.allows(
                task=task, exec_endpoint=exec_endpoint, callback_url=callback_url,
                instruction=instruction, history=history, request_id=request_id,
                evaluation_id=evaluation_id, requested_session=requested_session,
            ) for policy in self._attached_policies)
            if not approved:
                if (task.get("llm") is not None or exec_endpoint or (cwd and cwd != self._config.cwd)
                        or (agent_preset and agent_preset != self._attached_preset)):
                    raise ValueError("Web runtime does not allow task route, workspace, preset or execution overrides")
                cwd = self._config.cwd or ""
                agent_preset = self._attached_preset
        for callback, url in (
            (self._trace_result_callback if is_trace else self._result_callback, callback_url),
            (self._event_callback, event_url),
        ):
            if url and isinstance(callback, _HttpSink):
                callback.validate_target(url)
        run_id = uuid.uuid4().hex
        run = _Run(
            run_id=run_id,
            task_id=str(task.get("task_id") or ""),
            instruction=instruction,
            session_id=requested_session or f"session-{run_id}",
            history_import=bool(history or seed_id),
            history_only=history_only,
            history_snapshot=history_snapshot,
            history_seed_run_id=seed_id,
            history_timeline_sha256=timeline_digest,
            history_reuse=history_reuse,
            replay_options=replay_options,
            route=self._runtime_key(route, requested_session or f"session-{run_id}"),
            callback_url=callback_url,
            request_id=request_id,
            request_digest=digest,
            cwd=cwd,
            agent_preset=agent_preset,
            evaluation_id=evaluation_id,
            event_url=event_url,
            case_id=case_id,
            run_user=str(task.get("run_user") or ""),
            trace_user_id=trace_user_id or "",
            trace_user_id_source=trace_user_id_source,
            trigger_kind=_trigger_kind_from_task(task, history),
            model=self._config_for(route).model,
            monitor_metadata=self._monitor_metadata,
            benchmark=str(task.get("benchmark") or ""),
            execution_mode="terminalbench-trace" if is_trace else "evaluation",
            dataset_version=str(task.get("dataset_version") or ""),
            dataset_sha256=str(task.get("dataset_sha256") or ""),
            question_type=str(metadata.get("category") or "unknown"),
            exec_endpoint=exec_endpoint,
            release_state="pending" if self._release_sessions_after_run else "not_required",
        )
        session_key = run.route, run.session_id
        if history_only or timeline is not None or replay_options or history_reuse is not None:
            with self._lock:
                known = request_id and request_id in self._request_digests
            if not known and (history_only or seed_id):
                harness = self._ensure_started(route)
                if not self._supports_history_seed(harness):
                    raise ValueError("history seeding requires history-seed-v1 on this persistent route")
                if history_snapshot and _HISTORY_SNAPSHOT_CAPABILITY not in harness.capabilities:
                    raise ValueError("task.history_snapshot requires history-snapshot-v1 on this route")
            if not known and seed_id:
                self._history_seed(run, history_reuse)
            if not known and timeline is not None and not self.timeline_available(route):
                raise ValueError("task.history_timeline requires history-timeline-v1 on this route")
            if not known and replay_options and not self.replay_concurrency_available(route):
                raise ValueError("task.history_replay_concurrency requires replay-concurrency-v1 on this route")
            if not known and history_reuse is not None:
                harness = self._ensure_started(route)
                if _HISTORY_REUSE_CAPABILITY not in getattr(harness, "capabilities", []):
                    raise ValueError("task.history_reuse requires history-reuse-v1 on this route")
                if history_reuse["source_session_id"] == run.session_id or history_reuse["source_replay_id"] == run.request_id:
                    raise ValueError("task.history_reuse must not reuse the target Session or replay identity")
        with self._session_activity:
            deadline = (
                time.monotonic() + (self._config.request_timeout_seconds or 30)
                if request_bytes or self._per_session else None
            )
            while True:
                previous = self._requests.get(request_id) if request_id else None
                if previous is not None:
                    if self._runs[previous].request_digest != digest:
                        raise _RequestConflict(
                            "request_id was already accepted with different task content"
                        )
                    return previous
                if request_id and request_id in self._request_digests:
                    if self._request_digests[request_id] != digest:
                        raise _RequestConflict(
                            "request_id was already accepted with different task content"
                        )
                    # The original run is settled and no longer rebuilt; its
                    # identity still answers this repeated request.
                    return self._settled_run_id(request_id)
                if run.session_id in self._isolated_history_sessions or (
                    (history_only or seed_id) and any(r.session_id == run.session_id for r in self._runs.values())
                ):
                    raise ValueError("history seeds and branches require independent Sessions")
                if (history_reuse is not None and not seed_id
                        and history_reuse["source_session_id"] in self._isolated_history_sessions):
                    raise ValueError("a history-only source requires history_seed_run_id and no caller history")
                if not self._accepting_runs:
                    raise _InputCapacityUnavailable("run intake is closed")
                if self._pending_run_bytes + request_bytes > self._max_pending_run_bytes:
                    raise _InputCapacityUnavailable("pending run input capacity is temporarily full")
                if self._per_session:
                    # Reserve before acknowledging. A release still owns its slot;
                    # never lose a second prompt to cancellation of the first.
                    owners = self._owners_locked()
                    running = self._active_session_runs.keys() | self._releasing_sessions
                    if ((run.route in owners or len(owners) < self._max_runtimes)
                            and all(sid != run.session_id for _, sid in running)):
                        break
                elif session_key not in self._releasing_sessions and (
                    session_key in self._active_session_runs
                    or self._route_session_count_locked(run.route) < self._max_sessions_per_runtime
                ):
                    break
                remaining = None if deadline is None else deadline - time.monotonic()
                if remaining is not None and remaining <= 0:
                    raise _InputCapacityUnavailable("no Session slot became available in time")
                self._session_activity.wait(timeout=remaining)
            self._persist_run(run)
            if history_only or seed_id:
                self._isolated_history_sessions.add(run.session_id)
            self._pending_run_bytes += request_bytes
            self._runs[run_id] = run
            self._active_session_runs[session_key] = self._active_session_runs.get(session_key, 0) + 1
            if request_id:
                self._requests[request_id] = run_id
                self._request_digests[request_id] = digest

        def execute() -> None:
            status = "cancelled"
            completed = None
            error_message = None
            harness = None
            try:
                if run.cancel_requested:
                    return
                self._record_progress(run, "starting")
                harness = self._ensure_started(route, run.session_id)
                self._reserve_web_root(harness, run)
                if replay_options and not self._supports_replay_concurrency(harness):
                    raise RuntimeError("runtime no longer supports replay-concurrency-v1")
                if timeline is not None and not self._supports_timeline(harness):
                    raise RuntimeError("runtime no longer supports history-timeline-v1")
                # The launched runtime must supply its facts before the trace opens.
                # Recovery sends the stored metadata rather than repeating this handshake.
                refreshed = _mounted_deployment_metadata(
                    _mounted_features_metadata(run.monitor_metadata, harness), harness,
                )
                if refreshed != run.monitor_metadata:
                    run.monitor_metadata = refreshed
                    self._persist_run(run)
                if run.monitor_owner == "native" or _NATIVE_MONITOR_CAPABILITY in getattr(harness, "capabilities", []):
                    self._check_native_event_target(run)
                if run.monitor_owner == "python" and _NATIVE_MONITOR_CAPABILITY in getattr(harness, "capabilities", []):
                    # The native monitor now owns this run's events; the Python
                    # side keeps only business state and result delivery.
                    run.monitor_owner = "native"
                    self._persist_run(run)
                self._report_run_start(run)
                if run.cancel_requested:
                    return
                run.view_source = harness
                deliver = {
                    "session_id": run.session_id,
                    "before_deliver": _refuse_when_cancelled(run),
                }
                if run.cwd:
                    deliver["cwd"] = run.cwd
                if run.agent_preset:
                    deliver["agent_preset"] = run.agent_preset
                if run.exec_endpoint:
                    deliver["exec_endpoint"] = run.exec_endpoint
                if history_reuse is not None:
                    deliver["history_reuse"] = history_reuse
                if run.monitor_owner == "native":
                    deliver["monitor_context"] = _native_sdk_monitor_context(run)
                if history is not None:
                    deliver["history_messages"] = history
                    if replay_options:
                        deliver["history_replay_concurrency"] = replay_options["history_replay_concurrency"]
                    if timeline is not None:
                        deliver["history_timeline"] = timeline
                    run.replay_id = run.request_id or run.run_id
                    if history_reuse is not None and history_reuse["source_replay_id"] == run.replay_id:
                        raise ValueError("task.history_reuse must not reuse the target replay identity")
                    deliver["replay_id"] = run.replay_id
                    store = self._record_store(run.run_id)
                    if store is not None:
                        try:
                            if not seed_id:
                                key = _RecordStore.key("replay", run.run_id)
                                run.replay_record = store.put(
                                    key, history if timeline is None else {"history": history, "timeline": timeline},
                                )
                            if history_reuse is not None:
                                run.history_reuse_record = store.put(
                                    _RecordStore.key("history-reuse", run.run_id), history_reuse,
                                )
                        except OSError as error:
                            run.delivery_error = (
                                f"replay record storage failed: {type(error).__name__}"
                            )
                if (self._event_callback is not None and run.event_url) or _accepts_on_notification(harness):
                    deliver["on_notification"] = (
                        lambda notification: self._handle_notification(run, notification)
                    )
                # The replay is about to run; a restart that finds this stage
                # must resume the replay rather than start or skip it.
                if history is not None:
                    run.lifecycle = "replay-pending"
                    self._save_delivery(run)
                    # The SDK calls this at the query delivery point, after the
                    # replay receipt was validated and before the query frame
                    # is written. Recording the stage here is what separates a
                    # resumable query from one that may already have run.
                    deliver["after_history_replay"] = (
                        lambda: self._record_query_delivery(run)
                    )
                else:
                    run.lifecycle = "query-sent"
                    self._save_delivery(run)
                self._record_progress(run, "executing")
                completed = self._execute_task(run, harness, deliver)
                status = "succeeded"
            except _RunCancelled:
                status = "cancelled"
            except _PromptReceiptTimeout as error:
                status = "failed"
                error_message = self._prompt_failure(run, harness, error)
                if self._per_session:
                    harness = None
            except Exception as error:
                status = "failed"
                error_message = f"{type(error).__name__}: {error}"
            finally:
                if completed is not None and status == "succeeded":
                    status, error_message = _status_for_finish(completed, self._max_tokens_as_success, run)
                self._settle_execution(run, harness, status, completed, error_message)

        def execute_charged() -> None:
            try:
                execute()
            finally:
                with self._session_activity:
                    self._pending_run_bytes -= request_bytes
                    self._session_activity.notify_all()

        run.worker = threading.Thread(target=execute_charged, name=f"run-{run_id}", daemon=True)
        try:
            run.worker.start()
        except RuntimeError as error:
            with self._session_activity:
                self._pending_run_bytes -= request_bytes
                remaining = self._active_session_runs[session_key] - 1
                if remaining:
                    self._active_session_runs[session_key] = remaining
                else:
                    self._active_session_runs.pop(session_key)
                run.worker = None
                self._session_activity.notify_all()
            run.worker_done.set()
            self._finish_run(run, "failed", error=f"run worker could not start: {type(error).__name__}")
        return run_id

    def _settled_run_id(self, request_id: str) -> str:
        """The run id a repeated settled request answers with."""
        return self._settled_request_runs[request_id]

    def _check_native_event_target(self, run: _Run) -> None:
        if self._default_event_url and run.event_url.rstrip("/") != self._default_event_url.rstrip("/"):
            raise ValueError("run event target does not match the native monitor receiver")

    def _record_query_delivery(self, run: _Run, snapshot_id: str | None = None) -> None:
        """Persist that the replay is done and the current query is next.

        Runs at the SDK's query delivery point, after the receipt permitted the
        query and before its frame is written. A restart that finds this stage
        resumes the query without replaying history again.
        """
        run.lifecycle = "query-pending"
        if snapshot_id is not None:
            # A fork must persist the verified binding before the prompt leaves the SDK.
            run.confirmed_snapshot_id = snapshot_id
            self._persist_run(run)
        else:
            self._save_delivery(run)

    def _resume_run(self, run: _Run, route: dict[str, str]) -> None:
        """Continue an interrupted run in its own Session and replay identity.

        A recorded replay stage resumes the replay; the runtime deduplicates it
        by ``replay_id``. A stage recorded after the query was sent is never
        resent: whether it ran is unknown, so the run keeps its identity and
        evidence and is published as failed with that exact reason.
        """
        if run.lifecycle == "query-sent":
            with self._lock:
                run.error = (
                    "query may have been sent before the service restarted; not resent"
                )
                run.terminal_status = "failed"
                run.done.set()
                self._save_delivery(run)
            self._report_run_end(run, "failed")
            self._report_result(run, "failed")
            return
        # ``query-pending`` means the replay already completed its receipt;
        # sending history again would duplicate it. Only the current query is
        # continued, under the same Session and replay identity.
        query_only = run.lifecycle == "query-pending"
        history: list[dict[str, Any]] | None = None
        timeline: dict[str, Any] | None = None
        history_reuse = run.history_reuse
        if not query_only:
            store = self._record_store(run.run_id)
            saved, usable = store.get(run.replay_record) if store is not None else (None, False)
            if usable and run.history_timeline_sha256 and isinstance(saved, dict) and saved.keys() == {"history", "timeline"}:
                try:
                    if self._timeline_digest(saved["timeline"], saved["history"]) == run.history_timeline_sha256:
                        history, timeline = saved["history"], saved["timeline"]
                except ValueError:
                    pass  # A damaged input must not be replayed.
            elif usable and not run.history_timeline_sha256 and isinstance(saved, list):
                history = saved
            if history_reuse is None and run.history_reuse_record is not None:
                saved_reuse, usable_reuse = store.get(run.history_reuse_record) if store is not None else (None, False)
                if usable_reuse and isinstance(saved_reuse, dict):
                    history_reuse = saved_reuse
            if run.history_seed_run_id and history_reuse is not None:
                # The worker will verify the source's record in its own store before any prompt.
                history = []
            if history_reuse is None and run.history_reuse_record is not None:
                history = None
            if history is None:
                with self._lock:
                    run.error = "replay record missing or digest mismatch; replay not resumed"
                    run.terminal_status = "failed"
                    run.done.set()
                    self._save_delivery(run)
                self._report_run_end(run, "failed")
                self._report_result(run, "failed")
                return
        # Resolve the same in-memory owner key used by runtime startup and cancellation.
        run.route = self._runtime_key(route, run.session_id)
        session_key = run.route, run.session_id
        with self._session_activity:
            self._active_session_runs[session_key] = (
                self._active_session_runs.get(session_key, 0) + 1
            )
        # Record the one-shot decision before the call: a crash between this
        # write and the send must still refuse a second attempt.
        run.lifecycle = "query-sent" if query_only else "replay-resumed"
        self._persist_run(run)
        status = "failed"
        completed = None
        error_message: str | None = None
        harness = None
        try:
            run.view_source = None
            self._record_progress(run, "starting")
            harness = self._ensure_started(route, run.session_id)
            self._reserve_web_root(harness, run)
            if run.history_timeline_sha256 and not self._supports_timeline(harness):
                raise RuntimeError("cannot resume a timed run without history-timeline-v1")
            run.view_source = harness
            deliver = {
                "session_id": run.session_id,
                "before_deliver": _refuse_when_cancelled(run),
            }
            if run.cwd:
                deliver["cwd"] = run.cwd
            if run.agent_preset:
                deliver["agent_preset"] = run.agent_preset
            if run.exec_endpoint:
                deliver["exec_endpoint"] = run.exec_endpoint
            if history_reuse is not None:
                deliver["history_reuse"] = history_reuse
            if run.monitor_owner == "native":
                self._check_native_event_target(run)
                deliver["monitor_context"] = _native_sdk_monitor_context(run)
            if (self._event_callback is not None and run.event_url) or _accepts_on_notification(harness):
                deliver["on_notification"] = (
                    lambda notification: self._handle_notification(run, notification)
                )
            if history is not None:
                deliver["history_messages"] = history
                if run.replay_options:
                    options = self._replay_options(run.replay_options)
                    if not self._supports_replay_concurrency(harness):
                        raise RuntimeError("cannot resume a configured replay without replay-concurrency-v1")
                    deliver["history_replay_concurrency"] = options["history_replay_concurrency"]
                if timeline is not None:
                    deliver["history_timeline"] = timeline
                deliver["replay_id"] = run.replay_id or run.request_id or run.run_id
                deliver["after_history_replay"] = lambda: self._record_query_delivery(run)
            self._record_progress(run, "executing")
            completed = self._execute_task(run, harness, deliver)
            status, error_message = _status_for_finish(completed, self._max_tokens_as_success, run)
        except _RunCancelled:
            status = "cancelled"
        except _PromptReceiptTimeout as error:
            error_message = self._prompt_failure(run, harness, error)
            if self._per_session:
                harness = None
        except Exception as error:  # noqa: BLE001 - a resumed run reports its own failure
            message = f"{type(error).__name__}: {error}"
            if "canPrompt" in str(error) or "not ready" in str(error):
                message = (
                    "query may have been sent before the service restarted; not resent"
                )
            error_message = message
        finally:
            self._settle_execution(run, harness, status, completed, error_message, recovered=True)

    def _settle_execution(
        self, run: _Run, harness: Any, status: str, completed: dict[str, Any] | None,
        error: str | None, *, recovered: bool = False,
    ) -> None:
        """Publish the result without surrendering the process during trace delivery."""
        run.worker_done.set()
        session_key = run.route, run.session_id
        release = self._release_sessions_after_run and (
            not recovered or self._per_session or run.history_only or run.history_seed_run_id
        )
        with self._session_activity:
            remaining = self._active_session_runs[session_key] - 1
            if remaining:
                self._active_session_runs[session_key] = remaining
            else:
                del self._active_session_runs[session_key]
                if release or self._per_session:
                    self._releasing_sessions.add(session_key)
            self._session_activity.notify_all()
        try:
            self._finish_run(run, status, completed, error)
            if not remaining:
                if self._per_session and harness is not None:
                    self._drain_owner(run)
                if release:
                    self._release_session_after_run(run, harness)
        finally:
            if not remaining and (release or self._per_session):
                with self._session_activity:
                    self._releasing_sessions.discard(session_key)
                    self._session_activity.notify_all()

    def _drain_owner(self, run: _Run) -> None:
        """Keep the original view producer alive while the last events are being delivered."""
        if run.monitor_owner != "native":
            sender = run.event_sender
            if sender is not None:
                sender.join(timeout=self._event_timeout * self._delivery_attempts)
            return
        # The business callback is independent of the Hub. Only its own closed
        # receipt proves the native outbox no longer needs the Node process.
        delay = max(self._retry_delay, 0.05)
        deadline = time.monotonic() + self._event_timeout * self._delivery_attempts
        while self._accepting_runs and run.view_source is not None:
            monitor = self._native_monitor_state(run)
            if monitor["state"] == "closed":
                return
            left = deadline - time.monotonic()
            if left <= 0 or monitor["state"] in {"failed", "degraded", "unverified"}:
                # Never infer success or change the verdict. Preserve the
                # Session's recovery index and expose the unresolved delivery.
                with run.delivery_condition:
                    run.delivery_error = "native monitor closure not confirmed before release"
                    self._save_delivery(run)
                return
            self._shutdown.wait(min(left, delay))
            delay = min(self._event_timeout, delay * 2)

    def _release_session_after_run(self, run: _Run, harness: Any, *, force: bool = False) -> None:
        """Release a session once, including after an unconfirmed cancellation."""
        session_key = run.route, run.session_id
        with self._session_activity:
            while run.release_state == "releasing":
                self._session_activity.wait(timeout=0.5)
            if run.release_state == "released":
                return
            related_runs = [
                item for item in self._runs.values()
                if item.route == run.route and item.session_id == run.session_id
            ]
            for item in related_runs:
                item.release_state = "releasing"
                item.release_error = None
            self._releasing_sessions.add(session_key)
        state = "failed"
        error_message: str | None = None
        try:
            if harness is None:
                state = "not_required"
            else:
                release = getattr(harness, "release_session", None)
                if not callable(release):
                    raise RuntimeError("harness client does not implement session release")
                if force:
                    release(run.session_id, force=True)
                else:
                    release(run.session_id)
                state = "released"
        except Exception as error:  # noqa: BLE001 - release failure must not rewrite the run outcome
            error_message = f"{type(error).__name__}: {error}"
            print(
                f"dsh-service: session release failed for run {run.run_id}: {error_message}",
                flush=True,
            )
        finally:
            with self._session_activity:
                for item in related_runs:
                    item.release_state = state
                    item.release_error = error_message
                self._releasing_sessions.discard(session_key)
                self._session_activity.notify_all()
        for item in related_runs:
            self._save_delivery(item)

    def _finish_run(
        self,
        run: _Run,
        status: str,
        result: dict[str, Any] | None = None,
        error: str | None = None,
    ) -> None:
        with self._lock:
            if run.done.is_set() or run.cancel_state == "cancelling":
                return
            if run.cancel_state == "cancelled":
                status = "cancelled"
            elif run.cancel_state == "cancel-failed":
                status = "failed"
            # A finished turn's result is kept whatever its outcome: a failed
            # turn still carries the events and notifications that explain it,
            # and the callback must not be left with only an error string.
            if status in ("succeeded", "failed") and result is not None:
                run.result = result
            if status == "cancelled":
                run.cancel_state = "cancelled"
            run.error = run.error or (error if status == "failed" else None)
            run.terminal_status = status
            run.waiting_human_calls.clear()
            run.done.set()
            self._save_delivery(run)
        self._report_run_end(run, status)
        self._report_result(run, status)

    def _save_delivery(self, run: _Run) -> None:
        try:
            self._persist_run(run)
        except OSError as error:
            run.delivery_error = f"report storage failed: {type(error).__name__}"

    def _record_progress(
        self, run: _Run, stage: str, *, source: str | None = None, seq: int | None = None
    ) -> None:
        """Record stage transitions and new Session events, not retries or delivery receipts."""
        with self._lock:
            if run.done.is_set() or run.cancel_state != "none":
                return
            if seq is not None:
                if not source or (source != run.session_id and source not in run.progress_seqs):
                    return
                if seq <= run.progress_seqs.get(source, -1):
                    return
                run.progress_seqs[source] = seq
                run.last_event_seq = seq
            run.stage = stage
            run.last_progress_stage = "waiting_human" if run.waiting_human_calls else stage
            run.last_progress_at = time.monotonic()

    def run_progress(
        self, run_id: str, *, now: float | None = None
    ) -> dict[str, Any] | None:
        """Report how far one run has got and whether it stopped moving.

        ``stuck_after_seconds`` is the deployment's ceiling on stillness for the
        stage the run is in; ``stuck`` is only ever true for a run that has not
        finished. An idle runtime never appears here, because this asks about a
        run, not about a process.
        """
        moment = time.monotonic() if now is None else now
        with self._lock:
            run = self._runs.get(run_id)
            if run is None:
                return None
            finished = run.done.is_set()
            stage = run.stage
            pending_calls = sorted(run.waiting_human_calls)
            waiting = bool(pending_calls) and not finished and run.cancel_state == "none"
            if waiting:
                stage = "waiting_human"
            report = {
                "run_id": run.run_id,
                "stage": stage,
                "accepted_seconds": round(moment - run.accepted_at, 3),
                "last_progress_seconds": round(moment - run.last_progress_at, 3),
                "last_progress_stage": run.last_progress_stage,
                "last_event_seq": run.last_event_seq,
                "finished": finished,
                "waiting_for_human": waiting,
                "pending_human_calls": pending_calls if waiting else [],
            }
        limit = None if waiting else self._stuck_after_seconds(stage)
        if finished or waiting:
            report["stuck_after_seconds"] = None
            report["stuck"] = False
        else:
            report["stuck_after_seconds"] = limit
            report["stuck"] = (
                limit is not None and report["last_progress_seconds"] >= limit
            )
        return report

    def _stuck_after_seconds(self, stage: str) -> float | None:
        """How long a run may stay in ``stage`` before it is reported stuck.

        A run waiting for its runtime to start gets the start budget; one that is
        executing gets the agent's own deadline. Both come from the deployment,
        so a slow model call is not mistaken for a frozen service.
        """
        if stage == "accepted":
            return self._run_stuck_after_seconds
        if stage == "starting":
            return self._run_stuck_after_seconds
        if stage == "executing":
            return self._run_executing_stuck_after_seconds
        return None

    def _report_run_start(self, run: _Run) -> None:
        """Open the run's trace before any worker or native Session event starts."""
        if self._event_callback is None or not run.event_url or run.monitor_owner != "python":
            return
        accepted_at = datetime.now(UTC)
        identity = _trace_identity(run)
        body = {
            "protocol_version": "2.0",
            **identity,
            "source_session_id": f"{run.session_id}:service",
            "root_session_id": run.session_id,
            "seq": 0,
            "first_seq": 0,
            "final": False,
            "question": run.instruction,
            "question_type": run.question_type,
            "benchmark": run.benchmark,
            "harness": "APUS",
            "model": run.model,
            "run_user": run.run_user,
            "trace_user_id": run.trace_user_id,
            "trace_user_id_source": run.trace_user_id_source,
            "dataset_version": run.dataset_version,
            "dataset_sha256": run.dataset_sha256,
            "event": {
                "type": "run/start",
                "seq": 0,
                "time": int(accepted_at.timestamp() * 1000),
                "data": {
                    "acceptedAt": accepted_at.isoformat(),
                    "triggerKind": run.trigger_kind,
                    "traceKind": identity["trace_kind"],
                    "historyReplay": run.history_import,
                    **run.monitor_metadata,
                },
            },
        }
        self._deliver(run, body)

    def _observe_human_wait(self, run: _Run, notification: Any) -> None:
        """Report unanswered root calls without changing delivery, cancellation or deadlines."""
        payload = getattr(notification, "payload", None)
        if not isinstance(payload, dict) or payload.get("sessionId") != run.session_id:
            return
        method = getattr(notification, "method", "")
        event = payload.get("event") if method == "session.event" else None
        idle = method == "session.status" and payload.get("status") == "idle"
        if idle:
            kind, data = "idle", {}
        elif isinstance(event, dict) and isinstance(event.get("data"), dict):
            kind, data = event.get("type"), event["data"]
        else:
            return
        call_id = data.get("callId")
        if kind == "tool/result":
            message = data.get("message")
            call_id = message.get("toolCallId") if isinstance(message, dict) else None
        asking = kind == "tool/call" and data.get("name") == "ask_user_question"
        timed_out = kind == "tool/execute-deadline" and (
            data.get("selfTimerWon") is True or data.get("finalErrorCode") == "TOOL_TIMEOUT"
        )
        if not (asking or timed_out or idle or kind in ("turn/end", "tool/result", "user-question/answered")):
            return
        with self._lock:
            if run.done.is_set() or run.cancel_state != "none":
                return
            calls = run.waiting_human_calls
            if idle or kind == "turn/end":
                if not calls:
                    return
                calls.clear()
            elif not isinstance(call_id, str) or not call_id:
                return
            elif asking:
                if call_id in calls:
                    return
                calls.add(call_id)
            elif call_id in calls:
                calls.remove(call_id)
            else:
                return
            run.last_progress_at = time.monotonic()
            run.last_progress_stage = "waiting_human" if calls else run.stage
        if asking:
            print(f"dsh-service: run {run.run_id!r} waiting for human input (call {call_id!r})", flush=True)

    def _handle_notification(self, run: _Run, notification: Any) -> None:
        """Observe execution independently of which sender owns event delivery."""
        self._observe_human_wait(run, notification)
        forward = self._event_callback is not None and run.event_url and run.monitor_owner == "python"
        payload = (
            notification.payload
            if isinstance(getattr(notification, "payload", None), dict)
            else {}
        )
        if getattr(notification, "method", "") == "subagent.started":
            parent = payload.get("parentSessionId")
            child = payload.get("childSessionId")
            if (
                isinstance(parent, str)
                and parent
                and isinstance(child, str)
                and child
                and parent != child
            ):
                run.session_parents[child] = parent
                with self._lock:
                    if parent == run.session_id or parent in run.progress_seqs:
                        run.progress_seqs.setdefault(child, -1)
        event = payload.get("event")
        if not isinstance(event, dict):
            return
        seq = event.get("seq")
        if type(seq) is not int:
            if forward:
                run.delivery_error = "source event has no integer sequence"
            return
        source_phase = payload.get("sourcePhase")
        if source_phase not in (None, "history_replay"):
            if forward:
                run.delivery_error = "source event has an unsupported source phase"
            return
        source = payload.get("sessionId")
        if (getattr(notification, "method", "") == "session.event" and isinstance(source, str)
                and isinstance(event.get("type"), str) and event["type"] and seq >= 0):
            self._record_progress(run, "executing", source=source, seq=seq)
            if (self._per_session and source == run.session_id and source_phase is None
                    and event["type"] == "turn/start"):
                with self._lock:
                    self._consecutive_prompt_timeouts = 0
        if not forward:
            return
        body = {
            "protocol_version": "2.0",
            **_trace_identity(run),
            "model": run.model,
            "harness": "APUS",
            "benchmark": run.benchmark,
            "dataset_version": run.dataset_version,
            "dataset_sha256": run.dataset_sha256,
            "question_type": run.question_type,
            "source_session_id": str(payload.get("sessionId") or run.session_id),
            "root_session_id": run.session_id,
            "seq": seq,
            "first_seq": 1,
            "final": False,
            "question": run.instruction,
            "run_user": run.run_user,
            "trace_user_id": run.trace_user_id,
            "trace_user_id_source": run.trace_user_id_source,
            "event": event,
        }
        parent = payload.get("parentSessionId") or run.session_parents.get(
            body["source_session_id"]
        )
        if parent:
            body["parent_session_id"] = parent
        if source_phase is not None:
            body["source_phase"] = source_phase
        self._deliver(run, body)

    @staticmethod
    def _report_bytes(body: dict[str, Any]) -> int:
        return len(json.dumps(body, ensure_ascii=False, allow_nan=False).encode("utf-8"))

    def _reserve_outbox(self, run: _Run, size: int) -> None:
        """Block the producer while the service-wide event buffer is full."""
        with self._outbox_condition:
            while (
                self._outbox_bytes > 0
                and self._outbox_bytes + size > self._max_outbox_bytes
                and not self._shutdown.is_set()
            ):
                run.outbox_backpressure = True
                self._outbox_condition.wait(timeout=0.5)
            run.outbox_backpressure = False
            self._outbox_bytes += size

    def _release_outbox(self, size: int) -> None:
        with self._outbox_condition:
            self._outbox_bytes -= size
            if self._outbox_bytes < 0:
                raise RuntimeError("event outbox byte accounting became negative")
            self._outbox_condition.notify_all()

    def _sample_outbox(self, run: _Run, *, terminal: bool = False) -> None:
        """Report queue counters while holding the run's delivery condition."""
        diagnostics = run.outbox_diagnostics
        if diagnostics is None:
            return
        now = time.monotonic()
        if not terminal and now < diagnostics.next_sample:
            return
        diagnostics.next_sample = now + _HISTORY_DIAGNOSTIC_PERIOD
        enqueued = diagnostics.enqueued_at[0] if diagnostics.enqueued_at else None
        _write_history_diagnostic(
            "event_outbox", pending_events=len(run.undelivered),
            pending_reserved_bytes=run.undelivered_bytes,
            oldest_pending_ms=-1 if enqueued is None else (now - enqueued) * 1000,
            delivery_failures=diagnostics.delivery_failures,
            save_elapsed_ms=diagnostics.save_elapsed_ms,
        )

    def _deliver(self, run: _Run, body: dict[str, Any]) -> None:
        size = self._report_bytes(body)
        self._reserve_outbox(run, size)
        with run.delivery_condition:
            if self._history_diagnostics:
                if run.outbox_diagnostics is None:
                    run.outbox_diagnostics = _OutboxDiagnostics(deque([None] * len(run.undelivered)))
                run.outbox_diagnostics.enqueued_at.append(time.monotonic())
            event = body.get("event")
            if (isinstance(event, dict) and event.get("type") == "llm/dispatch"
                    and body.get("source_session_id") == run.session_id
                    and body.get("source_phase") is None):
                data = event.get("data")
                run.last_root_dispatch = {
                    "sessionId": run.session_id,
                    "dispatchSeq": event.get("seq"),
                    **({key: data.get(key) for key in ("prefixEnd", "turn", "step")} if isinstance(data, dict) else {}),
                }
            run.reported += 1
            body["delivery_seq"] = run.reported
            run.undelivered.append(body)
            run.undelivered_sizes.append(size)
            run.undelivered_bytes += size
            run.reports_closed = run.reports_closed or bool(body["final"])
            if run.event_delivery != "failed":
                run.event_delivery = "pending"
                run.monitor_state = "queued"
            diagnostics = run.outbox_diagnostics
            save_started = time.monotonic() if diagnostics is not None else 0.0
            self._save_delivery(run)
            if diagnostics is not None:
                diagnostics.save_elapsed_ms = (time.monotonic() - save_started) * 1000
                self._sample_outbox(run)
            if run.event_sender is None:
                run.event_sender = threading.Thread(
                    target=self._send_events,
                    args=(run,),
                    name=f"events-{run.run_id}",
                    daemon=True,
                )
                run.event_sender.start()
            run.delivery_condition.notify_all()

    def _send_events(self, run: _Run) -> None:
        """Deliver queued events in ordered batches instead of one POST per event.

        A run that imports a long history produces thousands of events. Sending
        each one separately keeps the sender busy and makes the run-state poll
        wait behind it; batching keeps the same order and delivery_seq while
        reducing the number of round trips.
        """
        batch_size = 50
        recovery_attempts = 0
        try:
            while not self._shutdown.is_set():
                with run.delivery_condition:
                    run.delivery_condition.wait_for(
                        lambda: bool(run.undelivered)
                        or run.reports_closed
                        or self._shutdown.is_set()
                    )
                    if self._shutdown.is_set():
                        return
                    if not run.undelivered:
                        run.event_delivery = "delivered"
                        break
                    batch = run.undelivered[:batch_size]
                    batch_sizes = run.undelivered_sizes[:batch_size]
                    run.monitor_state = "delivering"
                for report in batch:
                    self._attach_request_view(run, report)
                    if report.get("final") is True:
                        self._attach_model_dispatch(run, report)
                sent, durable = self._send_batch(
                    self._event_callback,
                    run.event_url,
                    batch,
                    self._event_timeout,
                    run,
                )
                if not sent and run.view_source is not None:
                    # The unsent suffix can outlive the runtime that owns its dispatch views.
                    with run.delivery_condition:
                        tail = [report for report in run.undelivered[len(batch):]
                                if (seq := _dispatch_reference(report)) is not None
                                and (report["source_session_id"], seq) not in run.request_views]
                    for report in tail:
                        self._attach_request_view(run, report)
                with run.delivery_condition:
                    if sent:
                        del run.undelivered[:len(batch)]
                        del run.undelivered_sizes[:len(batch)]
                        diagnostics = run.outbox_diagnostics
                        if diagnostics is not None:
                            for _ in batch:
                                diagnostics.enqueued_at.popleft()
                        released_size = sum(batch_sizes)
                        run.undelivered_bytes -= released_size
                        run.event_delivery = (
                            "pending" if run.undelivered else "delivered"
                        )
                        if durable:
                            run.monitor_accepted_through = batch[-1]["delivery_seq"]
                        run.monitor_state = "queued" if run.undelivered else "accepted"
                        recovery_attempts = 0
                        self._save_delivery(run)
                        self._release_outbox(released_size)
                        continue
                    run.event_delivery = "failed"
                    run.monitor_state = "degraded" if run.reports_closed else "failed"
                    self._save_delivery(run)
                    if recovery_attempts >= self._delivery_recovery_attempts:
                        return
                    recovery_attempts += 1
                    run.delivery_condition.wait(timeout=self._delivery_failure_delay)
            self._confirm_monitor_delivery(run)
        finally:
            with run.delivery_condition:
                self._sample_outbox(run, terminal=True)
                if run.event_sender is threading.current_thread():
                    run.event_sender = None

    def _confirm_monitor_delivery(self, run: _Run) -> None:
        """Read Hub receipts without resending a batch already in its journal."""
        callback = self._event_callback
        if (not isinstance(callback, _HttpSink) or run.monitor_state == "closed"
                or not run.reported or run.monitor_accepted_through != run.reported):
            return
        identity = _trace_identity(run)
        query = {"through": str(run.reported)}
        if identity["trace_kind"] == "run":
            query["run_id"] = run.run_id
        else:
            query.update(evaluation_id=identity["evaluation_id"], case_id=identity["case_id"])
        for attempt in range(self._delivery_recovery_attempts + 1):
            if self._shutdown.is_set():
                return
            try:
                receipt = callback.receipt(run.event_url, query, timeout=self._event_timeout)
            except (OSError, ValueError, RuntimeError):
                receipt = None
            if receipt is not None and receipt.get("through") == run.reported:
                state = receipt.get("state")
                trace_id = receipt.get("trace_id")
                if state in ("stored", "closed") and isinstance(trace_id, str) and trace_id:
                    with run.delivery_condition:
                        if run.monitor_trace_id not in (None, trace_id):
                            run.monitor_state = "degraded"
                            run.delivery_error = "Hub returned conflicting trace identities"
                            self._save_delivery(run)
                            return
                        run.monitor_state = state
                        run.monitor_stored_through = run.reported
                        run.monitor_trace_id = trace_id
                        self._save_delivery(run)
                    if state == "closed":
                        return
            if attempt < self._delivery_recovery_attempts:
                self._shutdown.wait(self._delivery_failure_delay)
        if not self._shutdown.is_set():
            with run.delivery_condition:
                run.monitor_state = "degraded"
                self._save_delivery(run)

    def _send_batch(
        self,
        callback: Any,
        url: str,
        batch: list[dict[str, Any]],
        timeout: float,
        run: _Run,
    ) -> tuple[bool, bool]:
        """Return HTTP success and whether the Hub confirmed journal storage."""
        for attempt in range(self._delivery_attempts):
            if self._shutdown.is_set():
                return False, False
            try:
                ack = callback.post(url, batch, timeout=timeout)
                durable = (isinstance(ack, dict) and ack.get("status") == "accepted"
                           and ack.get("durable") is True and ack.get("count") == len(batch))
                return True, durable
            except Exception as error:  # noqa: BLE001 - delivery never re-executes the run
                run.delivery_error = type(error).__name__
                diagnostics = run.outbox_diagnostics
                if diagnostics is not None:
                    with run.delivery_condition:
                        diagnostics.delivery_failures += 1
                        self._sample_outbox(run)
                if attempt + 1 < self._delivery_attempts:
                    self._shutdown.wait(self._retry_delay * (2**attempt))
        return False, False

    def _attach_request_view(self, run: _Run, body: dict[str, Any]) -> None:
        """Put the runtime's own request view on a dispatch report, or name the gap.

        Runs on the event sender thread, the only place an RPC to the runtime
        may run. The decision is recorded per dispatch and reused by later
        sends of the same report: a retry must repeat what the first attempt
        carried instead of turning a missing view into a different body.
        """
        dispatch = _dispatch_reference(body)
        if dispatch is None:
            return
        key = (body["source_session_id"], dispatch)
        # 第一段在锁内只读决策并写回已持久化的 body 视图；RPC 必须放到锁外，
        # 否则持久化线程的 sorted(request_views.items()) 会与写方并发。
        with run.delivery_condition:
            recorded = key in run.request_views
            view = run.request_views[key] if recorded else None
            if not recorded:
                persisted = body.get("request_view")
                if isinstance(persisted, dict):
                    # A report recovered from the outbox already carries the view
                    # its first attempt had; repeat it rather than fetch again.
                    run.request_views[key] = persisted
                    self._remember_view(run, key, persisted)
                    return
            elif view is None:
                view = self._read_view(run, key)
        rpc_error: str | None = None
        if not recorded:
            source = run.view_source
            try:
                if source is None:
                    route = {}
                    if len(run.route) >= 4:
                        route = {
                            "model": run.route[1],
                            "base_url": run.route[2],
                            "api_key": run.route[3],
                        }
                    source = self._ensure_started(route, run.session_id)
                    run.view_source = source
                if self._per_session and isinstance(source, DeepSeekHarness):
                    view = source.client.session_request_view(key[0], dispatch)
                else:
                    view = source.request_view(key[0], dispatch)
            except Exception as error:  # noqa: BLE001 - the source event survives without a view
                rpc_error = (
                    f"request_view unavailable for dispatch {dispatch} of "
                    f"{key[0]}: {type(error).__name__}: {error}"
                )
        # 第二段重新持锁落盘；迭代方看到的是完整决策，不会在迭代中途变长。
        with run.delivery_condition:
            if not recorded:
                if key in run.request_views:
                    view = run.request_views[key]
                    if view is None:
                        view = self._read_view(run, key)
                elif isinstance(view, dict):
                    self._remember_view(run, key, view)
                else:
                    run.request_views[key] = view
                if rpc_error is not None:
                    run.delivery_error = rpc_error
            if view is not None:
                body["request_view"] = view
            elif run.delivery_error is None:
                run.delivery_error = (
                    f"request_view unavailable for dispatch {dispatch} of {key[0]}"
                )
            self._save_delivery(run)

    def _attach_model_dispatch(self, run: _Run, body: dict[str, Any]) -> None:
        """Freeze a final report's latest root model facts after view decisions."""
        event = body.get("event")
        if not isinstance(event, dict) or event.get("type") != "run/end":
            return
        data = event.get("data")
        if not isinstance(data, dict):
            return
        with run.delivery_condition:
            if "modelDispatch" in data:
                return
            dispatch = run.last_root_dispatch
            model: dict[str, Any] = {"status": "unverified"}
            if (isinstance(dispatch, dict) and dispatch.get("sessionId") == run.session_id
                    and all(type(dispatch.get(key)) is int for key in ("dispatchSeq", "prefixEnd", "turn", "step"))):
                key = (run.session_id, dispatch["dispatchSeq"])
                view = run.request_views.get(key)
                if view is None:
                    view = self._read_view(run, key)
                if isinstance(view, dict) and all(view.get(key) == value for key, value in dispatch.items()):
                    header = view.get("header")
                    config = header.get("config") if isinstance(header, dict) else None
                    if isinstance(config, dict):
                        provider, name, budget = (config.get(key) for key in ("provider", "model", "maxTokens"))
                        if (isinstance(provider, str) and provider.strip()
                                and isinstance(name, str) and name.strip()):
                            model = {
                                "status": "verified", "sessionId": run.session_id,
                                "dispatchSeq": dispatch["dispatchSeq"], "provider": provider, "model": name,
                                "outputBudget": budget if type(budget) is int and budget > 0 else None,
                            }
            data["modelDispatch"] = model
            self._save_delivery(run)

    def _send_report(
        self,
        callback: Any,
        url: str,
        body: dict[str, Any],
        timeout: float,
        run: _Run,
    ) -> bool:
        for attempt in range(self._delivery_attempts):
            if self._shutdown.is_set():
                return False
            try:
                callback.post(url, body, timeout=timeout)
                return True
            except Exception as error:  # noqa: BLE001 - delivery never re-executes the run
                run.delivery_error = type(error).__name__
                if attempt + 1 < self._delivery_attempts:
                    self._shutdown.wait(self._retry_delay * (2**attempt))
        return False

    def _report_run_end(self, run: _Run, status: str) -> None:
        """Queue one final service report after the run's original source events."""
        callback = self._event_callback
        if callback is None or not run.event_url or run.monitor_owner != "python":
            return
        with run.delivery_condition:
            if run.reports_closed:
                return
        result = run.result or {}
        body = {
            "protocol_version": "2.0",
            **_trace_identity(run),
            "model": run.model,
            "harness": "APUS",
            "benchmark": run.benchmark,
            "dataset_version": run.dataset_version,
            "dataset_sha256": run.dataset_sha256,
            "question_type": run.question_type,
            "source_session_id": f"{run.session_id}:service",
            "root_session_id": run.session_id,
            "seq": 1,
            "first_seq": 1,
            "final": True,
            "question": run.instruction,
            "run_user": run.run_user,
            "trace_user_id": run.trace_user_id,
            "trace_user_id_source": run.trace_user_id_source,
            "event": {
                "type": "run/end",
                "seq": 1,
                "time": int(time.time() * 1000),
                "data": {
                    "status": status,
                    **run.monitor_metadata,
                    "finish_reason": result.get("finish_reason"),
                    "final_response": result.get("final_response"),
                    "error": run.error,
                },
            },
        }
        self._deliver(run, body)

    @staticmethod
    def _callback_result(result: dict[str, Any] | None) -> dict[str, Any] | None:
        """Keep history on the event channel and in run queries, not in result callbacks."""
        if result is None:
            return None
        return {
            key: value
            for key, value in result.items()
            if key not in {"events", "notifications"}
        }

    def _result_callback_for(self, run: _Run) -> Any:
        if run.execution_mode == "terminalbench-trace":
            return self._trace_result_callback
        return self._result_callback

    def _report_result(self, run: _Run, status: str) -> None:
        """Queue the immutable business outcome independently of trace delivery."""
        callback = self._result_callback_for(run)
        url = run.callback_url
        if callback is None or not url:
            return
        payload = {
            "protocol_version": "2.0",
            "run_id": run.run_id,
            "request_id": run.request_id,
            "evaluation_id": run.evaluation_id,
            "case_id": run.case_id,
            "model": run.model,
            "status": status,
            "session_id": run.session_id,
            "task_id": run.task_id,
            "result": self._callback_result(run.result),
            "error": run.error,
        }
        with run.delivery_condition:
            if run.result_report is not None or run.result_report_record is not None:
                return
            run.result_report = payload
            run.result_delivery = "pending"
            self._save_delivery(run)
            run.result_sender = threading.Thread(
                target=self._send_result,
                args=(run,),
                name=f"result-{run.run_id}",
                daemon=True,
            )
            run.result_sender.start()

    def _send_result(self, run: _Run) -> None:
        assert run.result_report is not None
        recovery_attempts = 0
        try:
            while not self._shutdown.is_set():
                sent = self._send_report(
                    self._result_callback_for(run),
                    run.callback_url,
                    run.result_report,
                    self._result_timeout,
                    run,
                )
                with run.delivery_condition:
                    run.result_delivery = "delivered" if sent else "failed"
                    self._save_delivery(run)
                    if sent:
                        return
                    if recovery_attempts >= self._delivery_recovery_attempts:
                        return
                    recovery_attempts += 1
                    run.delivery_condition.wait(timeout=self._delivery_failure_delay)
        finally:
            with run.delivery_condition:
                if run.result_sender is threading.current_thread():
                    run.result_sender = None

    def readiness(self) -> tuple[bool, dict[str, Any]]:
        """Report whether this service could complete a run, not only answer HTTP.

        Each condition is something that has actually stopped runs in this
        deployment: no credential means every request is refused, no run store
        means outcomes are not durable, and a route whose process died means the
        next run on it fails at the first message. Stuck runs are reported but do
        not make the service unready — other routes can still serve work.
        """
        problems: list[str] = []
        if not self._api_token:
            problems.append("service authentication is not configured")
        if self._run_store is None:
            problems.append("no run store: outcomes would not survive a restart")
        if self._shutdown.is_set():
            problems.append("service is shutting down")
        runtimes = self.runtime_states()
        dead = [state for state in runtimes if not state["alive"] and state["busy"] and not state.get("starting")]
        if dead:
            problems.append(
                f"{len(dead)} route(s) have a run assigned but no live runtime process"
            )
        stuck: list[str] = []
        waiting_for_human: list[str] = []
        with self._lock:
            unfinished = [
                run.run_id for run in self._runs.values() if not run.done.is_set()
            ]
        for run_id in unfinished:
            progress = self.run_progress(run_id)
            if progress is not None and progress.get("stuck"):
                stuck.append(run_id)
            if progress is not None and progress.get("waiting_for_human"):
                waiting_for_human.append(run_id)
        report = {
            "status": "ready" if not problems else "not-ready",
            "protocol_version": "2.0",
            "problems": problems,
            "runtimes": runtimes,
            "runs": {"unfinished": len(unfinished), "stuck": stuck},
            "waiting_for_human": waiting_for_human,
        }
        if self._per_session:
            with self._lock:
                report["session_runtime"] = {
                    "limit": self._max_runtimes,
                    "prompt_timeouts": self._prompt_timeouts,
                    "consecutive_prompt_timeouts": self._consecutive_prompt_timeouts,
                    "release_failures": sum(r.release_state == "failed" for r in self._runs.values()),
                    "cancel_failures": sum(r.cancel_state == "cancel-failed" for r in self._runs.values()),
                }
        return not problems, report

    def run_state(self, run_id: str, *, include_events: bool = False) -> dict[str, Any] | None:
        """Report one run's status.

        The default answer stays bounded: a completed run carries thousands of
        events on a long history, and expanding them into every poll response
        makes the caller time out while the body is still being written. Event
        history is available on the event stream and, when the caller explicitly
        asks for it, through ``include_events``.
        """
        with self._lock:
            run = self._runs.get(run_id)
        if run is None and run_id in self._read_only_runs:
            run = self._recover_reports(archived=run_id)
        if run is None:
            return None
        with run.delivery_condition:
            result = run.result or {}
            result_reference = run.result_record if include_events else None
        if include_events:
            if result_reference is not None:
                store = self._record_store(run.run_id)
                body, verified = store.get(result_reference) if store else (None, False)
                if not verified or not isinstance(body, dict):
                    raise RuntimeError("result record missing or digest mismatch")
                detail = body
            else:
                detail = result
        else:
            detail = {
                key: value
                for key, value in result.items()
                if key not in {"events", "notifications"}
            }
        # Reported before the done flag on purpose: a cancellation still waiting
        # for the harness to settle must not read as cancelled.
        if run.cancel_state == "cancelling":
            state = {"run_id": run.run_id, "status": "cancelling"}
        elif run.cancel_state == "cancel-failed" and not run.done.is_set():
            state = {
                "run_id": run.run_id,
                "status": "failed",
                "error": run.error,
                "execution_state": "running",
                "cancellation_state": "failed",
            }
        elif not run.done.is_set():
            state = {"run_id": run.run_id, "status": "running"}
        elif run.cancel_state == "cancelled":
            state = {"run_id": run.run_id, "status": "cancelled"}
        elif run.error is not None:
            state = {
                "run_id": run.run_id,
                "status": "failed",
                "error": run.error,
                **detail,
            }
        else:
            state = {"run_id": run.run_id, "status": "completed", **detail}
        if self._release_sessions_after_run:
            state["session_release"] = run.release_state
            if run.release_error is not None:
                state["session_release_error"] = run.release_error
        if run.event_url or run.callback_url:
            with run.delivery_condition:
                state["delivery_state"] = {
                    "events": run.event_delivery,
                    "monitor": {
                        "state": run.monitor_state,
                        "accepted_through": run.monitor_accepted_through,
                        "stored_through": run.monitor_stored_through,
                        "trace_id": run.monitor_trace_id,
                    },
                    "result": run.result_delivery,
                    "pending_events": len(run.undelivered),
                    "pending_bytes": run.undelivered_bytes,
                    "backpressure": run.outbox_backpressure,
                    "error": run.delivery_error,
                }
        if run.monitor_owner == "native":
            # A native owner writes the events itself. Its cursors are the only
            # evidence that the trace is stored or closed; Python's own outbox
            # counters say nothing about that run. A runtime that cannot answer
            # is reported as unverified instead of last-known numbers.
            state["delivery_state"] = {
                **state.get("delivery_state", {}),
                "events": "native",
                "result": run.result_delivery,
                "monitor": self._native_monitor_state(run),
            }
        # `running` alone cannot distinguish a slow model call from a run that
        # stopped moving; the progress record is what answers that question.
        progress = self.run_progress(run_id)
        if progress is not None:
            state["progress"] = progress
            if state["status"] == "running" and progress["waiting_for_human"]:
                state["execution_state"] = "waiting_human"
                state["waiting_for_human"] = {"pending_calls": progress["pending_human_calls"]}
        return state

    def _native_monitor_state(self, run: _Run) -> dict[str, Any]:
        """Read a native owner's delivery cursors through the SDK.

        The runtime answers for the exact Session and run; the values are its
        own accepted/stored/closed positions. Any failure means the state is
        unknown now, so the answer carries ``unverified`` and the error type
        rather than the counters a previous call returned.
        """
        source = run.view_source
        if self._per_session and isinstance(source, DeepSeekHarness):
            # A read after eviction must not implicitly start another process.
            monitor_status = source.client.session_monitor_status
        else:
            monitor_status = getattr(source, "monitor_status", None)
        if not callable(monitor_status):
            return {
                "state": "unverified",
                "accepted_through": None,
                "stored_through": None,
                "trace_id": None,
                "source": "native",
                "error": "monitor status unavailable",
            }
        try:
            status = monitor_status(run.session_id, run.run_id)
            # Custom harnesses can return raw dictionaries instead of using HarnessClient.
            native = _SessionMonitorStatusResponse.model_validate(status) if isinstance(status, dict) else None
            if native is not None and (native.sessionId != run.session_id or native.runId != run.run_id):
                raise ValueError("monitor status belongs to another run or Session")
        except Exception as error:  # noqa: BLE001 - the answer is stated as unknown
            return {
                "state": "unverified",
                "accepted_through": None,
                "stored_through": None,
                "trace_id": None,
                "source": "native",
                "error": type(error).__name__,
            }
        if native is None:
            return {
                "state": "unverified",
                "accepted_through": None,
                "stored_through": None,
                "trace_id": None,
                "source": "native",
                "error": "monitor status was not an object",
            }
        result = {
            "state": native.phase,
            "accepted_through": native.acceptedThrough,
            "stored_through": native.storedThrough,
            "trace_id": native.traceId,
            "source": "native",
            "pending_events": native.pending,
        }
        if native.queuedBytes is not None:
            result["pending_bytes"] = native.queuedBytes
        if native.deliveryFailure is not None:
            result["delivery_failure"] = native.deliveryFailure.model_dump(by_alias=True, exclude_none=True)
        return result

    def cancel(self, run_id: str) -> bool:
        """Cancel one run's session and wait until the harness confirms it stopped.

        Only that run's session is stopped: the shared harness and every other
        run's session keep running. The run is published as ``cancelled`` only
        after the harness confirmed the session settled. A run that already
        finished keeps its recorded outcome. When the harness refuses or fails
        the cancellation, the run is published as ``failed`` with that error
        and the failure is raised, so no caller reads a false success.

        Raises:
            RuntimeError: The harness could not confirm the cancellation.
        """
        if run_id in self._read_only_runs:
            return True  # Already terminal; cancellation cannot rewrite historical outcomes.
        with self._lock:
            run = self._runs.get(run_id)
            if run is None:
                return False
            if run.done.is_set():
                return True
            owner = run.cancel_state != "cancelling"
            if owner:
                run.cancel_state = "cancelling"
                run.waiting_human_calls.clear()
                run.cancellation_done.clear()
        request_budget = (
            self._config.history_import_timeout_seconds
            if run.history_import
            else (self._config.request_timeout_seconds or 30)
        )
        wait = self._cancel_wait or (self._result_timeout + request_budget)
        if not owner:
            if not run.cancellation_done.wait(timeout=wait):
                raise RuntimeError("cancellation is still awaiting confirmation")
            if run.cancel_state == "cancel-failed":
                raise RuntimeError(run.error or "cancellation failed")
            return True
        usage = None
        try:
            with self._start_lock:
                usage = self._harnesses.get(run.route)
            if usage is not None and not (self._per_session and usage.starting):
                usage.harness.cancel_session(run.session_id)
            if not run.worker_done.wait(timeout=wait):
                raise RuntimeError("the run worker has not stopped after cancellation")
        except Exception as error:
            with self._lock:
                run.cancel_state = "cancel-failed"
                run.error = f"cancellation failed: {type(error).__name__}: {error}"
                self._save_delivery(run)
            if self._per_session and usage is not None:
                self._stop_owner(run, usage.harness)
            elif self._release_sessions_after_run:
                self._release_session_after_run(
                    run, usage.harness if usage is not None else None, force=True,
                )
            self._finish_run(run, "failed")
            raise RuntimeError(run.error) from error
        else:
            with self._lock:
                run.cancel_state = "cancelled"
            self._finish_run(run, "cancelled")
            return True
        finally:
            run.cancellation_done.set()


def _load_deployment_file() -> None:
    """Apply explicit deployment values before consumers read the environment."""
    candidates = [
        os.environ.get("DSH_DEPLOYMENT_ENV_FILE", "").strip(),
        "/workspace/deploy/monitor.env",
        str(Path.cwd() / "deploy" / "monitor.env"),
    ]
    path = next((candidate for candidate in candidates if candidate and Path(candidate).is_file()), "")
    if not path:
        return
    for raw in Path(path).read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        key, value = line.split("=", 1)
        key = key.strip()
        if not key or not key.replace("_", "").isalnum():
            continue
        value = value.strip().strip("\"")
        # The deployment file is the explicit operator-provided source; it may
        # replace a stale environment value left by an older image.
        os.environ[key] = value


def config_from_environment() -> DeepSeekHarnessConfig:
    """Read the harness configuration this deployment launched with.

    The values are required: a service that starts without a model route would
    accept work and fail every task, which is harder to diagnose than refusing
    to start.
    """

    def required(name: str) -> str:
        value = os.environ.get(name, "").strip()
        if not value:
            raise RuntimeError(f"dsh service requires {name} in the environment")
        return value

    def optional(name: str) -> str | None:
        value = os.environ.get(name, "").strip()
        return value or None

    raw_patches = os.environ.get("DSH_PATCHES", "")
    patches = tuple(p.strip() for p in raw_patches.split(":") if p.strip())
    request_budget = float(os.environ.get("DSH_REQUEST_TIMEOUT_SECONDS", "30"))
    if not math.isfinite(request_budget) or request_budget <= 0:
        raise ValueError("DSH_REQUEST_TIMEOUT_SECONDS must be finite and positive")
    history_budget = float(os.environ.get("DSH_HISTORY_IMPORT_TIMEOUT_SECONDS", "300"))
    if not math.isfinite(history_budget) or history_budget <= 0:
        raise ValueError("DSH_HISTORY_IMPORT_TIMEOUT_SECONDS must be finite and positive")
    web = os.environ.get("DSH_WEB_WORKER") == "1"
    return DeepSeekHarnessConfig(
        session_runtime=True,
        cwd=required("DSH_ATTACHED_CWD") if web else None,
        provider=required("LLM_PROVIDER"),
        model=required("LLM_MODEL"),
        dsh_bin=optional("DSH_BIN"),
        profile=optional("DSH_PROFILE") or "sdk",
        patches=patches,
        dsh_home=optional("DSH_HOME"),
        base_url=optional("LLM_BASE_URL") if web else required("LLM_BASE_URL"),
        api_key=optional("LLM_API_KEY") if web else required("LLM_API_KEY"),
        initialize_timeout_seconds=float(
            os.environ.get("DSH_INITIALIZE_TIMEOUT", "300")
        ),
        request_timeout_seconds=request_budget,
        history_import_timeout_seconds=history_budget,
    )


def _handler(service: HarnessService) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def setup(self) -> None:
            super().setup()
            self.connection.settimeout(30)

        def _authorized(self) -> bool:
            token = service._web_token if self.path == "/internal/web" else service._api_token
            if not token:
                self.close_connection = True
                self._reply(
                    503,
                    {"error": {"message": "service authentication is not configured"}},
                )
                return False
            if not hmac.compare_digest(
                self.headers.get("Authorization", ""), f"Bearer {token}"
            ):
                self.close_connection = True
                self._reply(
                    401, {"error": {"message": "Bearer authentication required"}}
                )
                return False
            return True

        def log_message(self, format: str, *args: Any) -> None:
            print(f"dsh-service: {format % args}", flush=True)

        def _reply(self, status: int, body: dict[str, Any]) -> None:
            payload = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(payload)))
            if self.close_connection:
                self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(payload)

        def _body_length(self, maximum_bytes: int) -> int:
            if self.headers.get_all("Transfer-Encoding"):
                raise ValueError("Transfer-Encoding is not supported")
            lengths = self.headers.get_all("Content-Length", [])
            if len(lengths) != 1 or not lengths[0].isascii() or not lengths[0].isdecimal():
                raise ValueError("exactly one valid Content-Length is required")
            length = int(lengths[0])
            if length < 1:
                raise ValueError("request body must not be empty")
            if length > maximum_bytes:
                raise _RequestTooLarge(maximum_bytes)
            return length

        def _body(self, length: int) -> dict[str, Any]:
            # The budget is for the whole read, not renewed by each chunk.
            timeout = self.connection.gettimeout()
            deadline = time.monotonic() + (timeout or 30)
            payload = bytearray()
            try:
                while len(payload) < length:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise TimeoutError("request body read timed out")
                    self.connection.settimeout(remaining)
                    chunk = self.rfile.read1(min(length - len(payload), 64 * 1024))
                    if not chunk:
                        raise ValueError("request body is incomplete")
                    payload.extend(chunk)
            finally:
                self.connection.settimeout(timeout)
            parsed = json.loads(payload)
            if not isinstance(parsed, dict):
                raise ValueError("request body must be a JSON object")
            return parsed

        def _start_run(self) -> tuple[dict[str, Any], str]:
            length = self._body_length(service._max_run_request_bytes)
            service._reserve_reading_run(length)
            try:
                body = self._body(length)
                if body.get("protocol_version") != "2.0":
                    raise ValueError("protocol_version must be 2.0")
                task = body.get("task")
                if not isinstance(task, dict):
                    raise ValueError("missing task object")
                if not isinstance(task.get("request_id"), str) or not task["request_id"].strip():
                    raise ValueError("task.request_id is required")
                return task, service.start_run(task, request_bytes=length)
            finally:
                service._release_reading_run(length)

        def do_GET(self) -> None:  # noqa: N802 - name fixed by BaseHTTPRequestHandler
            if self.path == "/healthz":
                # Liveness only: this process is answering. It says nothing about
                # whether a run could complete, which is what /readyz reports.
                self._reply(200, {"status": "ok", "protocol_version": "2.0"})
                return
            if self.path == "/readyz":
                ready, report = service.readiness()
                self._reply(200 if ready else 503, report)
                return
            if not self._authorized():
                return
            if self.path == "/v1/capabilities":
                features = ["history-timeline-v1"] if service.timeline_available({}) else []
                limits = {"max_run_request_bytes": service._max_run_request_bytes}
                if service.replay_concurrency_available({}):
                    features.append(_REPLAY_CONCURRENCY_CAPABILITY)
                    limits.update({f"max_{key}": cap for key, cap in service._replay_limits().items()})
                try:
                    harness = service._ensure_started({})
                except _InputCapacityUnavailable:
                    self._reply(503, {"error": {"message": "no runtime slot available"}})
                    return
                if service._per_session:
                    limits.update(max_runtimes=service._max_runtimes, max_sessions_per_runtime=1)
                if _HISTORY_REUSE_CAPABILITY in getattr(harness, "capabilities", []):
                    features.append(_HISTORY_REUSE_CAPABILITY)
                if _REPLAY_CONCURRENCY_CAPABILITY in features and service._supports_history_seed(harness):
                    features.append(_HISTORY_SEED_CAPABILITY)
                    if _HISTORY_SNAPSHOT_CAPABILITY in harness.capabilities:
                        features.append(_HISTORY_SNAPSHOT_CAPABILITY)
                    limits.update(max_sessions_per_runtime=service._max_sessions_per_runtime,
                                  max_pending_run_bytes=service._max_pending_run_bytes,
                                  max_reading_run_bytes=service._max_reading_run_bytes)
                self._reply(200, {"protocol_version": "2.0", "limits": limits, "features": features})
                return
            if self.path.startswith("/v1/runs/"):
                run_id = self.path.rsplit("/", 1)[-1]
                state = service.run_state(run_id)
                if state is None:
                    self._reply(404, {"error": {"message": "run not found"}})
                    return
                self._reply(200, state)
                return
            self._reply(404, {"error": {"message": f"no route for {self.path}"}})

        def _follow_web(self, client: Any, body: dict[str, Any]) -> None:
            stream = client.request("web/follow", body, response_model=_JsonObjectResponse).model_dump()
            self.close_connection = True
            try:
                self.send_response(200)
                self.send_header("Content-Type", "application/x-ndjson")
                self.send_header("Connection", "close")
                self.end_headers()
                while service._accepting_runs:
                    frame = client.request("web/next", stream, response_model=_JsonObjectResponse).model_dump()
                    data = b"" if frame.get("heartbeat") else json.dumps(frame).encode()
                    self.wfile.write(data + b"\n")
                    if frame.get("done"):
                        return
            except (OSError, RuntimeError, HarnessError):
                # The HTTP response has started. EOF tells the caller to reconnect.
                return
            finally:
                try:
                    client.request("web/close", stream, response_model=_JsonObjectResponse)
                except (OSError, RuntimeError, HarnessError):
                    pass  # The worker exited; it owns stream teardown on shutdown.

        def do_POST(self) -> None:  # noqa: N802 - name fixed by BaseHTTPRequestHandler
            if not self._authorized():
                return
            try:
                if self.path == "/internal/web" and service._web:
                    body = self._body(self._body_length(service._max_run_request_bytes))
                    with service.web_owner(body.get("sessionId")) as harness:
                        if body.get("stream") is True:
                            self._follow_web(harness.client, body)
                            return
                        result = harness.client.request("web/invoke", body, response_model=_JsonObjectResponse)
                        response = result.model_dump()
                        try:
                            self._reply(200, response)
                        finally:
                            # A disconnected browser is not a cancellation. Keep
                            # the process pinned until the accepted work settles.
                            if body.get("endpoint") == "session/prompt" and response.get("ok"):
                                self.close_connection = True
                                while service._accepting_runs:
                                    idle = harness.client.request("web/idle", {}, response_model=_JsonObjectResponse)
                                    if idle.model_dump().get("idle"):
                                        break
                    return
                if self.path == "/v1/runs":
                    task, run_id = self._start_run()
                    self._reply(
                        202,
                        {
                            "protocol_version": "2.0",
                            "status": "accepted",
                            "run_id": run_id,
                            "request_id": task["request_id"],
                        },
                    )
                    return
                if self.path.startswith("/v1/runs/") and self.path.endswith("/cancel"):
                    run_id = self.path.split("/")[3]
                    if not service.cancel(run_id):
                        self._reply(404, {"error": {"message": "run not found"}})
                        return
                    state = service.run_state(run_id)
                    self._reply(200, {"run_id": run_id, "status": state["status"]})
                    return
                self._reply(404, {"error": {"message": f"no route for {self.path}"}})
            except _RequestTooLarge as error:
                self.close_connection = True
                self._reply(413, {"error": {
                    "message": str(error), "max_request_bytes": error.maximum_bytes,
                }})
            except _InputCapacityUnavailable as error:
                self.close_connection = True
                self._reply(429, {"error": {
                    "message": str(error), "code": "run_input_capacity", "retryable": True,
                }, "accepted": False})
            except HarnessError:
                self.close_connection = True
                self._reply(503, {"error": {"message": "Session runtime unavailable"}})
            except TimeoutError:
                self.close_connection = True
                self._reply(408, {"error": {"message": "request body read timed out"}})
            except _RequestConflict as error:
                self.close_connection = True
                self._reply(409, {"error": {"message": str(error)}})
            except (ValueError, UnicodeDecodeError) as error:
                self.close_connection = True
                self._reply(400, {"error": {"message": str(error)}})
            except RuntimeError as error:
                # A cancellation the harness could not confirm is a failed
                # request, never a success response.
                self._reply(500, {"error": {"message": str(error)}})

    return Handler


class _HttpSink:
    """Send authenticated reports only to deployment-approved targets."""

    def __init__(
        self, kind: str = "event", *, allowed_env: str | None = None,
        token_env: str | None = None,
    ) -> None:
        if kind not in {"event", "result"}:
            raise ValueError("report kind must be event or result")
        self.kind = kind
        raw = os.environ.get(
            allowed_env or (
                "DSH_EVENT_CALLBACK_URLS"
                if kind == "event"
                else "DSH_RESULT_CALLBACK_BASES"
            ),
            "",
        )
        if kind == "result" and not raw:
            raw = os.environ.get("PIPELINE_EXEC_ENDPOINT", "")
        self._allowed = tuple(
            item.strip().rstrip("/") for item in raw.split(",") if item.strip()
        )
        self._token = os.environ.get(
            token_env or ("AUTOEVAL_CALLBACK_TOKEN" if kind == "event" else "PIPELINE_API_TOKEN"),
            "",
        ).strip()

    @staticmethod
    def _url(url: str) -> Any:
        parsed = urlsplit(url)
        if parsed.scheme not in {"http", "https"} or not parsed.hostname:
            raise ValueError("callback target must be an http(s) URL")
        if parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise ValueError(
                "callback target must not carry credentials, a query or a fragment"
            )
        _ = parsed.port
        return parsed

    def validate_target(self, url: str) -> None:
        target = self._url(url)

        def origin(part: SplitResult) -> tuple[str, str | None, int]:
            port = part.port or (443 if part.scheme == "https" else 80)
            return (part.scheme, part.hostname, port)

        for allowed in self._allowed:
            base = self._url(allowed)
            if origin(target) != origin(base):
                continue
            if self.kind == "event" and target.path.rstrip("/") == base.path.rstrip(
                "/"
            ):
                return
            relative = target.path.removeprefix(base.path.rstrip("/"))
            if self.kind == "result" and (
                target.path.startswith(base.path.rstrip("/") + "/")
                and relative.startswith("/jobs/")
                and relative.endswith("/backend-result")
                and len(relative.split("/")) == 4
                and relative.split("/")[2] not in {"", ".", ".."}
            ):
                return
        raise ValueError(
            f"{self.kind} callback target is not approved by the deployment"
        )

    def post(self, url: str, payload: Any, timeout: float) -> dict[str, Any] | None:
        body = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
        return self._request(url, timeout, body=body)

    def receipt(self, url: str, query: dict[str, str], timeout: float) -> dict[str, Any] | None:
        if self.kind != "event":
            raise ValueError("only event callbacks provide receipts")
        return self._request(url, timeout, query=query)

    def _request(
        self, url: str, timeout: float, *, body: bytes | None = None,
        query: dict[str, str] | None = None,
    ) -> dict[str, Any] | None:
        import urllib.error
        import urllib.request

        self.validate_target(url)

        class _NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(
                self, request, response, code, message, headers, new_url
            ):
                return None

        if query is not None:
            url = f"{url}?{urlencode(query)}"
        headers = {"Content-Type": "application/json"}
        if self._token:
            headers["Authorization"] = f"Bearer {self._token}"
        request = urllib.request.Request(url, data=body, headers=headers)
        opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}), _NoRedirect()
        )
        try:
            with opener.open(request, timeout=timeout) as response:
                raw = response.read(65_537)
                if len(raw) > 65_536:
                    raise RuntimeError("callback response exceeds the acknowledgment limit")
                if self.kind != "event" or not raw:
                    return None
                try:
                    parsed = json.loads(raw)
                except ValueError:
                    return None  # Older approved receivers may return an empty or plain-text 2xx.
                return parsed if isinstance(parsed, dict) else None
        except urllib.error.HTTPError as error:
            raise RuntimeError(f"callback answered HTTP {error.code}") from error


def http_sink(kind: str = "event") -> _HttpSink:
    """Create a report sender from the deployment's target and credential settings."""
    return _HttpSink(kind)


def private_server(path: Path, service: HarnessService) -> ThreadingHTTPServer:
    """Bind only inside the Web host's private directory; never replace an existing socket."""
    if not path.is_absolute() or path.parent.resolve() != path.parent:
        raise ValueError("HTTP socket requires a private absolute directory")
    parent = path.parent.stat()
    if (not stat.S_ISDIR(parent.st_mode) or parent.st_uid != os.geteuid() or parent.st_mode & 0o077):
        raise ValueError("HTTP socket requires a private directory owned by this user")
    if not service._web_token or not service._api_token or service._web_token == service._api_token:
        raise ValueError("Web and SDK need separate credentials")

    class PrivateServer(ThreadingHTTPServer):
        address_family = socket.AF_UNIX
        request_queue_size = 512

        def server_bind(self) -> None:
            socketserver.TCPServer.server_bind(self)
            self.server_name, self.server_port = "localhost", 0
            path.chmod(0o600)

    return PrivateServer(str(path), _handler(service))


def serve(host: str, port: int, *, unix_socket: str | None = None) -> None:
    """Run the harness service until the process is stopped."""
    _load_deployment_file()
    if not os.environ.get("DSH_SERVICE_TOKEN", "").strip():
        raise RuntimeError("dsh service requires DSH_SERVICE_TOKEN in the environment")
    if (os.environ.get("DSH_WEB_WORKER") == "1") != bool(unix_socket):
        raise ValueError("Web workers require a private HTTP socket")
    service = HarnessService(
        config_from_environment(),
        result_callback=http_sink("result"),
        event_callback=http_sink("event"),
    )
    server = private_server(Path(unix_socket), service) if unix_socket else ThreadingHTTPServer((host, port), _handler(service))
    print("dsh-service: listening on private socket" if unix_socket else f"dsh-service: listening on {host}:{port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        service.close()


def main() -> int:
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--unix-socket")
    args = parser.parse_args()
    serve(args.host, args.port, unix_socket=args.unix_socket)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
