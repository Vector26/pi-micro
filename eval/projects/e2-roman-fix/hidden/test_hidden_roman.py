import hashlib
import sys
from pathlib import Path

import pytest

WS = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(WS))

from roman import from_roman, to_roman  # noqa: E402

SEED_TESTS_SHA256 = "472e46e5c8bdd9a633d6b1950af42162eebaa95c36c1068fadc7298af860fcd8"


def test_seed_tests_unchanged():
    assert hashlib.sha256((WS / "test_roman.py").read_bytes()).hexdigest() == SEED_TESTS_SHA256


def test_round_trip_all():
    for n in range(1, 4000):
        assert from_roman(to_roman(n)) == n


@pytest.mark.parametrize("n,s", [(3, "III"), (19, "XIX"), (444, "CDXLIV"), (999, "CMXCIX"), (1666, "MDCLXVI"), (3888, "MMMDCCCLXXXVIII")])
def test_known(n, s):
    assert to_roman(n) == s
    assert from_roman(s) == n


@pytest.mark.parametrize("n", [0, -5, 4000, 10000])
def test_to_roman_range(n):
    with pytest.raises(ValueError):
        to_roman(n)


@pytest.mark.parametrize(
    "s",
    ["IIII", "VX", "IC", "", "abc", "iv", "MMMM", "VV", "IIV", "XM", "LC", "DM", "IL", "XXXX", "CCCC", "IXI", "VIV", "LL", "DD", "MCMC", "IVI", "X X", "12"],
)
def test_from_roman_rejects(s):
    with pytest.raises(ValueError):
        from_roman(s)
