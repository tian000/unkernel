// SPDX-License-Identifier: MIT
import type { KernelHandle } from "../../js/web.ts";

/** Read Redroid's virtual display over the guest's private loopback. */
export async function openAndroidFramebuffer(vm: KernelHandle) {
	const socket = await vm.connect(5900, { timeout: 4000 });
	const reader = socket.readable.getReader();
	const writer = socket.writable.getWriter();
	let remaining = new Uint8Array(0) as Uint8Array<ArrayBufferLike>;
	const read = async (length: number) => {
		if (length > 16 * 1024 * 1024) throw new Error("Unexpected Android display packet size.");
		const bytes = new Uint8Array(length);
		for (let cursor = 0; cursor < length;) {
			if (!remaining.length) {
				const next = await reader.read();
				if (next.done) throw new Error("Android display stream closed.");
				remaining = next.value;
			}
			const count = Math.min(remaining.length, length - cursor);
			bytes.set(remaining.subarray(0, count), cursor);
			remaining = remaining.subarray(count);
			cursor += count;
		}
		return bytes;
	};
	const close = () => socket.close();
	const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let timeout: number | undefined;
	try {
		timeout = window.setTimeout(() => void close(), 15_000);
		const version = new TextDecoder().decode(await read(12));
		if (!/^RFB 003\.00[89]\n$/.test(version)) throw new Error(`Unsupported Android display protocol: ${version.trim()}`);
		await writer.write(new TextEncoder().encode("RFB 003.008\n"));
		const methods = await read((await read(1))[0]!);
		if (!methods.includes(1)) throw new Error("Guest display server does not offer its local no-auth mode.");
		await writer.write(Uint8Array.of(1));
		if (view(await read(4)).getUint32(0) !== 0) throw new Error("Guest display handshake failed.");
		await writer.write(Uint8Array.of(1)); // Shared client.
		const init = view(await read(24));
		const width = init.getUint16(0);
		const height = init.getUint16(2);
		if (!width || !height || width * height > 1_500_000) throw new Error("Unexpected Android display dimensions.");
		await read(init.getUint32(20));

		// Raw, little-endian RGBX8888. Redroid's server handles the color shifts.
		await writer.write(Uint8Array.of(0, 0, 0, 0, 32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 0, 8, 16, 0, 0, 0));
		await writer.write(Uint8Array.of(2, 0, 0, 1, 0, 0, 0, 0));
		return {
			close,
			async frame(context: CanvasRenderingContext2D) {
				const request = Uint8Array.of(3, 0, 0, 0, 0, 0, 0, 0, 0, 0);
				view(request).setUint16(6, width);
				view(request).setUint16(8, height);
				const frameTimeout = window.setTimeout(() => void close(), 15_000);
				try {
					await writer.write(request);
					if ((await read(1))[0] !== 0) throw new Error("Unexpected message from Android display.");
					const rects = view(await read(3)).getUint16(1);
					if (context.canvas.width !== width || context.canvas.height !== height) {
						context.canvas.width = width;
						context.canvas.height = height;
					}
					for (let i = 0; i < rects; i++) {
						const header = view(await read(12));
						const x = header.getUint16(0), y = header.getUint16(2);
						const w = header.getUint16(4), h = header.getUint16(6);
						if (header.getInt32(8) !== 0 || !w || !h || x + w > width || y + h > height) {
							throw new Error("Invalid Android display rectangle.");
						}
						const bytes = await read(w * h * 4);
						for (let j = 3; j < bytes.length; j += 4) bytes[j] = 255;
						context.putImageData(new ImageData(new Uint8ClampedArray(bytes.buffer), w, h), x, y);
					}
				} finally {
					window.clearTimeout(frameTimeout);
				}
			},
		};
	} catch (e) {
		await close();
		throw e;
	} finally {
		window.clearTimeout(timeout);
	}
}
