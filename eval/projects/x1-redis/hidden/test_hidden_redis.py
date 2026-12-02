"""Hidden tests for x1-redis: a real server process per test, spoken to over RESP on a socket."""
import os
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

WS = Path(__file__).resolve().parent.parent
WRONGTYPE = "WRONGTYPE Operation against a key holding the wrong kind of value"
NOT_INT = "ERR value is not an integer or out of range"
_state = {"dead": None}


class Err(str):
    pass


def enc(args):
    out = [b"*%d\r\n" % len(args)]
    for a in args:
        b = a if isinstance(a, bytes) else str(a).encode()
        out.append(b"$%d\r\n%s\r\n" % (len(b), b))
    return b"".join(out)


class Client:
    def __init__(self, port, timeout=3.0):
        self.s = socket.create_connection(("127.0.0.1", port), timeout=timeout)
        self.buf = b""

    def send(self, data):
        self.s.sendall(data)

    def cmd(self, *args):
        self.send(enc(args))
        return self.read()

    def _fill(self):
        chunk = self.s.recv(65536)
        if not chunk:
            raise ConnectionError("server closed the connection")
        self.buf += chunk

    def _line(self):
        while b"\r\n" not in self.buf:
            self._fill()
        line, self.buf = self.buf.split(b"\r\n", 1)
        return line

    def read(self):
        line = self._line()
        t, rest = line[:1], line[1:]
        if t == b"+":
            return rest.decode()
        if t == b"-":
            return Err(rest.decode())
        if t == b":":
            return int(rest)
        if t == b"$":
            n = int(rest)
            if n < 0:
                return None
            while len(self.buf) < n + 2:
                self._fill()
            data, self.buf = self.buf[:n], self.buf[n + 2 :]
            return data
        if t == b"*":
            n = int(rest)
            return None if n < 0 else [self.read() for _ in range(n)]
        raise AssertionError(f"not a RESP reply: {line!r}")

    def close(self):
        self.s.close()


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Server:
    def __init__(self, data_dir):
        self.dir = data_dir
        self.proc = None
        self.clients = []
        self.start()

    def start(self):
        if _state["dead"]:
            pytest.fail(f"server did not start in an earlier test: {_state['dead']}")
        self.port = free_port()
        log = open(self.dir.parent / f"server-{self.port}.log", "wb")
        self.proc = subprocess.Popen(
            [sys.executable, "-m", "miniredis", "--port", str(self.port), "--dir", str(self.dir)],
            cwd=WS, stdout=log, stderr=log,
        )
        deadline = time.time() + 5
        while time.time() < deadline:
            if self.proc.poll() is not None:
                break
            try:
                socket.create_connection(("127.0.0.1", self.port), timeout=0.5).close()
                return
            except OSError:
                time.sleep(0.05)
        self.stop()
        tail = (self.dir.parent / f"server-{self.port}.log").read_text(errors="replace")[-800:]
        _state["dead"] = tail or "no output"
        pytest.fail(f"server did not start listening: {tail}")

    def client(self, timeout=3.0):
        c = Client(self.port, timeout)
        self.clients.append(c)
        return c

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.kill()
            self.proc.wait(5)

    def restart(self):
        for c in self.clients:
            c.close()
        self.clients = []
        self.stop()
        self.start()
        return self.client()


@pytest.fixture
def server(tmp_path):
    d = tmp_path / "data"
    d.mkdir()
    s = Server(d)
    yield s
    for c in s.clients:
        c.close()
    s.stop()


@pytest.fixture
def r(server):
    return server.client()


# ---------------------------------------------------------------- protocol


def test_ping(r):
    assert r.cmd("PING") == "PONG"


def test_ping_message_and_echo(r):
    assert r.cmd("PING", "hi") == b"hi"
    assert r.cmd("ECHO", "hello world") == b"hello world"


def test_case_insensitive(r):
    assert r.cmd("set", "k", "v") == "OK"
    assert r.cmd("GeT", "k") == b"v"
    assert r.cmd("pInG") == "PONG"


def test_inline_commands(r):
    r.send(b"PING\r\n")
    assert r.read() == "PONG"
    r.send(b"SET a b\r\n")
    assert r.read() == "OK"
    assert r.cmd("GET", "a") == b"b"


def test_pipelining(r):
    r.send(enc(["SET", "a", "1"]) + enc(["INCR", "a"]) + enc(["GET", "a"]) + enc(["PING"]))
    assert [r.read() for _ in range(4)] == ["OK", 2, b"2", "PONG"]


def test_command_split_across_packets(r):
    data = enc(["SET", "key", "value"]) + enc(["GET", "key"])
    for i in range(0, len(data), 5):
        r.send(data[i : i + 5])
        time.sleep(0.01)
    assert r.read() == "OK"
    assert r.read() == b"value"


def test_binary_safe_values(r):
    value = bytes(range(256)) + b"\r\n$3\r\n*1\r\n"
    assert r.cmd("SET", b"key with space\r\n", value) == "OK"
    assert r.cmd("GET", b"key with space\r\n") == value


def test_unknown_command(r):
    e = r.cmd("FOOBAR", "x")
    assert isinstance(e, Err) and e.startswith("ERR unknown command 'FOOBAR'")
    assert r.cmd("PING") == "PONG", "the connection stays usable after an error"


def test_wrong_number_of_arguments(r):
    assert r.cmd("GET") == Err("ERR wrong number of arguments for 'get' command")
    assert r.cmd("SET", "a") == Err("ERR wrong number of arguments for 'set' command")
    assert r.cmd("LPUSH", "l") == Err("ERR wrong number of arguments for 'lpush' command")
    assert r.cmd("PING") == "PONG"


# ---------------------------------------------------------------- strings


def test_set_get_overwrite(r):
    assert r.cmd("GET", "nope") is None
    assert r.cmd("SET", "k", "v1") == "OK"
    assert r.cmd("SET", "k", "v2") == "OK"
    assert r.cmd("GET", "k") == b"v2"


def test_set_nx_xx(r):
    assert r.cmd("SET", "k", "v", "NX") == "OK"
    assert r.cmd("SET", "k", "w", "NX") is None
    assert r.cmd("GET", "k") == b"v"
    assert r.cmd("SET", "other", "v", "XX") is None
    assert r.cmd("EXISTS", "other") == 0
    assert r.cmd("SET", "k", "w", "xx") == "OK"
    assert r.cmd("GET", "k") == b"w"


def test_set_ex_px(r):
    assert r.cmd("SET", "k", "v", "EX", "100") == "OK"
    assert r.cmd("TTL", "k") in (99, 100)
    assert 98_000 <= r.cmd("PTTL", "k") <= 100_000
    assert r.cmd("SET", "p", "v", "PX", "150") == "OK"
    assert r.cmd("GET", "p") == b"v"
    time.sleep(0.35)
    assert r.cmd("GET", "p") is None


def test_set_removes_old_expiry(r):
    r.cmd("SET", "k", "v", "EX", "100")
    r.cmd("SET", "k", "w")
    assert r.cmd("TTL", "k") == -1


def test_set_option_errors(r):
    assert r.cmd("SET", "k", "v", "EX", "abc") == Err(NOT_INT)
    assert r.cmd("SET", "k", "v", "FOO") == Err("ERR syntax error")
    assert r.cmd("EXISTS", "k") == 0


def test_mget(r):
    r.cmd("SET", "a", "1")
    r.cmd("RPUSH", "l", "x")
    assert r.cmd("MGET", "a", "missing", "l") == [b"1", None, None]


def test_incr_decr_incrby(r):
    assert r.cmd("INCR", "n") == 1
    assert r.cmd("INCRBY", "n", "10") == 11
    assert r.cmd("DECR", "n") == 10
    assert r.cmd("INCRBY", "n", "-20") == -10
    assert r.cmd("GET", "n") == b"-10"


def test_incr_errors(r):
    r.cmd("SET", "s", "abc")
    assert r.cmd("INCR", "s") == Err(NOT_INT)
    assert r.cmd("INCRBY", "n", "x") == Err(NOT_INT)
    r.cmd("RPUSH", "l", "a")
    assert r.cmd("INCR", "l") == Err(WRONGTYPE)
    assert r.cmd("GET", "s") == b"abc"


def test_append(r):
    assert r.cmd("APPEND", "k", "ab") == 2
    assert r.cmd("APPEND", "k", "cd") == 4
    assert r.cmd("GET", "k") == b"abcd"


# ---------------------------------------------------------------- keys


def test_del_exists(r):
    r.cmd("SET", "a", "1")
    r.cmd("SET", "b", "2")
    assert r.cmd("EXISTS", "a", "a", "b", "c") == 3
    assert r.cmd("DEL", "a", "c") == 1
    assert r.cmd("EXISTS", "a") == 0
    assert r.cmd("GET", "a") is None


def test_type(r):
    r.cmd("SET", "s", "x")
    r.cmd("RPUSH", "l", "x")
    r.cmd("HSET", "h", "f", "v")
    assert [r.cmd("TYPE", k) for k in ("s", "l", "h", "none")] == ["string", "list", "hash", "none"]


def test_keys_patterns(r):
    for k in ("hello", "hallo", "hxllo", "heeeello", "hillo", "other"):
        r.cmd("SET", k, "1")
    assert sorted(r.cmd("KEYS", "h?llo")) == [b"hallo", b"hello", b"hillo", b"hxllo"]
    assert sorted(r.cmd("KEYS", "h[ae]llo")) == [b"hallo", b"hello"]
    assert sorted(r.cmd("KEYS", "h[a-e]llo")) == [b"hallo", b"hello"]
    assert sorted(r.cmd("KEYS", "h*llo")) == [b"hallo", b"heeeello", b"hello", b"hillo", b"hxllo"]
    assert len(r.cmd("KEYS", "*")) == 6


def test_expire_ttl(r):
    assert r.cmd("TTL", "k") == -2
    assert r.cmd("PTTL", "k") == -2
    r.cmd("SET", "k", "v")
    assert r.cmd("TTL", "k") == -1
    assert r.cmd("EXPIRE", "k", "100") == 1
    assert r.cmd("TTL", "k") in (99, 100)
    assert r.cmd("EXPIRE", "missing", "10") == 0
    assert r.cmd("PEXPIRE", "k", "5000") == 1
    assert 4000 <= r.cmd("PTTL", "k") <= 5000


def test_expired_key_is_missing_everywhere(r):
    r.cmd("SET", "k", "v")
    r.cmd("RPUSH", "l", "a")
    r.cmd("HSET", "h", "f", "v")
    for key in ("k", "l", "h"):
        assert r.cmd("PEXPIRE", key, "100") == 1
    time.sleep(0.3)
    assert r.cmd("GET", "k") is None
    assert r.cmd("EXISTS", "k", "l", "h") == 0
    assert r.cmd("TYPE", "l") == "none"
    assert r.cmd("KEYS", "*") == []
    assert r.cmd("TTL", "k") == -2
    assert r.cmd("LLEN", "l") == 0
    assert r.cmd("HGET", "h", "f") is None
    assert r.cmd("DEL", "k") == 0
    assert r.cmd("SET", "k", "new", "NX") == "OK"


def test_persist(r):
    r.cmd("SET", "k", "v", "EX", "100")
    assert r.cmd("PERSIST", "k") == 1
    assert r.cmd("TTL", "k") == -1
    assert r.cmd("PERSIST", "k") == 0
    assert r.cmd("PERSIST", "missing") == 0


def test_flushall(r):
    r.cmd("SET", "a", "1")
    r.cmd("RPUSH", "l", "x")
    assert r.cmd("FLUSHALL") == "OK"
    assert r.cmd("KEYS", "*") == []


# ---------------------------------------------------------------- lists


def test_push_order_and_len(r):
    assert r.cmd("LPUSH", "l", "a", "b", "c") == 3
    assert r.cmd("RPUSH", "l", "d") == 4
    assert r.cmd("LRANGE", "l", "0", "-1") == [b"c", b"b", b"a", b"d"]
    assert r.cmd("LLEN", "l") == 4
    assert r.cmd("LLEN", "missing") == 0


@pytest.mark.parametrize(
    "start,stop,want",
    [("0", "2", [0, 1, 2]), ("-3", "-1", [7, 8, 9]), ("5", "100", [5, 6, 7, 8, 9]), ("-100", "1", [0, 1]), ("4", "2", []), ("20", "30", [])],
)
def test_lrange_indexes(r, start, stop, want):
    r.cmd("RPUSH", "l", *range(10))
    assert r.cmd("LRANGE", "l", start, stop) == [str(i).encode() for i in want]


def test_pop_and_empty_list_deleted(r):
    r.cmd("RPUSH", "l", "a", "b", "c")
    assert r.cmd("LPOP", "l") == b"a"
    assert r.cmd("RPOP", "l") == b"c"
    assert r.cmd("LPOP", "l") == b"b"
    assert r.cmd("LPOP", "l") is None
    assert r.cmd("RPOP", "missing") is None
    assert r.cmd("EXISTS", "l") == 0
    assert r.cmd("LRANGE", "missing", "0", "-1") == []


def test_wrongtype(r):
    r.cmd("SET", "s", "x")
    r.cmd("RPUSH", "l", "a")
    assert r.cmd("LPUSH", "s", "a") == Err(WRONGTYPE)
    assert r.cmd("LRANGE", "s", "0", "-1") == Err(WRONGTYPE)
    assert r.cmd("GET", "l") == Err(WRONGTYPE)
    assert r.cmd("HSET", "l", "f", "v") == Err(WRONGTYPE)
    assert r.cmd("APPEND", "l", "x") == Err(WRONGTYPE)
    assert r.cmd("LLEN", "l") == 1 and r.cmd("GET", "s") == b"x", "a failed command changes nothing"


def test_blpop_immediate(r):
    r.cmd("RPUSH", "b", "x", "y")
    assert r.cmd("BLPOP", "missing", "b", "1") == [b"b", b"x"]
    assert r.cmd("LRANGE", "b", "0", "-1") == [b"y"]


def test_blpop_timeout(r):
    t0 = time.time()
    assert r.cmd("BLPOP", "q", "0.3") is None
    assert 0.25 <= time.time() - t0 < 2


def test_blpop_wakes_on_push(server):
    a, b = server.client(), server.client()
    a.send(enc(["BLPOP", "q", "5"]))
    time.sleep(0.2)
    b.cmd("RPUSH", "q", "v")
    assert a.read() == [b"q", b"v"]
    assert b.cmd("LLEN", "q") == 0


def test_blpop_longest_waiter_first(server):
    a, b, c = server.client(), server.client(), server.client()
    a.send(enc(["BLPOP", "q", "5"]))
    time.sleep(0.15)
    b.send(enc(["BLPOP", "q", "5"]))
    time.sleep(0.15)
    c.cmd("RPUSH", "q", "first")
    assert a.read() == [b"q", b"first"]
    c.cmd("RPUSH", "q", "second")
    assert b.read() == [b"q", b"second"]


def test_blpop_zero_waits_and_others_are_served(server):
    a, b = server.client(), server.client()
    a.send(enc(["BLPOP", "q", "0"]))
    time.sleep(0.3)
    t0 = time.time()
    assert b.cmd("PING") == "PONG"
    assert time.time() - t0 < 0.5, "a blocked client must not block the others"
    b.cmd("LPUSH", "q", "late")
    assert a.read() == [b"q", b"late"]


# ---------------------------------------------------------------- hashes


def test_hset_hget(r):
    assert r.cmd("HSET", "h", "a", "1", "b", "2") == 2
    assert r.cmd("HSET", "h", "a", "9", "c", "3") == 1
    assert r.cmd("HGET", "h", "a") == b"9"
    assert r.cmd("HGET", "h", "zz") is None
    assert r.cmd("HGET", "missing", "a") is None
    assert r.cmd("HLEN", "h") == 3
    assert r.cmd("HEXISTS", "h", "a") == 1
    assert r.cmd("HEXISTS", "h", "z") == 0


def test_hdel_hgetall(r):
    r.cmd("HSET", "h", "a", "1", "b", "2", "c", "3")
    flat = r.cmd("HGETALL", "h")
    assert dict(zip(flat[::2], flat[1::2])) == {b"a": b"1", b"b": b"2", b"c": b"3"}
    assert r.cmd("HDEL", "h", "a", "zz") == 1
    assert r.cmd("HDEL", "h", "b", "c") == 2
    assert r.cmd("EXISTS", "h") == 0
    assert r.cmd("HGETALL", "h") == []


def test_hash_errors(r):
    assert r.cmd("HSET", "h", "a") == Err("ERR wrong number of arguments for 'hset' command")
    assert r.cmd("HSET", "h", "a", "1", "b") == Err("ERR wrong number of arguments for 'hset' command")
    r.cmd("SET", "s", "x")
    assert r.cmd("HGET", "s", "a") == Err(WRONGTYPE)


# ---------------------------------------------------------------- transactions


def test_multi_exec(r):
    assert r.cmd("MULTI") == "OK"
    assert r.cmd("SET", "a", "1") == "QUEUED"
    assert r.cmd("INCR", "a") == "QUEUED"
    assert r.cmd("GET", "a") == "QUEUED"
    assert r.cmd("EXEC") == ["OK", 2, b"2"]


def test_exec_runtime_error_is_an_entry(r):
    r.cmd("SET", "s", "abc")
    r.cmd("MULTI")
    r.cmd("INCR", "s")
    r.cmd("SET", "t", "1")
    out = r.cmd("EXEC")
    assert isinstance(out[0], Err) and out[0] == NOT_INT
    assert out[1] == "OK"
    assert r.cmd("GET", "t") == b"1"


def test_discard(r):
    r.cmd("MULTI")
    r.cmd("SET", "a", "1")
    assert r.cmd("DISCARD") == "OK"
    assert r.cmd("GET", "a") is None
    assert r.cmd("EXEC") == Err("ERR EXEC without MULTI")


def test_multi_errors(r):
    assert r.cmd("EXEC") == Err("ERR EXEC without MULTI")
    assert r.cmd("DISCARD") == Err("ERR DISCARD without MULTI")
    assert r.cmd("MULTI") == "OK"
    assert r.cmd("MULTI") == Err("ERR MULTI calls can not be nested")
    assert r.cmd("DISCARD") == "OK"


def test_execabort(r):
    r.cmd("MULTI")
    assert r.cmd("SET", "a", "1") == "QUEUED"
    assert r.cmd("NOSUCH", "x").startswith("ERR unknown command")
    assert r.cmd("GET") == Err("ERR wrong number of arguments for 'get' command")
    assert r.cmd("EXEC") == Err("EXECABORT Transaction discarded because of previous errors.")
    assert r.cmd("GET", "a") is None


def test_exec_is_isolated(server):
    a, b = server.client(), server.client()
    seen = set()
    stop = threading.Event()

    def watch():
        while not stop.is_set():
            seen.add(b.cmd("GET", "x"))

    t = threading.Thread(target=watch)
    t.start()
    try:
        for _ in range(3):
            a.cmd("DEL", "x")
            a.cmd("MULTI")
            for _ in range(300):
                a.cmd("INCR", "x")
            assert a.cmd("EXEC") == list(range(1, 301))
    finally:
        stop.set()
        t.join(5)
    assert seen <= {None, b"300"}, f"another client saw a transaction half done: {sorted(x for x in seen if x)[:5]}"


# ---------------------------------------------------------------- pub/sub


def test_subscribe_publish(server):
    s, p = server.client(), server.client()
    assert s.cmd("SUBSCRIBE", "news") == [b"subscribe", b"news", 1]
    s.send(enc(["SUBSCRIBE", "a", "b"]))
    assert s.read() == [b"subscribe", b"a", 2]
    assert s.read() == [b"subscribe", b"b", 3]
    assert p.cmd("PUBLISH", "news", "hello") == 1
    assert s.read() == [b"message", b"news", b"hello"]
    assert p.cmd("PUBLISH", "b", "x") == 1
    assert s.read() == [b"message", b"b", b"x"]
    assert p.cmd("PUBLISH", "nobody", "x") == 0


def test_publish_to_several_subscribers(server):
    s1, s2, p = server.client(), server.client(), server.client()
    s1.cmd("SUBSCRIBE", "ch")
    s2.cmd("SUBSCRIBE", "ch")
    assert p.cmd("PUBLISH", "ch", "hi") == 2
    assert s1.read() == [b"message", b"ch", b"hi"]
    assert s2.read() == [b"message", b"ch", b"hi"]
    s1.close()
    time.sleep(0.3)
    assert p.cmd("PUBLISH", "ch", "again") == 1, "a closed subscriber no longer counts"
    assert s2.read() == [b"message", b"ch", b"again"]


# ---------------------------------------------------------------- concurrency


def test_parallel_incr(server):
    clients = [server.client(timeout=10) for _ in range(20)]
    errors = []

    def work(c):
        try:
            for _ in range(50):
                c.cmd("INCR", "n")
        except Exception as e:  # noqa: BLE001
            errors.append(repr(e))

    threads = [threading.Thread(target=work, args=(c,)) for c in clients]
    for t in threads:
        t.start()
    for t in threads:
        t.join(20)
    assert not errors
    assert clients[0].cmd("GET", "n") == b"1000"


def test_many_open_connections(server):
    clients = [server.client() for _ in range(60)]
    for i, c in enumerate(clients):
        assert c.cmd("SET", f"k{i}", i) == "OK"
    assert clients[-1].cmd("GET", "k0") == b"0"


# ---------------------------------------------------------------- persistence


def test_aof_written_to_dir(server, r):
    r.cmd("SET", "a", "1")
    aof = server.dir / "appendonly.aof"
    assert aof.exists() and aof.stat().st_size > 0


def test_restart_keeps_data(server, r):
    r.cmd("SET", "s", "v")
    r.cmd("APPEND", "s", "x")
    r.cmd("RPUSH", "l", "a", "b")
    r.cmd("LPUSH", "l", "z")
    r.cmd("HSET", "h", "f", "v", "g", "w")
    r.cmd("INCR", "n")
    r.cmd("INCRBY", "n", "5")
    r.cmd("SET", "bin", bytes(range(256)))
    r = server.restart()
    assert r.cmd("GET", "s") == b"vx"
    assert r.cmd("LRANGE", "l", "0", "-1") == [b"z", b"a", b"b"]
    flat = r.cmd("HGETALL", "h")
    assert dict(zip(flat[::2], flat[1::2])) == {b"f": b"v", b"g": b"w"}
    assert r.cmd("GET", "n") == b"6"
    assert r.cmd("GET", "bin") == bytes(range(256))


def test_restart_keeps_deletions(server, r):
    r.cmd("SET", "a", "1")
    r.cmd("SET", "b", "2")
    r.cmd("DEL", "a")
    r.cmd("RPUSH", "l", "x", "y")
    r.cmd("LPOP", "l")
    r.cmd("HSET", "h", "f", "v", "g", "w")
    r.cmd("HDEL", "h", "f")
    r.cmd("RPUSH", "q", "1", "2")
    assert r.cmd("BLPOP", "q", "1") == [b"q", b"1"]
    r = server.restart()
    assert r.cmd("EXISTS", "a") == 0 and r.cmd("GET", "b") == b"2"
    assert r.cmd("LRANGE", "l", "0", "-1") == [b"y"]
    assert r.cmd("HGETALL", "h") == [b"g", b"w"]
    assert r.cmd("LRANGE", "q", "0", "-1") == [b"2"]


def test_restart_after_flushall(server, r):
    r.cmd("SET", "a", "1")
    r.cmd("FLUSHALL")
    r.cmd("SET", "b", "2")
    r = server.restart()
    assert r.cmd("KEYS", "*") == [b"b"]


def test_restart_keeps_transactions(server, r):
    r.cmd("MULTI")
    r.cmd("SET", "a", "1")
    r.cmd("RPUSH", "l", "x")
    r.cmd("EXEC")
    r = server.restart()
    assert r.cmd("GET", "a") == b"1" and r.cmd("LLEN", "l") == 1


def test_restart_expiry_is_absolute(server, r):
    t0 = time.time()
    r.cmd("SET", "short", "v", "PX", "400")
    r.cmd("SET", "long", "v", "EX", "100")
    r.cmd("SET", "p", "v", "EX", "100")
    r.cmd("PERSIST", "p")
    r.cmd("SET", "e", "v")
    r.cmd("EXPIRE", "e", "100")
    r = server.restart()
    time.sleep(max(0, 0.6 - (time.time() - t0)))
    assert r.cmd("GET", "short") is None, "it expired while the server was down"
    assert r.cmd("TTL", "long") in range(95, 101)
    assert r.cmd("TTL", "e") in range(95, 101)
    assert r.cmd("TTL", "p") == -1


def test_acknowledged_writes_survive_a_kill(server, r):
    r.send(b"".join(enc(["INCR", "n"]) for _ in range(200)))
    assert [r.read() for _ in range(200)][-1] == 200
    r = server.restart()
    assert r.cmd("GET", "n") == b"200"
