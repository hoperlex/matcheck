import numpy as np
from numpy.typing import NDArray
from scipy.optimize import minimize_scalar
from scipy.special import logsumexp

Scores = NDArray[np.float64]
MIN_CALIBRATION = 20


def probabilities(logits: Scores, temperature: float) -> Scores:
    scaled = logits / temperature
    return np.exp(scaled - logsumexp(scaled, axis=1, keepdims=True))


def fit_temperature(logits: Scores, expected: NDArray[np.intp]) -> float:
    if len(expected) < MIN_CALIBRATION or len(np.unique(expected)) < 2:
        return 1.0

    def loss(log_temperature: float) -> float:
        scaled = logits / np.exp(log_temperature)
        return float(np.mean(logsumexp(scaled, axis=1) - scaled[np.arange(len(expected)), expected]))

    result = minimize_scalar(loss, bounds=(np.log(0.05), np.log(20.0)), method="bounded")
    return float(np.exp(result.x)) if result.success and result.fun < loss(0.0) else 1.0


def pick_threshold(scores: Scores, expected: NDArray[np.intp], target: float, min_accepted: int) -> float | None:
    if len(expected) < min_accepted:
        return None
    confidence = scores.max(axis=1)
    order = np.argsort(-confidence, kind="stable")
    ranked = confidence[order]
    ends_of_ties = np.flatnonzero(np.r_[ranked[1:] != ranked[:-1], True])
    correct = np.cumsum(scores.argmax(axis=1)[order] == expected[order])
    accepted = ends_of_ties + 1
    valid = ends_of_ties[(accepted >= min_accepted) & (correct[ends_of_ties] / accepted >= target)]
    return float(ranked[valid[-1]]) if len(valid) else None
