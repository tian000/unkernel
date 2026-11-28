// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { createKernel } from "../../js/node.ts";

const { values: args } = parseArgs({ options: {
	apk: { type: "string" }, activity: { type: "string" }, cpus: { type: "string", default: "1" },
	dex64: { type: "boolean" }, initrd: { type: "string", default: "initrd.cpio.gz" },
	kernel: { type: "string" },
	tap: { type: "string" }, stream: { type: "boolean" },
} });
const cpus = Number(args.cpus);
if (![1, 2, 4].includes(cpus)) throw new Error("Use --cpus 1, 2, or 4.");
const asset = name => new URL(`../../web/public/android-probe/${name}`, import.meta.url);
const component = args.apk ? args.activity : "dev.unkernel.probe/.GlesActivity";
if (!component || !/^[\w.]+\/[\w.$]+$/.test(component)) throw new Error("Use --activity package.name/.MainActivity with --apk.");
const pkg = component.split("/")[0];
const env = { PATH: "/system/bin:/vendor/bin" };
const started = performance.now();
const ms = time => Math.round(performance.now() - time);
const record = data => console.log(JSON.stringify(data));
const delay = time => new Promise(resolve => setTimeout(resolve, time));
const vm = await createKernel({
	kernel: args.kernel ? pathToFileURL(args.kernel) : asset(cpus > 1 ? "kernel-smp.wasm" : "kernel.wasm"),
	initrd: asset(args.initrd),
	disks: [{ kind: "file", path: asset("android.ext4").pathname, readOnly: true }],
	cmdline: "console=hvc0 rdinit=/init printk.devkmsg=on unkernel.android_display=phone",
	cpus, memoryMiB: 2048, worker: true, profile: { hz: 0, insns: 1_000_000 },
	onOutput: bytes => process.stderr.write(bytes),
});

async function run(file, arguments_, timeout = 30_000) {
	const result = await vm.exec(`/system/bin/${file}`, arguments_, { user: "0", env, signal: AbortSignal.timeout(timeout), maxBuffer: 3 * 1024 * 1024 });
	if (result.exitCode !== 0) throw new Error(`${file}: ${result.stderr || result.stdout || result.exitCode}`);
	return result.stdout.trim();
}
async function install() {
	if (!args.apk) return run("pm", ["install", "-r", "/unkernel/probe.apk"], 90_000);
	const { size } = await stat(args.apk);
	await using pm = await vm.spawn("/system/bin/pm", ["install", "-S", String(size)],
		{ user: "0", env, pty: false, signal: AbortSignal.timeout(240_000) });
	const [out, err, end] = await Promise.all([
		new Response(pm.stdout).text(), new Response(pm.stderr).text(), pm.ended,
		Readable.toWeb(createReadStream(args.apk)).pipeTo(pm.stdin, { signal: AbortSignal.timeout(240_000) }),
	]);
	if (end.type !== "exit" || end.code !== 0) throw new Error(`pm install: ${out} ${err}`);
	return out.trim();
}
function topBetween(before, after) {
	const counts = new Map(before?.files.map(file => [file.path, file.insnSamples]));
	return after?.files.map(file => ({ path: file.path, samples: file.insnSamples - (counts.get(file.path) ?? 0) }))
		.filter(file => file.samples > 0).sort((a, b) => b.samples - a.samples).slice(0, 12);
}

async function checkFrameStream() {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 20_000);
	try {
		await using process = await vm.spawn("/system/bin/screenrecord",
			["--output-format=frames", "--size", "360x800", "-"],
			{ user: "0", env, pty: false, signal: controller.signal });
		const errors = new Response(process.stderr).text().catch(() => "");
		const packet = new Uint8Array(20 + 360 * 800 * 3);
		let filled = 0, frames = 0;
		const start = performance.now();
		try {
			for await (const chunk of process.stdout) {
				for (let offset = 0; offset < chunk.length;) {
					const length = Math.min(chunk.length - offset, packet.length - filled);
					packet.set(chunk.subarray(offset, offset + length), filled);
					offset += length;
					filled += length;
					if (filled !== packet.length) continue;
					const header = new DataView(packet.buffer);
					const fields = [0, 4, 8, 12, 16].map(offset => header.getUint32(offset, true));
					if (fields.join(",") !== [packet.length - 4, 360, 800, 1080, 3].join(",")) {
						throw new Error(`Unexpected screenrecord header: ${fields.join(",")}`);
					}
					record({ phase: "stream-frame", frame: ++frames, ms: ms(start) });
					filled = 0;
					if (frames >= 5) return;
				}
			}
			record({ phase: "stream-ended", frames, stderr: await errors });
		} finally {
			controller.abort();
		}
	} catch (error) {
		record({ phase: "stream-error", error: String(error) });
	} finally {
		clearTimeout(timeout);
	}
}

try {
	let ready = false;
	while (!ready && ms(started) < 240_000) {
		ready = await run("getprop", ["sys.boot_completed"], 5000).then(out => out === "1", () => false);
		if (!ready) await delay(1000);
	}
	if (!ready) throw new Error("Android did not finish booting.");
	const stats = await vm.stats();
	record({ phase: "boot", ms: ms(started), requestedCpus: cpus, actualCpus: stats.cpus });
	if (stats.cpus !== cpus) throw new Error("The requested CPU count was not available.");
	if (args.dex64) await run("setprop", ["dalvik.vm.dex2oat64.enabled", "true"]);
	const setting = await run("getprop", ["dalvik.vm.dex2oat64.enabled"]);
	if (args.dex64 && setting !== "true") throw new Error("Android did not enable dex2oat64.");
	const beforeInstall = await vm.profile();
	const installStart = performance.now();
	const result = await install();
	record({ phase: "install", ms: ms(installStart), dex64: setting, result });
	if (result !== "Success") throw new Error(result);
	const beforeLaunch = await vm.profile();
	await run("input", ["keyevent", "KEYCODE_WAKEUP"]);
	await run("wm", ["dismiss-keyguard"]);
	const launch = performance.now();
	const launchOutput = await run("am", ["start", "-W", "-n", component], 120_000);
	record({ phase: "activity-start", ms: ms(launch), output: launchOutput });
	let gfx = "";
	let frames = 0;
	while (ms(launch) < 75_000) {
		gfx = await run("dumpsys", ["gfxinfo", pkg]);
		frames = Number(gfx.match(/Total frames rendered: (\d+)/)?.[1] ?? 0);
		if (frames > 0) break;
		await delay(2500);
	}
	record({ phase: "activity-frames", ms: ms(launch), frames });
	const launchProfile = await vm.profile();
	record({ phase: "instructions", install: topBetween(beforeInstall, beforeLaunch), launch: topBetween(beforeLaunch, launchProfile) });
	if (args.tap && frames > 0) {
		if (!/^\d+,\d+$/.test(args.tap)) throw new Error("Use --tap x,y.");
		await run("dumpsys", ["gfxinfo", pkg, "reset"]);
		const tapStarted = performance.now();
		await run("input", ["tap", ...args.tap.split(",")]);
		record({ phase: "tap-injection", ms: ms(tapStarted) });
		await delay(3000);
		record({ phase: "tap-instructions", files: topBetween(launchProfile, await vm.profile()) });
		gfx = await run("dumpsys", ["gfxinfo", pkg]);
	}
	const logs = await run("logcat", ["-d", "-v", "brief", "-s", "installd:V", "dex2oat64:I", "UnkernelGles:I"]);
	record({ phase: "diagnostics", gfx: gfx.split("\n").filter(line => /frames|Janky|percentile/i.test(line)).slice(0, 12),
		logs: logs.split("\n").filter(line => /dex2oat|UnkernelGles/.test(line)).slice(-14) });
	if (args.stream) await checkFrameStream();
} finally {
	await vm.stop();
}
