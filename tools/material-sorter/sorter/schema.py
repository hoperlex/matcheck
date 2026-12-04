from typing import Annotated, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

Identifier = Annotated[str, StringConstraints(strip_whitespace=False, min_length=1, max_length=128, pattern=r"\S")]
Text = Annotated[str, StringConstraints(max_length=4096)]
Reason = Literal["below_threshold", "not_a_material", "empty_input", "model_error"]
Status = Literal["classified", "low_confidence", "unclassified", "error"]
Probability = Annotated[float, Field(ge=0, le=1)]


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Cell(StrictModel):
    index: Annotated[int, Field(ge=0)]
    column: Annotated[str, StringConstraints(max_length=256)] | None = None
    value: Text


class Row(StrictModel):
    rowKey: Identifier
    name: Text | None = None
    unit: Annotated[str, StringConstraints(max_length=80)] | None = None
    cells: Annotated[list[Cell], Field(max_length=64)] = Field(default_factory=list)


class Request(StrictModel):
    requestId: Identifier
    directoryVersion: Identifier
    rows: Annotated[list[Row], Field(max_length=500)]

    @model_validator(mode="after")
    def unique_row_keys(self) -> Self:
        if len({row.rowKey for row in self.rows}) != len(self.rows):
            raise ValueError("duplicate rowKey")
        return self


class ModelVersion(StrictModel):
    id: str
    version: str


class Alternative(StrictModel):
    subclassCode: Identifier
    confidence: Probability


class Item(StrictModel):
    rowKey: Identifier
    status: Status
    subclassCode: Identifier | None = None
    classCode: Identifier | None = None
    confidence: Probability | None = None
    alternatives: list[Alternative] = Field(default_factory=list)
    reason: Reason | None = None


class Response(StrictModel):
    requestId: Identifier
    directoryVersion: Identifier
    model: ModelVersion
    items: list[Item]


class Subclass(StrictModel):
    code: Identifier
    name: str
    description: str
    active: bool


class MaterialClass(Subclass):
    subclasses: list[Subclass]


class Directory(StrictModel):
    version: Identifier
    classes: list[MaterialClass]

    @model_validator(mode="after")
    def unique_codes(self) -> Self:
        codes = [group.code for group in self.classes]
        codes.extend(child.code for group in self.classes for child in group.subclasses)
        if len(set(codes)) != len(codes):
            raise ValueError("duplicate directory code")
        return self

    @property
    def parents(self) -> dict[str, str]:
        return {
            child.code: group.code
            for group in self.classes if group.active
            for child in group.subclasses if child.active
        }

    @property
    def all_subclass_codes(self) -> set[str]:
        return {child.code for group in self.classes for child in group.subclasses}


class DirectoryFile(StrictModel):
    directory: Directory
