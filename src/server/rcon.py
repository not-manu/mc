#!/usr/bin/python3 -I
import os
import socket
import struct
import sys

SERVER = os.environ.get("MC_SERVER", "/srv/minecraft")
COMMAND, LOGIN, END = 2, 3, 100


def properties():
    with open(f"{SERVER}/server.properties", encoding="utf-8") as lines:
        return dict(line.rstrip("\n").split("=", 1) for line in lines if "=" in line and not line.startswith("#"))


def read(connection, count):
    data = b""
    while len(data) < count:
        chunk = connection.recv(count - len(data))
        if not chunk:
            raise ConnectionError("rcon connection closed")
        data += chunk
    return data


def receive(connection):
    size, request = struct.unpack("<ii", read(connection, 8))
    return request, read(connection, size - 4)[4:-2]


def request(connection, kind, body):
    connection.sendall(struct.pack("<iii", len(body) + 10, kind, kind) + body + b"\0\0")
    return receive(connection)


def run(command):
    settings = properties()
    with socket.create_connection(("127.0.0.1", int(settings["rcon.port"])), timeout=5) as rcon:
        rcon.settimeout(120)
        if request(rcon, LOGIN, settings["rcon.password"].encode())[0] == -1:
            raise ConnectionError("rcon password rejected")
        _, output = request(rcon, COMMAND, command)
        answered, part = request(rcon, END, b"")
        while answered != END:
            output += part
            answered, part = receive(rcon)
        return output


def answer(command):
    sys.stdout.buffer.write(run(command) + b"\n")


if sys.argv[1:]:
    try:
        answer(b" ".join(map(os.fsencode, sys.argv[1:])))
    except OSError as error:
        sys.exit(f"Minecraft did not answer: {error}")
else:
    for line in sys.stdin.buffer:
        try:
            answer(line.rstrip(b"\n"))
        except OSError as error:
            print(f"Minecraft did not answer: {error}")
        sys.stdout.flush()
