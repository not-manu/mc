#!/usr/bin/python3 -I
import os
import socket
import struct
import sys

SERVER = os.environ.get("MC_SERVER", "/srv/minecraft")


def properties():
    with open(f"{SERVER}/server.properties", encoding="utf-8") as lines:
        return dict(line.rstrip("\n").split("=", 1) for line in lines if "=" in line and not line.startswith("#"))


def receive(connection, count):
    data = b""
    while len(data) < count:
        chunk = connection.recv(count - len(data))
        if not chunk:
            sys.exit("rcon connection closed")
        data += chunk
    return data


def request(connection, kind, text):
    body = struct.pack("<ii", 1, kind) + text.encode() + b"\0\0"
    connection.sendall(struct.pack("<i", len(body)) + body)
    reply = receive(connection, struct.unpack("<i", receive(connection, 4))[0])
    if struct.unpack("<i", reply[:4])[0] == -1:
        sys.exit("rcon password rejected")
    return reply[8:-2].decode()


settings = properties()
with socket.create_connection(("127.0.0.1", int(settings["rcon.port"])), timeout=5) as rcon:
    rcon.settimeout(120)
    request(rcon, 3, settings["rcon.password"])
    print(request(rcon, 2, " ".join(sys.argv[1:])))
