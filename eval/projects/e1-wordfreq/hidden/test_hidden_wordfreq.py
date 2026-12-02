import subprocess
import sys
from pathlib import Path

WS = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(WS))


def run(*args):
    return subprocess.run([sys.executable, str(WS / "wordfreq.py"), *args], capture_output=True, text=True, cwd=WS, timeout=30)


def cw(*a, **k):
    from wordfreq import count_words

    return count_words(*a, **k)


def test_count_basic():
    assert cw("the cat and the hat") == {"the": 2, "cat": 1, "and": 1, "hat": 1}


def test_case_and_punctuation():
    assert cw("Hello, hello! HELLO? world.") == {"hello": 3, "world": 1}


def test_letters_only():
    assert cw("don't stop 123 x2y") == {"don": 1, "t": 1, "stop": 1, "x": 1, "y": 1}


def test_min_len():
    assert cw("a an the then", min_len=3) == {"the": 1, "then": 1}


def test_empty():
    assert cw("") == {}
    assert cw("123 ... !!") == {}


def test_cli_sorted_by_count(tmp_path):
    f = tmp_path / "in.txt"
    f.write_text("b a b c a b")
    r = run(str(f))
    assert r.returncode == 0
    assert r.stdout.splitlines() == ["b 3", "a 2", "c 1"]


def test_cli_ties_alphabetical(tmp_path):
    f = tmp_path / "in.txt"
    f.write_text("zeta Yak xenon YAK")
    assert run(str(f)).stdout.splitlines() == ["yak 2", "xenon 1", "zeta 1"]


def test_cli_top(tmp_path):
    f = tmp_path / "in.txt"
    f.write_text("b a b c a b d")
    assert run(str(f), "--top", "2").stdout.splitlines() == ["b 3", "a 2"]


def test_cli_min_len(tmp_path):
    f = tmp_path / "in.txt"
    f.write_text("a aa aaa aa a a")
    assert run(str(f), "--min-len", "2").stdout.splitlines() == ["aa 2", "aaa 1"]


def test_cli_top_and_min_len(tmp_path):
    f = tmp_path / "in.txt"
    f.write_text("x yy yy zzz zzz zzz w")
    assert run(str(f), "--min-len", "2", "--top", "1").stdout.splitlines() == ["zzz 3"]


def test_cli_missing_file():
    r = run("no_such_file.txt")
    assert r.returncode == 1
    assert r.stderr.strip() == "error: file not found: no_such_file.txt"
    assert r.stdout == ""
