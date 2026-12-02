"""Reference solution: a Redis-compatible server (RESP2) on asyncio, one thread, so every command is atomic."""
import asyncio
import fnmatch
import os
import time
from collections import deque


class CmdError(Exception):
    pass


WRONGTYPE = "WRONGTYPE Operation against a key holding the wrong kind of value"
NOT_INT = "ERR value is not an integer or out of range"
NIL = object()  # nil bulk
NIL_ARRAY = object()


class Simple(str):
    pass


def encode(v):
    if v is NIL or v is None:
        return b"$-1\r\n"
    if v is NIL_ARRAY:
        return b"*-1\r\n"
    if isinstance(v, CmdError):
        return b"-" + str(v).encode() + b"\r\n"
    if isinstance(v, Simple):
        return b"+" + v.encode() + b"\r\n"
    if isinstance(v, bool):
        v = int(v)
    if isinstance(v, int):
        return b":%d\r\n" % v
    if isinstance(v, str):
        v = v.encode()
    if isinstance(v, bytes):
        return b"$%d\r\n%s\r\n" % (len(v), v)
    if isinstance(v, (list, tuple)):
        return b"*%d\r\n" % len(v) + b"".join(encode(x) for x in v)
    raise TypeError(type(v))


def to_int(b):
    try:
        if not b or b.strip() != b:
            raise ValueError
        return int(b)
    except ValueError:
        raise CmdError(NOT_INT)


def now_ms():
    return int(time.time() * 1000)


ARITY = {  # name: (min args, max args or None); args exclude the name
    "ping": (0, 1), "echo": (1, 1), "set": (2, None), "get": (1, 1), "mget": (1, None),
    "incr": (1, 1), "decr": (1, 1), "incrby": (2, 2), "append": (2, 2), "del": (1, None),
    "exists": (1, None), "type": (1, 1), "keys": (1, 1), "expire": (2, 2), "pexpire": (2, 2),
    "pexpireat": (2, 2), "ttl": (1, 1), "pttl": (1, 1), "persist": (1, 1), "flushall": (0, 0),
    "lpush": (2, None), "rpush": (2, None), "lpop": (1, 1), "rpop": (1, 1), "llen": (1, 1),
    "lrange": (3, 3), "blpop": (2, None), "hset": (3, None), "hget": (2, 2), "hdel": (2, None),
    "hgetall": (1, 1), "hlen": (1, 1), "hexists": (2, 2), "multi": (0, 0), "exec": (0, 0),
    "discard": (0, 0), "subscribe": (1, None), "publish": (2, 2),
}


class Store:
    def __init__(self, aof_path):
        self.data = {}
        self.expires = {}
        self.waiters = {}  # key -> deque of (future, conn)
        self.channels = {}  # channel -> set of Conn
        self.aof_path = aof_path
        self.aof = None

    # ---------------------------------------------------------------- persistence
    def load(self):
        if os.path.exists(self.aof_path):
            with open(self.aof_path, "rb") as f:
                buf = f.read()
            parser = Parser()
            parser.feed(buf)
            while True:
                cmd = parser.next()
                if cmd is None:
                    break
                self.execute(cmd, None, replay=True)
        self.aof = open(self.aof_path, "ab")

    def log(self, *args):
        if self.aof is None:
            return
        parts = [a if isinstance(a, bytes) else str(a).encode() for a in args]
        self.aof.write(encode(parts))
        self.aof.flush()

    # ---------------------------------------------------------------- keyspace
    def alive(self, key):
        exp = self.expires.get(key)
        if exp is not None and exp <= now_ms():
            self.data.pop(key, None)
            self.expires.pop(key, None)
        return key in self.data

    def get(self, key, kind):
        if not self.alive(key):
            return None
        v = self.data[key]
        if not isinstance(v, kind):
            raise CmdError(WRONGTYPE)
        return v

    def delete(self, key):
        self.expires.pop(key, None)
        return self.data.pop(key, None) is not None

    # ---------------------------------------------------------------- dispatch
    def execute(self, cmd, conn, replay=False):
        name = cmd[0].decode(errors="replace").lower()
        args = cmd[1:]
        fn = getattr(self, "c_" + name, None)
        if fn is None or name not in ARITY:
            raise CmdError(f"ERR unknown command '{cmd[0].decode(errors='replace')}'")
        lo, hi = ARITY[name]
        if len(args) < lo or (hi is not None and len(args) > hi):
            raise CmdError(f"ERR wrong number of arguments for '{name}' command")
        self.replaying = replay
        return fn(args, conn)

    def c_ping(self, a, c):
        return a[0] if a else Simple("PONG")

    def c_echo(self, a, c):
        return a[0]

    def c_set(self, a, c):
        key, val = a[0], a[1]
        ttl = None
        nx = xx = False
        i = 2
        while i < len(a):
            opt = a[i].lower()
            if opt in (b"ex", b"px") and i + 1 < len(a):
                n = to_int(a[i + 1])
                if n <= 0:
                    raise CmdError("ERR invalid expire time in 'set' command")
                ttl = n * 1000 if opt == b"ex" else n
                i += 2
            elif opt == b"nx":
                nx = True
                i += 1
            elif opt == b"xx":
                xx = True
                i += 1
            else:
                raise CmdError("ERR syntax error")
        if nx and xx:
            raise CmdError("ERR syntax error")
        exists = self.alive(key)
        if (nx and exists) or (xx and not exists):
            return NIL
        self.data[key] = bytes(val)
        self.expires.pop(key, None)
        self.log(b"SET", key, val)
        if ttl is not None:
            self.expires[key] = now_ms() + ttl
            self.log(b"PEXPIREAT", key, self.expires[key])
        return Simple("OK")

    def c_get(self, a, c):
        v = self.get(a[0], bytes)
        return NIL if v is None else v

    def c_mget(self, a, c):
        out = []
        for k in a:
            v = self.data.get(k) if self.alive(k) else None
            out.append(v if isinstance(v, bytes) else NIL)
        return out

    def incr(self, key, by):
        v = self.get(key, bytes)
        n = to_int(v) if v is not None else 0
        n += by
        if not -(2**63) <= n < 2**63:
            raise CmdError(NOT_INT)
        self.data[key] = str(n).encode()
        self.log(b"SET", key, self.data[key])
        if key in self.expires:
            self.log(b"PEXPIREAT", key, self.expires[key])
        return n

    def c_incr(self, a, c):
        return self.incr(a[0], 1)

    def c_decr(self, a, c):
        return self.incr(a[0], -1)

    def c_incrby(self, a, c):
        return self.incr(a[0], to_int(a[1]))

    def c_append(self, a, c):
        v = self.get(a[0], bytes) or b""
        self.data[a[0]] = v + a[1]
        self.log(b"APPEND", a[0], a[1])
        return len(self.data[a[0]])

    def c_del(self, a, c):
        n = 0
        for k in a:
            if self.alive(k):
                self.delete(k)
                self.log(b"DEL", k)
                n += 1
        return n

    def c_exists(self, a, c):
        return sum(1 for k in a if self.alive(k))

    def c_type(self, a, c):
        if not self.alive(a[0]):
            return Simple("none")
        v = self.data[a[0]]
        return Simple("string" if isinstance(v, bytes) else "list" if isinstance(v, deque) else "hash")

    def c_keys(self, a, c):
        pat = a[0].decode(errors="surrogateescape")
        return [k for k in list(self.data) if self.alive(k) and fnmatch.fnmatchcase(k.decode(errors="surrogateescape"), pat)]

    def expire_at(self, key, at):
        if not self.alive(key):
            return 0
        if at <= now_ms():
            self.delete(key)
            self.log(b"DEL", key)
            return 1
        self.expires[key] = at
        self.log(b"PEXPIREAT", key, at)
        return 1

    def c_expire(self, a, c):
        return self.expire_at(a[0], now_ms() + to_int(a[1]) * 1000)

    def c_pexpire(self, a, c):
        return self.expire_at(a[0], now_ms() + to_int(a[1]))

    def c_pexpireat(self, a, c):
        return self.expire_at(a[0], to_int(a[1]))

    def c_pttl(self, a, c):
        if not self.alive(a[0]):
            return -2
        exp = self.expires.get(a[0])
        return -1 if exp is None else max(0, exp - now_ms())

    def c_ttl(self, a, c):
        ms = self.c_pttl(a, c)
        return ms if ms < 0 else (ms + 500) // 1000

    def c_persist(self, a, c):
        if self.alive(a[0]) and a[0] in self.expires:
            del self.expires[a[0]]
            self.log(b"PERSIST", a[0])
            return 1
        return 0

    def c_flushall(self, a, c):
        self.data.clear()
        self.expires.clear()
        self.log(b"FLUSHALL")
        return Simple("OK")

    # ---------------------------------------------------------------- lists
    def push(self, a, left):
        lst = self.get(a[0], deque)
        if lst is None:
            lst = self.data[a[0]] = deque()
        for v in a[1:]:
            (lst.appendleft if left else lst.append)(bytes(v))
        self.log(b"LPUSH" if left else b"RPUSH", *a)
        n = len(lst)
        self.serve_waiters(a[0])
        return n

    def c_lpush(self, a, c):
        return self.push(a, True)

    def c_rpush(self, a, c):
        return self.push(a, False)

    def pop(self, key, left):
        lst = self.get(key, deque)
        if not lst:
            return NIL
        v = lst.popleft() if left else lst.pop()
        if not lst:
            self.delete(key)
        self.log(b"LPOP" if left else b"RPOP", key)
        return v

    def c_lpop(self, a, c):
        return self.pop(a[0], True)

    def c_rpop(self, a, c):
        return self.pop(a[0], False)

    def c_llen(self, a, c):
        lst = self.get(a[0], deque)
        return len(lst) if lst else 0

    def c_lrange(self, a, c):
        lst = self.get(a[0], deque)
        start, stop = to_int(a[1]), to_int(a[2])
        if not lst:
            return []
        n = len(lst)
        if start < 0:
            start = max(0, n + start)
        if stop < 0:
            stop = n + stop
        stop = min(stop, n - 1)
        return list(lst)[start : stop + 1] if start <= stop else []

    def c_blpop(self, a, c):
        keys, timeout_raw = a[:-1], a[-1]
        try:
            timeout = float(timeout_raw)
        except ValueError:
            raise CmdError("ERR timeout is not a float or out of range")
        if timeout < 0:
            raise CmdError("ERR timeout is negative")
        for k in keys:
            lst = self.get(k, deque)
            if lst:
                return [k, self.pop(k, True)]
        if c is None or c.in_multi_exec:
            return NIL_ARRAY
        fut = asyncio.get_running_loop().create_future()
        for k in keys:
            self.waiters.setdefault(k, deque()).append((fut, c))
        return Blocked(fut, keys, timeout)

    def serve_waiters(self, key):
        q = self.waiters.get(key)
        while q:
            lst = self.data.get(key)
            if not isinstance(lst, deque) or not lst:
                break
            fut, conn = q.popleft()
            if fut.done() or conn.gone():  # timed out, served by another key, or the client left
                continue
            fut.set_result([key, self.pop(key, True)])
        if q is not None and not q:
            self.waiters.pop(key, None)

    # ---------------------------------------------------------------- hashes
    def c_hset(self, a, c):
        if len(a) % 2 == 0:
            raise CmdError("ERR wrong number of arguments for 'hset' command")
        h = self.get(a[0], dict)
        if h is None:
            h = self.data[a[0]] = {}
        new = 0
        for i in range(1, len(a), 2):
            new += a[i] not in h
            h[bytes(a[i])] = bytes(a[i + 1])
        self.log(b"HSET", *a)
        return new

    def c_hget(self, a, c):
        h = self.get(a[0], dict)
        return h.get(a[1], NIL) if h else NIL

    def c_hdel(self, a, c):
        h = self.get(a[0], dict)
        if not h:
            return 0
        n = 0
        for f in a[1:]:
            if h.pop(f, None) is not None:
                n += 1
        if not h:
            self.delete(a[0])
        self.log(b"HDEL", *a)
        return n

    def c_hgetall(self, a, c):
        h = self.get(a[0], dict) or {}
        return [x for kv in h.items() for x in kv]

    def c_hlen(self, a, c):
        h = self.get(a[0], dict)
        return len(h) if h else 0

    def c_hexists(self, a, c):
        h = self.get(a[0], dict)
        return int(bool(h) and a[1] in h)

    # ---------------------------------------------------------------- transactions, pub/sub
    def c_multi(self, a, c):
        if c.queue is not None:
            raise CmdError("ERR MULTI calls can not be nested")
        c.queue, c.aborted = [], False
        return Simple("OK")

    def c_exec(self, a, c):
        if c.queue is None:
            raise CmdError("ERR EXEC without MULTI")
        queue, aborted = c.queue, c.aborted
        c.queue = None
        if aborted:
            raise CmdError("EXECABORT Transaction discarded because of previous errors.")
        out = []
        c.in_multi_exec = True
        try:
            for cmd in queue:
                try:
                    out.append(self.execute(cmd, c))
                except CmdError as e:
                    out.append(e)
        finally:
            c.in_multi_exec = False
        return out

    def c_discard(self, a, c):
        if c.queue is None:
            raise CmdError("ERR DISCARD without MULTI")
        c.queue = None
        return Simple("OK")

    def c_subscribe(self, a, c):
        out = []
        for ch in a:
            self.channels.setdefault(ch, set()).add(c)
            c.subs.add(ch)
            out.append([b"subscribe", ch, len(c.subs)])
        return Multi(out)

    def c_publish(self, a, c):
        subs = self.channels.get(a[0], set())
        for s in list(subs):
            s.send(encode([b"message", a[0], a[1]]))
        return len(subs)


class Blocked:
    def __init__(self, fut, keys, timeout):
        self.fut, self.keys, self.timeout = fut, keys, timeout


class Multi(list):
    """Several top-level replies (SUBSCRIBE)."""


class Parser:
    def __init__(self):
        self.buf = bytearray()

    def feed(self, data):
        self.buf += data

    def next(self):
        """One complete command (list of bytes), None if incomplete. Raises CmdError on a protocol error."""
        buf = self.buf
        if not buf:
            return None
        if buf[0:1] != b"*":
            end = buf.find(b"\n")
            if end < 0:
                return None
            line = bytes(buf[:end]).rstrip(b"\r")
            del buf[: end + 1]
            parts = line.split()
            return parts if parts else self.next()
        end = buf.find(b"\r\n")
        if end < 0:
            return None
        try:
            n = int(buf[1:end])
        except ValueError:
            raise CmdError("ERR Protocol error: invalid multibulk length")
        pos = end + 2
        out = []
        for _ in range(n):
            end = buf.find(b"\r\n", pos)
            if end < 0:
                return None
            if buf[pos : pos + 1] != b"$":
                raise CmdError("ERR Protocol error: expected '$'")
            size = int(buf[pos + 1 : end])
            start = end + 2
            if len(buf) < start + size + 2:
                return None
            out.append(bytes(buf[start : start + size]))
            pos = start + size + 2
        del buf[:pos]
        return out if out else self.next()


class Conn:
    def __init__(self, reader, writer):
        self.reader = reader
        self.writer = writer
        self.queue = None
        self.aborted = False
        self.in_multi_exec = False
        self.subs = set()

    def gone(self):
        # A blocked handler is not reading, so a client that left shows only as EOF on its reader.
        return self.writer.is_closing() or self.reader.at_eof()

    def send(self, data):
        if not self.writer.is_closing():
            self.writer.write(data)


async def handle(store, reader, writer):
    conn = Conn(reader, writer)
    parser = Parser()
    try:
        while True:
            data = await reader.read(65536)
            if not data:
                break
            parser.feed(data)
            while True:
                try:
                    cmd = parser.next()
                except CmdError as e:
                    conn.send(encode(e))
                    writer.close()
                    return
                if cmd is None:
                    break
                reply = await run(store, conn, cmd)
                if isinstance(reply, Multi):
                    for r in reply:
                        conn.send(encode(r))
                else:
                    conn.send(encode(reply))
            await writer.drain()
    except (ConnectionError, asyncio.IncompleteReadError):
        pass
    finally:
        for ch in conn.subs:
            store.channels.get(ch, set()).discard(conn)
        writer.close()


async def run(store, conn, cmd):
    name = cmd[0].lower()
    if conn.queue is not None and name not in (b"exec", b"discard", b"multi"):
        n = name.decode(errors="replace")
        if n not in ARITY or not hasattr(store, "c_" + n):
            conn.aborted = True
            return CmdError(f"ERR unknown command '{cmd[0].decode(errors='replace')}'")
        lo, hi = ARITY[n]
        if len(cmd) - 1 < lo or (hi is not None and len(cmd) - 1 > hi):
            conn.aborted = True
            return CmdError(f"ERR wrong number of arguments for '{n}' command")
        conn.queue.append(cmd)
        return Simple("QUEUED")
    try:
        reply = store.execute(cmd, conn)
    except CmdError as e:
        return e
    if isinstance(reply, Blocked):
        try:
            if reply.timeout:
                return await asyncio.wait_for(asyncio.shield(reply.fut), reply.timeout)
            return await reply.fut
        except asyncio.TimeoutError:
            reply.fut.cancel()
            return NIL_ARRAY
    return reply


async def main_async(port, directory):
    os.makedirs(directory, exist_ok=True)
    store = Store(os.path.join(directory, "appendonly.aof"))
    store.load()
    server = await asyncio.start_server(lambda r, w: handle(store, r, w), "127.0.0.1", port)
    async with server:
        await server.serve_forever()


def main(argv=None):
    import argparse

    ap = argparse.ArgumentParser(prog="miniredis")
    ap.add_argument("--port", type=int, default=6379)
    ap.add_argument("--dir", default=".")
    args = ap.parse_args(argv)
    try:
        asyncio.run(main_async(args.port, args.dir))
    except KeyboardInterrupt:
        pass
