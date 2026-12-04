import csv
import hashlib
import json
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path

from .input_text import normalize
from .schema import Directory, DirectoryFile

HOLDOUTS = ("calibration", "selection", "test")


@dataclass(frozen=True)
class Example:
    name: str
    code: str

    @property
    def key(self) -> str:
        return hashlib.sha256(self.name.encode()).hexdigest()


@dataclass(frozen=True)
class Dataset:
    directory: Directory
    train: list[Example]
    holdouts: dict[str, list[Example]]
    split_hash: str
    duplicates: int
    inactive: int

    @property
    def codes(self) -> list[str]:
        return sorted({example.code for example in self.train})

    @property
    def holdout(self) -> list[Example]:
        return sorted(
            (example for part in self.holdouts.values() for example in part),
            key=lambda example: example.key,
        )


def json_hash(value: object) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def load_dataset(csv_path: Path, directory_path: Path, seed: int) -> Dataset:
    directory = DirectoryFile.model_validate_json(directory_path.read_bytes()).directory
    active = directory.parents
    known = directory.all_subclass_codes
    names: dict[str, tuple[Example, int]] = {}
    duplicates = inactive = 0

    with csv_path.open(encoding="utf-8-sig", newline="") as source:
        rows = csv.DictReader(source, strict=True)
        if not rows.fieldnames or not {"name", "subclassCode"} <= set(rows.fieldnames):
            raise ValueError("CSV должен содержать колонки name и subclassCode")
        if len(set(rows.fieldnames)) != len(rows.fieldnames):
            raise ValueError("В CSV повторяются заголовки колонок")
        for row in rows:
            line = rows.line_num
            if None in row or row["name"] is None or row["subclassCode"] is None:
                raise ValueError(f"Строка CSV {line}: неверное число полей")
            raw_name = row["name"]
            name = normalize(raw_name)
            code = row["subclassCode"]
            if not name or len(raw_name) > 4096 or len(name) > 4096:
                raise ValueError(f"Строка CSV {line}: пустое или слишком длинное наименование")
            if code not in known:
                raise ValueError(f"Строка CSV {line}: неизвестный код подкласса")
            if code not in active:
                inactive += 1
                continue
            if name in names:
                previous, previous_line = names[name]
                if previous.code != code:
                    raise ValueError(f"Конфликт меток одного наименования в строках {previous_line} и {line}")
                duplicates += 1
                # Стабильный выбор представителя сохраняет исходные разделители для проверки отказов.
                if raw_name >= previous.name:
                    continue
            names[name] = (Example(raw_name, code), line)

    groups: dict[str, list[Example]] = defaultdict(list)
    for example, _ in names.values():
        groups[example.code].append(example)
    if len(groups) < 2:
        raise ValueError("Для обучения нужны наименования как минимум двух действующих подклассов")

    train: list[Example] = []
    holdouts: dict[str, list[Example]] = {name: [] for name in HOLDOUTS}
    for code in sorted(groups):
        examples = sorted(groups[code], key=lambda example: json_hash([seed, normalize(example.name)]))
        per_part = max(1, len(examples) // 10)
        cursor = 0
        for part, minimum_size in (("test", 2), ("selection", 3), ("calibration", 4)):
            if len(examples) >= minimum_size:
                holdouts[part].extend(examples[cursor:cursor + per_part])
                cursor += per_part
        train.extend(examples[cursor:])

    directory_payload = directory.model_dump()
    directory_payload["classes"].sort(key=lambda group: group["code"])
    for group in directory_payload["classes"]:
        group["subclasses"].sort(key=lambda child: child["code"])
    assignments = {
        part: [(example.code, example.name) for example in examples]
        for part, examples in {"train": train, **holdouts}.items()
    }
    return Dataset(directory, train, holdouts, json_hash([directory_payload, seed, assignments]), duplicates, inactive)
