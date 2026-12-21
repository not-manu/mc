import { connect } from "node:net";

export type Players = { online: number; max: number };

function varint(value: number): number[] {
  const bytes: number[] = [];
  let rest = value >>> 0;
  do {
    bytes.push((rest & 0x7f) | (rest > 0x7f ? 0x80 : 0));
    rest >>>= 7;
  } while (rest);
  return bytes;
}

function readVarint(data: Buffer, start: number): { value: number; next: number } | undefined {
  let value = 0;
  for (let i = 0; i < 5; i++) {
    const byte = data[start + i];
    if (byte === undefined) return undefined;
    value |= (byte & 0x7f) << (7 * i);
    if (!(byte & 0x80)) return { value, next: start + i + 1 };
  }
  throw new Error("malformed status reply");
}

const packet = (...body: number[]): Buffer => Buffer.from([...varint(body.length), ...body]);

function parseStatus(data: Buffer): Players | undefined {
  const length = readVarint(data, 0);
  if (!length || data.length < length.next + length.value) return undefined;
  const id = readVarint(data, length.next)!;
  const text = readVarint(data, id.next)!;
  const status = JSON.parse(data.toString("utf8", text.next, text.next + text.value));
  return { online: Number(status.players.online), max: Number(status.players.max) };
}

export function pingServer(host: string, port = 25565, timeout = 3000): Promise<Players> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port });
    let received = Buffer.alloc(0);
    const finish = (action: () => void) => {
      clearTimeout(timer);
      socket.destroy();
      action();
    };
    const timer = setTimeout(() => finish(() => reject(new Error("status ping timed out"))), timeout);
    socket.on("error", (error) => finish(() => reject(error)));
    socket.on("close", () => finish(() => reject(new Error("connection closed"))));
    socket.on("connect", () => {
      const address = [...Buffer.from(host)];
      socket.write(packet(0, ...varint(-1), ...varint(address.length), ...address, port >> 8, port & 255, 1));
      socket.write(packet(0));
    });
    socket.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      try {
        const players = parseStatus(received);
        if (players) finish(() => resolve(players));
      } catch (error) {
        finish(() => reject(error));
      }
    });
  });
}
