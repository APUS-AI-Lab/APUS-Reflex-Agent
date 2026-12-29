"""Verify the workspace build manifest for the SDK runtime entry."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import stat
from pathlib import Path
from typing import TypedDict


class ArtifactIdentity(TypedDict):
    sourceCommit: str
    worktreeState: str
    artifactDigest: str


_MANIFEST_NAME = "runtime-build-manifest.json"
_HEX_DIGEST = re.compile(r"[0-9a-f]{64}")
_SOURCE_COMMIT = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})")
_INVALID_PATH_CHAR = re.compile(r"[\\:\x00-\x1f]")


def read_artifact_identity(
    runtime_entry: str | None, manifest_name: str, declared_digest: str,
) -> ArtifactIdentity:
    """Report verified byte identity only when the manifest covers the SDK launch entry."""
    unknown: ArtifactIdentity = {
        "sourceCommit": "unverified", "worktreeState": "unknown", "artifactDigest": "unverified",
    }
    if not runtime_entry or not manifest_name:
        return unknown
    try:
        return _verify(runtime_entry, Path(manifest_name).expanduser(), declared_digest)
    except (OSError, ValueError, RuntimeError):
        return unknown


def _verify(runtime_entry: str, path: Path, declared_digest: str) -> ArtifactIdentity:
    if path.name != _MANIFEST_NAME or path.parent.name != ".artifacts":
        raise ValueError("invalid runtime manifest location")
    root = path.parent.parent.resolve(strict=True)
    canonical = root / ".artifacts" / _MANIFEST_NAME
    if canonical.resolve(strict=True) != canonical or not canonical.is_file():
        raise ValueError("invalid runtime manifest file")
    manifest = json.loads(canonical.read_text(encoding="utf-8"))
    if (not isinstance(manifest, dict)
            or set(manifest) != {"version", "files", "sourceCommit", "worktreeState", "artifactDigest"}
            or type(manifest["version"]) is not int or manifest["version"] != 1):
        raise ValueError("invalid runtime manifest fields")
    commit, state, expected = manifest["sourceCommit"], manifest["worktreeState"], manifest["artifactDigest"]
    if ((commit is not None and (not isinstance(commit, str) or not _SOURCE_COMMIT.fullmatch(commit)))
            or state not in ("clean", "dirty", "unknown") or (commit is None and state != "unknown")
            or not isinstance(expected, str) or not _HEX_DIGEST.fullmatch(expected)
            or (declared_digest and (not _HEX_DIGEST.fullmatch(declared_digest)
                                     or not hmac.compare_digest(expected, declared_digest)))):
        raise ValueError("invalid runtime manifest identity")
    files = manifest["files"]
    if (not isinstance(files, list) or not files or not all(isinstance(file, str) for file in files)
            or files != sorted(set(files), key=lambda file: file.encode("utf-16-be"))):
        raise ValueError("invalid runtime manifest file list")
    entry = Path(runtime_entry).expanduser().resolve(strict=True).relative_to(root).as_posix()
    if entry not in files:
        raise ValueError("runtime manifest does not cover the SDK launch entry")

    digest = hashlib.sha256()
    for name in files:
        if (_INVALID_PATH_CHAR.search(name) or name.startswith(".artifacts/")
                or any(part in ("", ".", "..") for part in name.split("/"))):
            raise ValueError("invalid runtime artifact path")
        artifact = root / name
        if artifact.resolve(strict=True) != artifact or not artifact.is_file():
            raise ValueError("runtime artifact must be a regular file under its root")
        encoded = name.encode("utf-8")
        with artifact.open("rb") as file:
            info = os.fstat(file.fileno())
            if not stat.S_ISREG(info.st_mode):
                raise ValueError("runtime artifact must be a regular file")
            # Match the build tool's UTF-8 path and content byte framing.
            digest.update(f"{len(encoded)}:".encode("ascii"))
            digest.update(encoded)
            digest.update(f"{info.st_size}:".encode("ascii"))
            read = 0
            while block := file.read(1024 * 1024):
                digest.update(block)
                read += len(block)
            if read != info.st_size:
                raise ValueError("runtime artifact size changed during verification")
    if not hmac.compare_digest(digest.hexdigest(), expected):
        raise ValueError("runtime artifact digest mismatch")
    return {"sourceCommit": commit or "unverified", "worktreeState": state, "artifactDigest": expected}
