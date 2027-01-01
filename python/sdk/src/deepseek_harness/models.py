from __future__ import annotations

from dataclasses import dataclass
from typing import Annotated, Literal, TypeAlias

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

JsonScalar: TypeAlias = str | int | float | bool | None
JsonValue: TypeAlias = JsonScalar | dict[str, "JsonValue"] | list["JsonValue"]
JsonObject: TypeAlias = dict[str, JsonValue]


@dataclass(slots=True)
class Notification:
    method: str
    payload: JsonObject


@dataclass(slots=True)
class IncomingRequest:
    id: str | int
    method: str
    payload: JsonObject


class ServerInfo(BaseModel):
    name: str | None = None
    version: str | None = None


class RuntimeFeatures(BaseModel):
    """Optional features the composed runtime reported as actually mounted."""

    memory: bool
    decisions: bool


class RuntimeMemoryConfiguration(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", frozen=True)

    enabled: bool
    mode: Literal["off", "shadow", "active"]
    admission: Literal["explicit", "user-message", "compaction"]
    executionAdmission: Literal["off", "verified"]
    historyRetainTokens: Annotated[int, Field(gt=0)] | None


class RuntimeJevConfiguration(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", frozen=True)

    enabled: bool
    mode: Literal["off", "shadow", "active"]
    selection: Literal["rank", "threshold"]
    minRelevance: Annotated[float, Field(ge=0, le=1)]


class RuntimeConfiguration(BaseModel):
    """Resolved settings reported by the runtime's mounted feature plugins."""

    model_config = ConfigDict(strict=True, extra="forbid", frozen=True)

    version: Literal[1]
    memory: RuntimeMemoryConfiguration | None = None
    jev: RuntimeJevConfiguration | None = None

    def reported_settings(self) -> JsonObject:
        """Omit absent plugins, but keep settings explicitly reported as null."""
        return self.model_dump(mode="json", exclude_unset=True)


class InitializedRuntimeRoute(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", frozen=True)

    provider: Annotated[str, Field(min_length=1)]
    model: Annotated[str, Field(min_length=1)]
    outputBudget: Annotated[int, Field(gt=0)] | None = None


class DeploymentFacts(BaseModel):
    """Artifact identity and configuration reported by the launched Node runtime."""

    model_config = ConfigDict(strict=True, extra="forbid", frozen=True)

    version: Literal[1]
    instanceId: Annotated[str, Field(pattern=r"^[A-Za-z0-9_.-]{1,128}$")]
    sourceCommit: Annotated[str, Field(pattern=r"^(?:[0-9a-f]{40}|[0-9a-f]{64}|unverified)$")]
    worktreeState: Literal["clean", "dirty", "unknown"]
    artifactDigest: Annotated[str, Field(pattern=r"^(?:[0-9a-f]{64}|unverified)$")]
    historyMode: Literal["native", "continuum-active"]
    runtimeConfiguration: RuntimeConfiguration | None = None
    initializedRoute: InitializedRuntimeRoute


class InitializeResponse(BaseModel):
    serverInfo: ServerInfo | None = None
    # Capability tokens the runtime offers (for example request-view/dispatch-v1).
    # An older runtime omits the member, so absence means "no optional surfaces".
    capabilities: list[str] | None = None
    # Features the runtime reported from its live composition. An older runtime
    # omits the member, so absence means the features are unknown, never on.
    runtimeFeatures: RuntimeFeatures | None = None
    runtimeConfiguration: RuntimeConfiguration | None = None
    deploymentFacts: DeploymentFacts | None = None

    @field_validator("deploymentFacts", mode="before")
    @classmethod
    def supported_deployment_facts(cls, value: object) -> DeploymentFacts | None:
        """Ignore absent, unsupported, or malformed optional deployment reports."""
        if not isinstance(value, dict) or type(value.get("version")) is not int or value["version"] != 1:
            return None
        try:
            return DeploymentFacts.model_validate(value)
        except ValidationError:
            return None

    @field_validator("runtimeConfiguration", mode="before")
    @classmethod
    def supported_runtime_configuration(cls, value: object) -> RuntimeConfiguration | None:
        """Keep older clients usable when optional facts are absent or unsupported."""
        if not isinstance(value, dict) or type(value.get("version")) is not int or value["version"] != 1:
            return None
        try:
            configuration = RuntimeConfiguration.model_validate(value)
        except ValidationError:
            return None
        return configuration if configuration.memory is not None or configuration.jev is not None else None
