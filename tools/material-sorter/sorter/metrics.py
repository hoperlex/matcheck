from collections import Counter
from math import sqrt

import numpy as np
from sklearn.metrics import f1_score

from .dataset import Dataset
from .model import Calibration
from .probabilities import Scores, probabilities


def ratio(numerator: int, denominator: int) -> float | None:
    return numerator / denominator if denominator else None


def wilson_interval(correct: int, total: int) -> list[float] | None:
    if not total:
        return None
    z = 1.96
    proportion = correct / total
    denominator = 1 + z ** 2 / total
    center = (proportion + z ** 2 / (2 * total)) / denominator
    margin = z * sqrt(proportion * (1 - proportion) / total + z ** 2 / (4 * total ** 2)) / denominator
    return [max(0.0, center - margin), min(1.0, center + margin)]


def probability_metrics(scores: Scores, expected: np.ndarray) -> dict:
    if not len(expected):
        return {"scoredRows": 0, "logLoss": None, "brier": None, "ece10": None, "reliabilityBins": []}
    correct = scores.argmax(axis=1) == expected
    confidence = scores.max(axis=1)
    bins = np.minimum((confidence * 10).astype(int), 9)
    ece = 0.0
    reliability = []
    for index in range(10):
        selected = bins == index
        count = int(selected.sum())
        mean_confidence = float(confidence[selected].mean()) if count else None
        accuracy = float(correct[selected].mean()) if count else None
        if count:
            ece += abs(accuracy - mean_confidence) * count / len(expected)
        reliability.append({"from": index / 10, "to": (index + 1) / 10, "count": count,
                            "accuracy": accuracy, "meanConfidence": mean_confidence})
    true_probabilities = scores[np.arange(len(expected)), expected]
    return {
        "scoredRows": len(expected),
        "logLoss": float(-np.log(np.maximum(true_probabilities, np.finfo(float).tiny)).mean()),
        "brier": float(np.mean(np.square(scores).sum(axis=1) + 1 - 2 * true_probabilities)),
        "ece10": ece,
        "reliabilityBins": reliability,
    }


def evaluate(dataset: Dataset, logits: Scores, policy: Calibration) -> dict:
    codes = dataset.codes
    code_index = {code: index for index, code in enumerate(codes)}
    parents = dataset.directory.parents
    test = dataset.holdouts["test"]
    expected_codes = [example.code for example in test]
    expected = np.array([code_index[code] for code in expected_codes], dtype=np.intp)
    scored = np.isfinite(logits).all(axis=1)
    scores = probabilities(logits[scored], policy.temperature)
    confidence = np.full(len(test), -1.0)
    confidence[scored] = scores.max(axis=1)
    predicted = np.full(len(test), -1, dtype=np.intp)
    predicted[scored] = scores.argmax(axis=1)
    predicted_codes = [codes[index] if index >= 0 else "" for index in predicted]
    correct = predicted == expected
    correct_class = np.array([parents.get(code) == parents[actual] for code, actual in zip(predicted_codes, expected_codes)],
                             dtype=bool)

    def at_threshold(threshold: float | None) -> dict:
        accepted = confidence >= threshold if threshold is not None else np.zeros(len(test), dtype=bool)
        count = int(accepted.sum())
        right = int(correct[accepted].sum())
        return {"threshold": threshold, "accepted": count, "coverage": ratio(count, len(test)),
                "undefinedShare": ratio(len(test) - count, len(test)),
                "subclassAccuracy": ratio(right, count), "subclassAccuracyWilson95": wilson_interval(right, count),
                "classAccuracy": ratio(int(correct_class[accepted].sum()), count)}

    parts = {"train": dataset.train, **dataset.holdouts}
    counts = {part: Counter(example.code for example in examples) for part, examples in parts.items()}
    per_subclass = []
    accepted = confidence >= policy.threshold if policy.threshold is not None else np.zeros(len(test), dtype=bool)
    for code in sorted(parents):
        selected = expected == code_index.get(code, -1)
        accepted_here = accepted & selected
        per_subclass.append({
            "subclassCode": code,
            **{part: counter[code] for part, counter in counts.items()},
            "accepted": int(accepted_here.sum()),
            "top1Accuracy": ratio(int((selected & correct).sum()), int(selected.sum())),
            "acceptedAccuracy": ratio(int((accepted_here & correct).sum()), int(accepted_here.sum())),
        })

    top3 = np.argsort(-scores, axis=1, kind="stable")[:, :3]
    missing = len(test) - int(scored.sum())
    return {
        "split": {part: len(examples) for part, examples in parts.items()},
        "duplicatesRemoved": dataset.duplicates,
        "inactiveRowsSkipped": dataset.inactive,
        "activeSubclasses": len(parents),
        "missingActiveSubclasses": sorted(parents.keys() - set(codes)),
        "test": {
            "subclassAccuracy": ratio(int(correct.sum()), len(test)),
            "classAccuracy": ratio(int(correct_class.sum()), len(test)),
            "macroF1": float(f1_score(expected_codes, predicted_codes, labels=sorted(set(expected_codes)),
                                      average="macro", zero_division=0)) if test else None,
            "subclassTop3Accuracy": ratio(int(np.any(top3 == expected[scored, None], axis=1).sum()), len(test)),
            "subclassesWithTestRows": len(set(expected_codes)),
            "noProbabilityRows": missing,
            "calibrationBefore": probability_metrics(probabilities(logits[scored], 1.0), expected[scored]),
            "calibrationAfter": probability_metrics(scores, expected[scored]),
            "atThreshold": at_threshold(policy.threshold),
            "riskCoverage": [at_threshold(value) for value in (0.0, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95, 0.99, 1.0)],
        },
        "perSubclass": per_subclass,
    }
