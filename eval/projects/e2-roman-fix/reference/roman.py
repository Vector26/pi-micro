"""Roman numerals for 1..3999."""

_TABLE = [
    (1000, "M"),
    (900, "CM"),
    (500, "D"),
    (400, "CD"),
    (100, "C"),
    (90, "XC"),
    (50, "L"),
    (40, "XL"),
    (10, "X"),
    (9, "IX"),
    (5, "V"),
    (4, "IV"),
    (1, "I"),
]

_VALUES = {"I": 1, "V": 5, "X": 10, "L": 50, "C": 100, "D": 500, "M": 1000}


def to_roman(n):
    if not isinstance(n, int) or n < 1 or n > 3999:
        raise ValueError(f"out of range: {n}")
    out = ""
    for value, numeral in _TABLE:
        while n >= value:
            out += numeral
            n -= value
    return out


def from_roman(s):
    if not isinstance(s, str) or not s or any(ch not in _VALUES for ch in s):
        raise ValueError(f"invalid numeral: {s!r}")
    total = 0
    for i, ch in enumerate(s):
        value = _VALUES[ch]
        if i + 1 < len(s) and _VALUES[s[i + 1]] > value:
            total -= value
        else:
            total += value
    if not 1 <= total <= 3999 or to_roman(total) != s:
        raise ValueError(f"invalid numeral: {s!r}")
    return total
