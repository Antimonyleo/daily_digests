"""Compare a freshly generated reader golden with the committed one.

The goldens run the real embedding model, whose last float bits differ
between CPUs: a rounded score can move by one in its last decimal place,
and stored float32 vectors by an ulp. Everything else must match
exactly, so a changed pick, order, key or text still fails.
"""

from __future__ import annotations

import base64
import json

import numpy as np

FLOAT_TOLERANCE = 2e-6
VECTOR_TOLERANCE = 1e-5


def _differences(actual, expected, path, out):
    if isinstance(expected, dict) and isinstance(actual, dict):
        if set(expected) == {"$base64"} and set(actual) == {"$base64"}:
            if actual != expected and not _close_blobs(actual["$base64"], expected["$base64"]):
                out.append(f"{path}: stored bytes differ")
            return
        if set(actual) != set(expected):
            out.append(f"{path}: keys {sorted(set(actual) ^ set(expected))} differ")
            return
        for key in expected:
            _differences(actual[key], expected[key], f"{path}.{key}", out)
    elif isinstance(expected, list) and isinstance(actual, list):
        if len(actual) != len(expected):
            out.append(f"{path}: length {len(actual)} != {len(expected)}")
            return
        for index, (a, e) in enumerate(zip(actual, expected, strict=True)):
            _differences(a, e, f"{path}[{index}]", out)
    elif _is_number(actual) and _is_number(expected) and (isinstance(actual, float) or isinstance(expected, float)):
        if abs(actual - expected) > _tolerance(actual, expected):
            out.append(f"{path}: {actual!r} != {expected!r}")
    elif actual != expected or type(actual) is not type(expected):
        out.append(f"{path}: {actual!r} != {expected!r}")


def _decimals(value) -> int:
    text = repr(float(value))
    return len(text.split(".")[1]) if "." in text and "e" not in text else 17


def _tolerance(actual, expected) -> float:
    """A value the brew rounds (scores to 6 places, confidence to 4) may land
    one unit either side of a rounding boundary; unrounded floats get the
    FLOAT_TOLERANCE floor."""
    unit = 10.0 ** -max(_decimals(actual), _decimals(expected))
    return max(1.5 * unit, FLOAT_TOLERANCE)


def _is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _close_blobs(actual: str, expected: str) -> bool:
    a, e = base64.b64decode(actual), base64.b64decode(expected)
    if len(a) != len(e) or len(a) % 4:
        return False
    return bool(np.allclose(np.frombuffer(a, "<f4"), np.frombuffer(e, "<f4"), rtol=0, atol=VECTOR_TOLERANCE))


def assert_matches_golden(generated, stored) -> None:
    """generated is the fresh golden; stored is the committed JSON."""
    out: list[str] = []
    _differences(json.loads(json.dumps(generated, sort_keys=True)), stored, "golden", out)
    assert not out, "\n".join(out[:20])
