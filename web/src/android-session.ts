// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
import { decodeSnapshot, encodeSnapshot, type KernelSnapshot } from "../../js/web.ts";

export const androidSession = (cpus: number, gpu: boolean, checkpoint: boolean, dex64: boolean, activity: string | null, probe: boolean, network: boolean) => {
	const key = `unkernel-android-v1-${cpus}-${gpu ? "gpu" : "software"}-${checkpoint ? "disk" : "ram"}-${dex64 ? "dex64" : "dex32"}-${probe ? `probe-${activity ?? "apk"}` : activity ?? "apk"}${network && !checkpoint ? "-net" : ""}`;
	type Meta = { packageName: string; snapshot?: string };
	return {
		key,
		meta(): Meta | undefined {
			try {
				const item = JSON.parse(localStorage.getItem(key) ?? "null") as Meta | null;
				if (item && /^[a-zA-Z0-9_.]+$/.test(item.packageName) &&
					(item.snapshot === undefined || /^android-[a-f0-9-]+\.kwsnap(\.gz)?$/.test(item.snapshot))) return item;
			} catch { /* Local metadata unavailable. */ }
		},
		installed(packageName: string) {
			localStorage.setItem(key, JSON.stringify({ packageName }));
		},
		async read(name: string) {
			const root = await navigator.storage.getDirectory();
			const file = await (await root.getFileHandle(name)).getFile();
			const bytes = name.endsWith(".gz")
				? await new Response(file.stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer()
				: await file.arrayBuffer();
			return decodeSnapshot(new Uint8Array(bytes));
		},
		async save(packageName: string, snap: KernelSnapshot, previous: string | undefined) {
			const root = await navigator.storage.getDirectory();
			const name = `android-${crypto.randomUUID()}.kwsnap.gz`;
			const bytes = encodeSnapshot(snap) as Uint8Array<ArrayBuffer>;
			let size: number;
			try {
				const file = await root.getFileHandle(name, { create: true });
				const writer = await file.createWritable();
				let offset = 0;
				const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
					pull(controller) {
						if (offset === bytes.length) { controller.close(); return; }
						const end = Math.min(offset + 1024 * 1024, bytes.length);
						controller.enqueue(bytes.subarray(offset, end));
						offset = end;
					},
				});
				await source.pipeThrough(new CompressionStream("gzip")).pipeTo(writer);
				size = (await file.getFile()).size;
				localStorage.setItem(key, JSON.stringify({ packageName, snapshot: name }));
			} catch (error) {
				await root.removeEntry(name).catch(() => {});
				throw error;
			}
			if (previous && previous !== name) await root.removeEntry(previous).catch(() => {});
			return size;
		},
	};
};
