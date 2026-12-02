import subprocess
import sys
from pathlib import Path

import pytest

WS = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(WS))

import calc  # noqa: E402


def err(source):
    with pytest.raises(calc.CalcError) as e:
        calc.run(source)
    return str(e.value)


@pytest.mark.parametrize(
    "src,want",
    [
        ("1 + 2 * 3", [7]),
        ("(1 + 2) * 3", [9]),
        ("7 / 2", [3.5]),
        ("7 // 2", [3]),
        ("-7 // 2", [-4]),
        ("-7 % 3", [2]),
        ("10 - 4 - 3", [3]),
        ("2 ** 3 ** 2", [512]),
        ("-2 ** 2", [-4]),
        ("2 ** -1", [0.5]),
        ("1.5 * 2", [3.0]),
        ("+3 - -2", [5]),
    ],
)
def test_arithmetic(src, want):
    assert calc.run(src) == want


def test_true_division_is_float():
    (v,) = calc.run("4 / 2")
    assert v == 2.0 and isinstance(v, float)
    (w,) = calc.run("4 // 2")
    assert w == 2 and isinstance(w, int)


@pytest.mark.parametrize("src,want", [("1 < 2", [1]), ("2 == 3", [0]), ("1 + 1 == 2", [1]), ("3 >= 3", [1]), ("2 != 2", [0]), ("1 > 2", [0])])
def test_comparisons(src, want):
    assert calc.run(src) == want


def test_comparisons_do_not_chain():
    assert err("1 < 2 < 3").startswith("syntax error")


def test_statements_and_comments():
    assert calc.run("let x = 3; x * x") == [9]
    assert calc.run("let x = 1\nlet x = x + 1\nx") == [2]
    assert calc.run("# comment\n1 # trailing\n\n2") == [1, 2]
    assert calc.run("let a = 5") == []
    assert calc.run("") == []


def test_if_expression():
    assert calc.run("if 1 then 2 else 3") == [2]
    assert calc.run("if 0 then 1 / 0 else 7") == [7], "only the chosen branch runs"
    assert calc.run("if 2 > 1 then 10 else 20 + 1") == [10]
    assert calc.run("(if 0 then 1 else 2) + 1") == [3]


def test_functions():
    assert calc.run("def sq(x) = x * x; sq(4)") == [16]
    assert calc.run("def add(a, b) = a + b; add(2, 3)") == [5]
    assert calc.run("def one() = 1; one()") == [1]
    assert calc.run("def fact(n) = if n <= 1 then 1 else n * fact(n - 1)\nfact(10)") == [3628800]
    assert calc.run("def fib(n) = if n < 2 then n else fib(n - 1) + fib(n - 2); fib(15)") == [610]


def test_scoping():
    assert calc.run("let x = 100; def f(x) = x + 1; f(1); x") == [2, 100]
    assert calc.run("let k = 3; def f(x) = x * k; f(2)") == [6]


def test_builtins():
    assert calc.run("abs(-3); min(3, 1, 2); max(3, 1, 2); sqrt(16)") == [3, 1, 3, 4.0]


def test_deep_recursion_works():
    assert calc.run("def count(n) = if n == 0 then 0 else 1 + count(n - 1); count(150)") == [150]


@pytest.mark.parametrize(
    "src,msg",
    [
        ("x", "undefined name: x"),
        ("nope(1)", "undefined name: nope"),
        ("1 / 0", "division by zero"),
        ("1 // 0", "division by zero"),
        ("5 % 0", "division by zero"),
        ("def f(a) = a; f(1, 2)", "f expects 1 arguments, got 2"),
        ("def g(a, b) = a; g(1)", "g expects 2 arguments, got 1"),
        ("abs(1, 2)", "abs expects 1 arguments, got 2"),
        ("def f(x) = f(x); f(1)", "recursion limit exceeded"),
    ],
)
def test_errors(src, msg):
    assert err(src) == msg


@pytest.mark.parametrize("src", ["1 +", "let = 3", "(1 + 2", "2 $ 3", "if 1 then 2", "def f(x = 1", "1 2"])
def test_syntax_errors(src):
    assert err(src).startswith("syntax error")


def test_calc_error_is_exception():
    assert issubclass(calc.CalcError, Exception)


def cli(tmp_path, source):
    prog = tmp_path / "prog.calc"
    prog.write_text(source)
    return subprocess.run([sys.executable, "-m", "calc", str(prog)], capture_output=True, text=True, cwd=WS, timeout=30)


def test_cli_prints_values(tmp_path):
    r = cli(tmp_path, "let x = 7\nx\nx / 2\n4 / 2")
    assert r.returncode == 0
    assert r.stdout == "7\n3.5\n2.0\n"


def test_cli_error(tmp_path):
    r = cli(tmp_path, "1\n1 / 0\n")
    assert r.returncode == 1
    assert r.stdout == ""
    assert r.stderr.strip() == "error: division by zero"


def test_cli_example():
    r = subprocess.run([sys.executable, "-m", "calc", "examples/fib.calc"], capture_output=True, text=True, cwd=WS, timeout=30)
    assert r.stdout == "610\n61.0\n"
