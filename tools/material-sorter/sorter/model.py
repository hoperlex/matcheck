import hashlib
import logging
import os
import platform
import sys
import tempfile
from dataclasses import dataclass
from importlib.metadata import version
from pathlib import Path
from typing import Callable

import joblib
import numpy as np
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.pipeline import FeatureUnion

from .dataset import Dataset, Example, json_hash
from .input_text import normalize, resolve_row
from .probabilities import Scores, fit_temperature, pick_threshold, probabilities
from .schema import Alternative, Item, ModelVersion, Row

MODEL_ID = "matcheck-tfidf-logreg"
MODEL_FORMAT = 1
logger = logging.getLogger(__name__)
Scorer = Callable[[list[str]], Scores]


@dataclass
class Classifier:
    features: FeatureUnion
    estimator: LogisticRegression

    @property
    def codes(self) -> list[str]:
        return self.estimator.classes_.tolist()

    def logits(self, names: list[str]) -> Scores:
        scores = np.full((len(names), len(self.codes)), np.nan)
        if names:
            matrix = self.features.transform(names).tocsr()
            supported = np.diff(matrix.indptr) > 0
            if np.any(supported):
                logits = self.estimator.decision_function(matrix[supported])
                if logits.ndim == 1:
                    logits = np.column_stack((np.zeros_like(logits), logits))
                scores[supported] = logits
        return scores


@dataclass(frozen=True)
class Calibration:
    temperature: float
    threshold: float | None
    nominal_target: float
    minimum_accepted: int
    source: str
    calibration_rows: int
    selection_rows: int


@dataclass
class Artifact:
    format_version: int
    runtime: str
    directory_version: str
    parents: dict[str, str]
    split_hash: str
    classifier: Classifier
    calibration: Calibration


def fit_classifier(dataset: Dataset) -> Classifier:
    features = FeatureUnion([
        ("characters", TfidfVectorizer(analyzer="char_wb", ngram_range=(2, 5), max_features=30_000, lowercase=False)),
        ("words", TfidfVectorizer(
            token_pattern=r"(?u)\w+(?:[./,+\-]\w+)*", ngram_range=(1, 2), max_features=15_000, lowercase=False,
        )),
    ])
    matrix = features.fit_transform([normalize(example.name) for example in dataset.train])
    estimator = LogisticRegression(C=4.0, solver="lbfgs", max_iter=400)
    estimator.fit(matrix, [example.code for example in dataset.train])
    return Classifier(features, estimator)


def score_examples(examples: list[Example], scorer: Scorer, code_count: int) -> Scores:
    inputs = [resolve_row(Row(rowKey=str(index), name=example.name))[0] for index, example in enumerate(examples)]
    present = [index for index, name in enumerate(inputs) if name is not None]
    scores = np.full((len(examples), code_count), np.nan)
    for start in range(0, len(present), 500):
        indices = present[start:start + 500]
        names = [inputs[index] for index in indices if inputs[index] is not None]
        scores[indices] = scorer(names)
    return scores


def calibrate(
    dataset: Dataset, logits: dict[str, Scores], target: float, minimum: int, manual: float | None,
) -> Calibration:
    code_index = {code: index for index, code in enumerate(dataset.codes)}

    def labeled(part: str) -> tuple[Scores, np.ndarray]:
        expected = np.array([code_index[example.code] for example in dataset.holdouts[part]], dtype=np.intp)
        scored = np.isfinite(logits[part]).all(axis=1)
        return logits[part][scored], expected[scored]

    calibration_logits, calibration_labels = labeled("calibration")
    selection_logits, selection_labels = labeled("selection")
    temperature = fit_temperature(calibration_logits, calibration_labels)
    threshold = manual
    if threshold is None and len(selection_labels):
        threshold = pick_threshold(probabilities(selection_logits, temperature), selection_labels, target, minimum)
    source = "manual" if manual is not None else "selection" if threshold is not None else "disabled"
    return Calibration(temperature, threshold, target, minimum, source, len(calibration_labels), len(selection_labels))


def runtime_signature() -> str:
    files = ["api.py", "input_text.py", "model.py", "probabilities.py", "schema.py"]
    source = Path(__file__).parent
    hashes = {name: hashlib.sha256((source / name).read_bytes()).hexdigest() for name in files}
    libraries = ["fastapi", "joblib", "numpy", "pydantic", "scikit-learn", "scipy", "threadpoolctl"]
    environment = {name: version(name) for name in libraries}
    return json_hash([platform.python_implementation(), sys.version_info[:2], platform.machine(), hashes, environment])


def save_artifact(artifact: Artifact, path: Path) -> ModelVersion:
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    try:
        with os.fdopen(descriptor, "w+b") as handle:
            joblib.dump(artifact, handle, compress=3)
            handle.flush()
            os.fsync(handle.fileno())
            handle.seek(0)
            digest = hashlib.file_digest(handle, "sha256").hexdigest()
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)
    return ModelVersion(id=MODEL_ID, version=f"sha256:{digest}")


def load_artifact(path: Path) -> tuple[Artifact, ModelVersion]:
    with path.open("rb") as handle:
        digest = hashlib.file_digest(handle, "sha256").hexdigest()
        handle.seek(0)
        artifact = joblib.load(handle)
    if not isinstance(artifact, Artifact) or artifact.format_version != MODEL_FORMAT:
        raise ValueError("Неизвестный формат артефакта")
    if artifact.runtime != runtime_signature():
        raise ValueError("Артефакт требует сборку с тем же кодом, архитектурой и зависимостями")
    if not set(artifact.classifier.codes) <= artifact.parents.keys():
        raise ValueError("Нарушена привязка выходов классификатора к справочнику")
    artifact.classifier.logits(["проверка модели"])
    return artifact, ModelVersion(id=MODEL_ID, version=f"sha256:{digest}")


def classify_rows(artifact: Artifact, rows: list[Row]) -> list[Item]:
    results: dict[str, Item] = {}
    pending: list[tuple[str, str]] = []
    for row in rows:
        name, reason = resolve_row(row)
        if name is None:
            status = "low_confidence" if reason == "below_threshold" else "unclassified"
            results[row.rowKey] = Item(rowKey=row.rowKey, status=status, reason=reason)
        else:
            pending.append((row.rowKey, name))

    if pending:
        try:
            logits = artifact.classifier.logits([name for _, name in pending])
            distributions = probabilities(logits, artifact.calibration.temperature)
            for (key, _), scores in zip(pending, distributions, strict=True):
                results[key] = make_item(artifact, key, scores)
        except Exception as exc:
            logger.error("Inference failed (%s)", type(exc).__name__)
            for key, _ in pending:
                results[key] = Item(rowKey=key, status="error", reason="model_error")
    return [results[row.rowKey] for row in rows]


def make_item(artifact: Artifact, key: str, scores: Scores) -> Item:
    if not np.isfinite(scores).all():
        return Item(rowKey=key, status="low_confidence", reason="below_threshold")
    codes = artifact.classifier.codes
    ranked = np.argsort(-scores, kind="stable")
    best = ranked[0]
    confidence = float(scores[best])
    threshold = artifact.calibration.threshold
    accepted = threshold is not None and confidence >= threshold
    # Для отклонённой строки первое предположение тоже находится в alternatives.
    options = [Alternative(subclassCode=codes[index], confidence=float(scores[index]))
               for index in ranked[int(accepted):]]
    if accepted:
        code = codes[best]
        return Item(rowKey=key, status="classified", subclassCode=code, classCode=artifact.parents[code],
                    confidence=confidence, alternatives=options)
    return Item(rowKey=key, status="low_confidence", confidence=confidence, alternatives=options,
                reason="below_threshold")
