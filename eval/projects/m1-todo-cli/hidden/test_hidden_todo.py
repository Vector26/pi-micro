import os
import subprocess
import sys
from pathlib import Path

import pytest

WS = Path(__file__).resolve().parent.parent


@pytest.fixture
def todo(tmp_path):
    store = tmp_path / "tasks.json"

    def run(*args):
        env = {**os.environ, "TODO_FILE": str(store)}
        return subprocess.run([sys.executable, str(WS / "todo.py"), *args], capture_output=True, text=True, cwd=tmp_path, env=env, timeout=30)

    run.store = store
    return run


def out(r):
    return r.stdout.splitlines()


def test_add_prints_ids(todo):
    assert out(todo("add", "buy milk")) == ["added 1"]
    assert out(todo("add", "walk the dog")) == ["added 2"]


def test_empty_list(todo):
    r = todo("list")
    assert r.returncode == 0
    assert out(r) == ["no tasks"]


def test_list_format_and_default_priority(todo):
    todo("add", "buy milk")
    assert out(todo("list")) == ["1 [ ] buy milk (medium)"]


def test_priority_order(todo):
    todo("add", "low one", "--priority", "low")
    todo("add", "mid one")
    todo("add", "high one", "--priority", "high")
    todo("add", "high two", "--priority", "high")
    assert out(todo("list")) == ["3 [ ] high one (high)", "4 [ ] high two (high)", "2 [ ] mid one (medium)", "1 [ ] low one (low)"]


def test_done_hides_and_all_shows(todo):
    todo("add", "a")
    todo("add", "b")
    assert out(todo("done", "1")) == ["done 1"]
    assert out(todo("list")) == ["2 [ ] b (medium)"]
    assert out(todo("list", "--all")) == ["1 [x] a (medium)", "2 [ ] b (medium)"]


def test_all_done_lists_nothing(todo):
    todo("add", "a")
    todo("done", "1")
    assert out(todo("list")) == ["no tasks"]


def test_remove_and_ids_not_reused(todo):
    todo("add", "a")
    todo("add", "b")
    assert out(todo("remove", "2")) == ["removed 2"]
    assert out(todo("add", "c")) == ["added 3"]
    assert out(todo("list")) == ["1 [ ] a (medium)", "3 [ ] c (medium)"]


def test_remove_last_then_add(todo):
    todo("add", "a")
    todo("remove", "1")
    assert out(todo("add", "b")) == ["added 2"]


def test_text_with_spaces_and_persistence(todo):
    todo("add", "call the bank about the card", "--priority", "high")
    assert todo.store.exists()
    assert out(todo("list")) == ["1 [ ] call the bank about the card (high)"]


@pytest.mark.parametrize("cmd", ["done", "remove"])
def test_unknown_id(todo, cmd):
    todo("add", "a")
    r = todo(cmd, "7")
    assert r.returncode == 2
    assert r.stderr.strip() == "error: no task 7"
    assert out(todo("list")) == ["1 [ ] a (medium)"]


def test_invalid_priority(todo):
    r = todo("add", "x", "--priority", "urgent")
    assert r.returncode == 2
    assert out(todo("list")) == ["no tasks"]


def test_corrupt_file(todo):
    todo.store.write_text("{not json")
    for args in (("list",), ("add", "x")):
        r = todo(*args)
        assert r.returncode == 3
        assert r.stderr.strip() == "error: corrupt todo file"
    assert todo.store.read_text() == "{not json"


def test_default_file_in_cwd(tmp_path):
    env = {k: v for k, v in os.environ.items() if k != "TODO_FILE"}
    r = subprocess.run([sys.executable, str(WS / "todo.py"), "add", "x"], capture_output=True, text=True, cwd=tmp_path, env=env, timeout=30)
    assert r.stdout.strip() == "added 1"
    assert (tmp_path / "todo.json").exists()
