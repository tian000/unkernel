// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
import { lookup } from "node:dns/promises";
import { BlockList, connect } from "node:net";
import { WebSocketServer } from "ws";

const path = "/_android-network/";
const credit = 8;
const maxStreams = 128;
const blocked = new BlockList();
for (const [network, prefix] of [
	["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
	["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
	["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
	["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
]) blocked.addSubnet(network, prefix, "ipv4");

function packet(type, id, payload) {
	const bytes = Buffer.allocUnsafe(5 + payload.length);
	bytes[0] = type;
	bytes.writeUInt32LE(id, 1);
	bytes.set(payload, 5);
	return bytes;
}

const windowSize = Buffer.alloc(4);
windowSize.writeUInt32LE(credit);

// Loopback-only Wisp v1 for the Android development page. Restrict it to
// public HTTP(S) TCP destinations and dial the address we actually checked.
export function attachAndroidRelay(http) {
	const relay = new WebSocketServer({ noServer: true, maxPayload: 65541 });
	http.on("upgrade", (req, socket, head) => {
		if (req.url !== path) return;
		const port = socket.localPort;
		const allowed = [`127.0.0.1:${port}`, `localhost:${port}`];
		if (socket.remoteAddress !== "127.0.0.1" || !allowed.includes(req.headers.host) ||
			req.headers.origin !== `http://${req.headers.host}` || relay.clients.size >= 8) {
			socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
			return;
		}
		relay.handleUpgrade(req, socket, head, ws => serve(ws));
	});
	http.on("close", () => relay.close());
}

function serve(ws) {
	const streams = new Map();
	const send = (type, id, payload) => {
		if (ws.readyState !== ws.OPEN) return;
		if (ws.bufferedAmount > 8 * 1024 * 1024) return ws.terminate();
		ws.send(packet(type, id, payload));
	};
	const close = (id, reason) => {
		const stream = streams.get(id);
		if (stream) {
			streams.delete(id);
			clearTimeout(stream.timer);
			stream.socket?.destroy();
		}
		if (reason) send(4, id, [reason]);
	};
	const open = async (id, bytes) => {
		if (!id || streams.has(id)) return ws.close(1002);
		if (streams.size >= maxStreams) return close(id, 0x49);
		if (bytes.length < 9 || bytes[5] !== 1) return close(id, 0x41);
		const port = bytes.readUInt16LE(6);
		const host = bytes.toString("ascii", 8);
		if (![80, 443].includes(port) || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+\.?$/i.test(host) ||
			host.length > 253 || bytes.subarray(8).some(b => b > 127)) return close(id, 0x48);
		const stream = { credit, pending: 0, queue: [], socket: null, timer: setTimeout(() => close(id, 0x43), 10_000) };
		streams.set(id, stream);
		try {
			const results = await lookup(host, { family: 4, all: true });
			if (streams.get(id) !== stream) return;
			const target = results.find(({ address }) => !blocked.check(address, "ipv4"));
			if (!target) return close(id, 0x48);
			const tcp = stream.socket = connect({ host: target.address, port, family: 4 });
			tcp.once("connect", () => {
				clearTimeout(stream.timer);
				tcp.setTimeout(120_000, () => close(id, 0x47));
				for (const data of stream.queue.splice(0)) write(id, stream, data);
			});
			tcp.on("data", data => send(2, id, data));
			tcp.on("end", () => close(id, 0x02));
			tcp.on("error", error => {
				if (streams.get(id) === stream) close(id, error.code === "ECONNREFUSED" ? 0x44 : 0x03);
			});
		} catch {
			if (streams.get(id) === stream) close(id, 0x42);
		}
	};
	const write = (id, stream, bytes) => {
		stream.pending++;
		stream.socket.write(bytes, error => {
			stream.pending--;
			if (streams.get(id) !== stream) return;
			if (error) return close(id, 0x03);
			if (!stream.credit && !stream.pending && !stream.queue.length) {
				stream.credit = credit;
				send(3, id, windowSize);
			}
		});
	};
	ws.on("error", () => ws.terminate());
	ws.on("close", () => { for (const id of streams.keys()) close(id); });
	ws.on("message", (bytes, binary) => {
		if (!binary || bytes.length < 5) return ws.close(1002);
		const id = bytes.readUInt32LE(1);
		const stream = streams.get(id);
		switch (bytes[0]) {
			case 1: void open(id, bytes); break;
			case 2:
				if (!stream) break;
				if (!stream.credit) return close(id, 0x49);
				stream.credit--;
				if (stream.socket && !stream.socket.connecting) write(id, stream, bytes.subarray(5));
				else stream.queue.push(bytes.subarray(5));
				break;
			case 4: close(id); break;
			default: ws.close(1002);
		}
	});
	send(3, 0, windowSize);
}
