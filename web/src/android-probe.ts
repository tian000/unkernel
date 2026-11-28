// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
import { createKernel, type KernelHandle } from "../../js/web.ts";

const start = document.querySelector<HTMLButtonElement>("#start")!;
const status = document.querySelector<HTMLElement>("#status")!;
const display = document.querySelector<HTMLImageElement>("#display")!;
const log = document.querySelector<HTMLElement>("#log")!;
const artifact = (file: string) => new URL(`/android-probe/${file}`, location.href);

let vm: KernelHandle | undefined;
let screenUrl: string | undefined;
let tapping = false;
let useWindowFrame = false;
const androidEnv = { PATH: "/system/bin:/vendor/bin" };
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function run(file: string, args: string[], deadline = 30_000) {
	const result = await vm!.exec(`/system/bin/${file}`, args, { user: "0", env: androidEnv, signal: AbortSignal.timeout(deadline) });
	if (result.exitCode !== 0) throw new Error(`${file}: ${result.stderr || result.stdout || result.exitCode}`);
	return result.stdout;
}

async function readFrame(file: string, args: string[]) {
	const result = await vm!.exec(`/system/bin/${file}`, args, {
		user: "0", encoding: "buffer", signal: AbortSignal.timeout(30_000), maxBuffer: 4 * 1024 * 1024,
	});
	if (result.exitCode !== 0 || result.stdout[0] !== 137) throw new Error(`${file} did not return a PNG frame`);
	return new Blob([new Uint8Array(result.stdout)], { type: "image/png" });
}

async function isBlack(blob: Blob) {
	const bmp = await createImageBitmap(blob);
	try {
		const canvas = document.createElement("canvas");
		canvas.width = canvas.height = 32;
		const context = canvas.getContext("2d")!;
		context.drawImage(bmp, 0, 0, 32, 32);
		return !context.getImageData(0, 0, 32, 32).data.some((value, i) => i % 4 !== 3 && value > 12);
	} finally {
		bmp.close();
	}
}

async function frame() {
	let png: Blob | undefined;
	if (!useWindowFrame) {
		png = await readFrame("screencap", ["-p"]);
		useWindowFrame = await isBlack(png);
	}
	// SurfaceFlinger may produce black frames in this guest. The probe can
	// draw its real Android window into a software bitmap in that case.
	if (useWindowFrame) {
		png = await readFrame("cat", ["/data/user/0/dev.unkernel.probe/files/window.png"]);
	}
	const url = URL.createObjectURL(png!);
	try {
		display.src = url;
		await display.decode();
	} catch (error) {
		URL.revokeObjectURL(url);
		throw error;
	}
	if (screenUrl) URL.revokeObjectURL(screenUrl);
	screenUrl = url;
	display.hidden = false;
}

start.addEventListener("click", async () => {
	start.disabled = true;
	status.textContent = "Booting Android…";
	const decoder = new TextDecoder();
	try {
		vm = await createKernel({
			kernel: artifact("kernel.wasm"),
			initrd: artifact("initrd.cpio.gz"),
			cmdline: "console=hvc0 rdinit=/init printk.devkmsg=on",
			disks: [{ kind: "http", url: artifact("android.ext4").href, readOnly: true }],
			memoryMiB: 2048,
			worker: true,
			onOutput(bytes) {
				log.textContent = (log.textContent + decoder.decode(bytes, { stream: true })).slice(-30_000);
				log.scrollTop = log.scrollHeight;
			},
		});
		let stopped = false;
		void vm.exited.then(exit => {
			stopped = true;
			status.textContent = `Android stopped: ${exit.reason}`;
			display.hidden = true;
		});
		const deadline = Date.now() + 300_000;
		let ready = false;
		while (!stopped && Date.now() < deadline) {
			try {
				ready = (await run("getprop", ["sys.boot_completed"])).trim() === "1";
				if (ready) break;
			} catch {
				// The control service starts after Android mounts /data.
			}
			await delay(1000);
		}
		if (stopped) return;
		if (!ready) throw new Error("Android did not finish booting; see the boot log");
		status.textContent = "Installing the ARM64 probe APK…";
		const installed = await run("pm", ["install", "-r", "/unkernel/probe.apk"], 120_000);
		if (!installed.includes("Success")) throw new Error(installed.trim());
		status.textContent = "Launching the Android activity…";
		await run("am", ["start", "-W", "-n", "dev.unkernel.probe/.MainActivity"], 90_000);
		await frame();
		status.textContent = "APK launched. Click the Android button to increment the counter.";
	} catch (error) {
		status.textContent = String(error);
	}
});

display.addEventListener("pointerup", async event => {
	if (tapping || !vm || !display.naturalWidth) return;
	const bounds = display.getBoundingClientRect();
	const x = Math.floor((event.clientX - bounds.left) * display.naturalWidth / bounds.width);
	const y = Math.floor((event.clientY - bounds.top) * display.naturalHeight / bounds.height);
	if (x < 0 || y < 0 || x >= display.naturalWidth || y >= display.naturalHeight) return;
	tapping = true;
	try {
		if (useWindowFrame) {
			// In window mode the coordinates belong to the probe's own view,
			// so the probe hit-tests the tap without relying on screen focus.
			const result = await run("am", ["broadcast", "--user", "0", "--receiver-foreground",
				"-a", "dev.unkernel.probe.TAP_WINDOW", "-p", "dev.unkernel.probe",
				"--ei", "x", String(x), "--ei", "y", String(y)]);
			if (!result.includes("result=200")) throw new Error(`Probe tap (${x}, ${y}): ${result.trim()}`);
		} else {
			await run("input", ["tap", String(x), String(y)]);
			await delay(250);
		}
		await frame();
		status.textContent = "APK launched. Click the Android button to increment the counter.";
	} catch (error) {
		status.textContent = String(error);
	} finally {
		tapping = false;
	}
});
