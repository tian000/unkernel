// SPDX-License-Identifier: MIT
import { createKernel, webCpuBlocker, type Subprocess } from "../../js/web.ts";
import { openAndroidFramebuffer } from "./android-vnc.ts";
import { androidSession } from "./android-session.ts";

const fileInput = document.querySelector<HTMLInputElement>("#apk")!;
const start = document.querySelector<HTMLButtonElement>("#start")!;
const resume = document.querySelector<HTMLButtonElement>("#resume")!;
const save = document.querySelector<HTMLButtonElement>("#save")!;
const status = document.querySelector<HTMLElement>("#status")!;
const startupProgress = document.querySelector<HTMLProgressElement>("#startup-progress")!;
const display = document.querySelector<HTMLCanvasElement>("#display")!;
const diagnostics = document.querySelector<HTMLElement>("#diagnostics")!;
const captureStats = document.querySelector<HTMLElement>("#capture-stats")!;
const context = display.getContext("2d")!;
const sample = document.createElement("canvas");
sample.width = 24;
sample.height = 54;
const sampleContext = sample.getContext("2d", { willReadFrequently: true })!;
const artifact = (file: string) => new URL(`/android-probe/${file}`, location.href);
const env = { PATH: "/system/bin:/vendor/bin" };
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const opts = new URLSearchParams(location.search);
const glesProbe = opts.get("probe") === "gles";
const counterProbe = opts.get("probe") === "counter";
const networkProbe = opts.get("probe") === "network";
const builtinProbe = glesProbe || counterProbe || networkProbe;
const useGpu = opts.get("gpu") === "virgl";
const dex64 = opts.get("dex64") === "1";
const cpuCount = Number(opts.get("cpus") ?? 1);
const launchComponent = glesProbe ? "dev.unkernel.probe/.GlesActivity" : counterProbe ? "dev.unkernel.probe/.MainActivity" :
	networkProbe ? "dev.unkernel.probe/.NetworkActivity" : opts.get("activity");
const checkpoint = opts.get("checkpoint") === "1";
const network = opts.get("net") === "1" || networkProbe;
const relay = new URL("/_android-network/", location.href);
relay.protocol = location.protocol === "https:" ? "wss:" : "ws:";
const mirror = opts.get("display") !== "capture";
const session = androidSession(cpuCount, useGpu, checkpoint, dex64, launchComponent, builtinProbe, network);
let saved = session.meta();
let vm: Awaited<ReturnType<typeof createWorker>> | undefined;
const createWorker = (options: Parameters<typeof createKernel>[0]) => createKernel({ ...options, worker: true });
let bridge: Subprocess | undefined;
let input: WritableStreamDefaultWriter<Uint8Array> | undefined;
let frameMirror = false;
let mirrorRaf = 0;
let firstFrameAt = 0;
let packageName = "";
let virtualDisplay: Awaited<ReturnType<typeof openAndroidFramebuffer>> | undefined;
let previousPng: Uint8Array | undefined;
let captureFormat: "png" | "raw" = "png";
let pngTrialTime: number | undefined;
let triedRaw = false;
let formatComparison = "";
let previewRunning = false;
let capturing = false;
let refreshRequested = false;
let captureTimer: number | undefined;
let activeUntil = 0;
let captureCost = 0;
let directGpuPreview = false;
let readyForDisplay = false;
let saving = false;
let inputPointer: number | undefined;
let inputMoves = 0;
const inputEncoder = new TextEncoder();

function hasVisiblePixels() {
	sampleContext.drawImage(display, 0, 0, sample.width, sample.height);
	const pixels = sampleContext.getImageData(0, 0, sample.width, sample.height).data;
	for (let i = 0; i < pixels.length; i += 4) {
		if (pixels[i]! > 12 || pixels[i + 1]! > 12 || pixels[i + 2]! > 12) return true;
	}
	return false;
}

function log(line: string) {
	diagnostics.textContent = ((diagnostics.textContent ?? "") + line).slice(-50_000);
}

async function run(file: string, args: string[], timeout = 30_000) {
	const result = await vm!.exec(`/system/bin/${file}`, args, { user: "0", env, signal: AbortSignal.timeout(timeout) });
	if (result.exitCode !== 0) throw new Error(`${file}: ${result.stderr || result.stdout || result.exitCode}`);
	return result.stdout.trim();
}

function startupStatus(message: string, percent?: number) {
	if (status.textContent !== message) status.textContent = message;
	if (percent === undefined) startupProgress.removeAttribute("value");
	else startupProgress.value = percent;
	startupProgress.hidden = false;
}

async function install(apk: File, replace = false) {
	startupStatus("Installing APK… 0%", 0);
	await using pm = await vm!.spawn("/system/bin/pm", ["install", ...(replace ? ["-r"] : []), "-S", String(apk.size)], { pty: false, user: "0", env });
	const progress = new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			received += chunk.byteLength;
			const percent = Math.floor(received * 100 / apk.size);
			if (percent !== lastPercent) {
				lastPercent = percent;
				if (percent === 100) startupStatus("Android is verifying the APK…");
				else startupStatus(`Installing APK… ${percent}%`, percent);
			}
			controller.enqueue(chunk);
		},
	});
	let received = 0;
	let lastPercent = -1;
	const [out, err, end] = await Promise.all([
		new Response(pm.stdout).text(),
		new Response(pm.stderr).text(),
		pm.ended,
		apk.stream().pipeThrough(progress).pipeTo(pm.stdin, { signal: AbortSignal.timeout(240_000) }),
	]);
	if (end.type !== "exit" || end.code !== 0 || out.trim() !== "Success") {
		throw new Error(`APK install failed: ${(out + err).trim()}`);
	}
}

function scheduleCapture(wait: number) {
	window.clearTimeout(captureTimer);
	if (!previewRunning || saving || frameMirror || directGpuPreview || document.hidden) return;
	if (capturing) {
		refreshRequested = true;
		return;
	}
	captureTimer = window.setTimeout(() => void capturePreview(), wait);
}

async function capturePreview() {
	if (document.hidden) return;
	capturing = true;
	const started = performance.now();
	let failed = false;
	let measuredTrial = false;
	try {
		if (virtualDisplay) {
			await virtualDisplay.frame(context);
		} else if (!counterProbe && !triedRaw && pngTrialTime !== undefined) {
			triedRaw = true;
			measuredTrial = true;
			const rawTime = await screencapRaw().then(valid => valid ? performance.now() - started : undefined).catch(() => undefined);
			// Bytes cost more to transfer; skip guest PNG encoding only when that wins overall.
			if (rawTime !== undefined && rawTime < pngTrialTime * 0.85) {
				captureFormat = "raw";
				captureCost = rawTime;
			} else {
				captureCost = pngTrialTime;
			}
			formatComparison = ` · trial: PNG ${Math.round(pngTrialTime)} ms, raw ${rawTime === undefined ? "unavailable" : `${Math.round(rawTime)} ms`}`;
		} else if (captureFormat === "raw") {
			failed = !await screencapRaw();
		} else {
			failed = !await screencap();
			if (!failed && !triedRaw) pngTrialTime = performance.now() - started;
		}
	} catch (error) {
		failed = true;
		if (virtualDisplay) {
			log(`\nDisplay: ${error}\n`);
			await virtualDisplay.close().catch(() => {});
			virtualDisplay = undefined;
		}
	} finally {
		const elapsed = performance.now() - started;
		if (failed && captureFormat === "raw") captureFormat = "png";
		if (!failed && !measuredTrial) {
			captureCost = captureCost ? captureCost * 0.75 + elapsed * 0.25 : elapsed;
		}
		const interactive = performance.now() < activeUntil;
		// Back off when capture is expensive so Android has time to run the app.
		const interval = interactive ? Math.max(125, captureCost * 1.25) : Math.min(2500, Math.max(1500, captureCost * 3));
		const source = virtualDisplay ? "virtual" : captureFormat;
		if (!frameMirror && !directGpuPreview) captureStats.textContent = failed ? "Display capture will retry."
			: `Preview: ${interactive ? "active" : "idle"} (${source}) · ${Math.round(captureCost)} ms per capture · up to ${(1000 / Math.max(interval, captureCost)).toFixed(1)} updates/s${formatComparison}`;
		capturing = false;
		const immediate = refreshRequested;
		refreshRequested = false;
		scheduleCapture(immediate ? 0 : failed ? 1500 : Math.max(0, interval - elapsed));
	}
}

async function screencapRaw() {
	const result = await vm!.exec("/system/bin/screencap", [], {
		user: "0", env, encoding: "buffer", signal: AbortSignal.timeout(8_000), maxBuffer: 8 * 1024 * 1024,
	});
	const bytes = result.stdout;
	// Android 12 writes width, height, pixel format and color space, then tight rows.
	if (result.exitCode !== 0 || bytes.byteLength < 16 || !(bytes.buffer instanceof ArrayBuffer)) return false;
	const header = new DataView(bytes.buffer, bytes.byteOffset, 16);
	const width = header.getUint32(0, true);
	const height = header.getUint32(4, true);
	const format = header.getUint32(8, true);
	if (!width || !height || format !== 1 || bytes.byteLength !== 16 + width * height * 4) return false;
	const colorSpace = header.getUint32(12, true) === 2 ? "display-p3" : "srgb";
	const pixels = new Uint8ClampedArray(bytes.buffer, bytes.byteOffset + 16, width * height * 4);
	if (display.width !== width || display.height !== height) {
		display.width = width;
		display.height = height;
	}
	context.putImageData(new ImageData(pixels, width, height, { colorSpace }), 0, 0);
	previousPng = undefined;
	return true;
}

async function screencap() {
	const result = await vm!.exec(counterProbe ? "/system/bin/cat" : "/system/bin/screencap",
		counterProbe ? ["/data/user/0/dev.unkernel.probe/files/window.png"] : ["-p"], {
		user: "0", env, encoding: "buffer", signal: AbortSignal.timeout(20_000), maxBuffer: 8 * 1024 * 1024,
	});
	if (result.exitCode !== 0 || result.stdout[0] !== 137) return false;
	const png = new Uint8Array(result.stdout);
	if (previousPng?.length === png.length && png.every((byte, i) => byte === previousPng![i])) return true;
	const bitmap = await createImageBitmap(new Blob([png], { type: "image/png" }));
	try {
		if (display.width !== bitmap.width || display.height !== bitmap.height) {
			display.width = bitmap.width;
			display.height = bitmap.height;
		}
		context.drawImage(bitmap, 0, 0);
		previousPng = png;
		return true;
	} finally {
		bitmap.close();
	}
}

async function startVirtualDisplay() {
	const started = await vm!.exec("/system/bin/setprop", ["ctl.start", "vendor.vncserver"], { user: "0", env });
	if (started.exitCode !== 0) throw new Error(started.stderr || "Could not start Android virtual display.");
	let lastError: unknown;
	for (let attempt = 0; attempt < 8; attempt++) {
		try {
			virtualDisplay = await openAndroidFramebuffer(vm!);
			previousPng = undefined;
			return;
		} catch (error) {
			lastError = error;
			await delay(800);
		}
	}
	throw lastError;
}

async function collectGraphicsDiagnostics() {
	for (const [file, args, filter] of [
		["dumpsys", ["activity", "activities"], /ResumedActivity|topResumedActivity|mLastPausedActivity/],
		["dumpsys", ["SurfaceFlinger"], /GLES:|RenderEngine|Display|composition/],
		["logcat", ["-d", "-t", "1200"], /FATAL|AndroidRuntime|screencap|vncserver|SurfaceFlinger|gralloc|ANGLE|EGL|UnkernelGles|virgl|dex2oat/],
	] as const) {
		try {
			const output = await run(file, [...args]);
			log(`\n--- ${file} ${args.join(" ")} ---\n${output.split("\n").filter(line => filter.test(line)).slice(-85).join("\n")}\n`);
		} catch (error) {
			log(`\n${error}\n`);
		}
	}
}

function listenForGpuFrames() {
	const gpu = vm?.gl?.gpu;
	if (!gpu) return;
	const paint = () => {
		if (document.hidden) return;
		const scanout = gpu.scanout;
		if (!scanout) {
			if (directGpuPreview) {
				directGpuPreview = false;
				scheduleCapture(0);
			}
			return;
		}
		const resized = display.width !== scanout.width || display.height !== scanout.height;
		if (resized) {
			display.width = scanout.width;
			display.height = scanout.height;
		}
		if (!gpu.drawFrame(context, resized)) return;
		directGpuPreview = true;
		previousPng = undefined;
		display.hidden = false;
		captureStats.textContent = `Preview: direct virtio-gpu · ${scanout.seq} presented frames`;
	};
	gpu.onFrame = paint;
	document.addEventListener("visibilitychange", paint);
	paint();
}

function paintFrame(data: Uint8ClampedArray<ArrayBuffer>, width: number, height: number) {
	if (display.width !== width || display.height !== height) {
		display.width = width;
		display.height = height;
	}
	context.putImageData(new ImageData(data, width, height), 0, 0);
}

async function startBridge() {
	// kwtty supplies a fresh login environment. ART needs the Android init
	// environment inherited by the zygote, including the APEX boot classpath.
	const launcher = String.raw`
pid=$(/system/bin/pidof zygote64 | /system/bin/cut -d ' ' -f1)
[ -n "$pid" ] || exit 1
vars=$(/system/bin/tr '\000' '\n' < "/proc/$pid/environ") || exit 1
while IFS= read -r entry; do
	case "$entry" in
		ANDROID_*=*|BOOTCLASSPATH=*|DEX2OATBOOTCLASSPATH=*) export "$entry" ;;
	esac
done <<EOF
$vars
EOF
: "${'${'}BOOTCLASSPATH:?zygote did not expose its boot classpath}"
exec /system/bin/app_process64 /system/bin dev.unkernel.bridge.Bridge "$@"
`;
	const proc = await vm!.spawn("/system/bin/sh",
		["-c", launcher, "unkernel-android-bridge", ...(mirror ? ["display"] : [])],
		{ pty: false, user: "0", env: { ...env, CLASSPATH: "/unkernel/android-bridge.jar" } });
	bridge = proc;
	input = proc.stdin.getWriter();
	const sink = new WritableStream<Uint8Array>({ write(bytes) { log(new TextDecoder().decode(bytes)); } });
	void proc.stderr.pipeTo(sink).catch(() => {});
	void proc.stdout.cancel().catch(() => {});
	void proc.ended.then(end => {
		if (bridge !== proc) return;
		log(`\nAndroid bridge exited: ${JSON.stringify(end)}\n`);
		input = undefined;
		bridge = undefined;
		frameMirror = false;
		cancelAnimationFrame(mirrorRaf);
		scheduleCapture(0);
	});
	if (!mirror) return;
	let seq = -1;
	let drawn = 0;
	let lastSample = 0;
	let oldPixels: Uint8ClampedArray<ArrayBuffer> | undefined;
	const listener = new AbortController();
	void proc.ended.then(() => listener.abort());
	const tick = (now: number) => {
		if (bridge !== proc || document.hidden) return;
		mirrorRaf = requestAnimationFrame(tick);
		if (!readyForDisplay || directGpuPreview || capturing || now - lastSample < 1000 / 30) return;
		lastSample = now;
		const updated = vm!.frameSeq;
		if (updated !== seq) {
			const frame = vm!.frame(oldPixels);
			seq = updated;
			if (!frame || frame.width !== 450 || frame.height !== 1000) return;
			oldPixels = frame.data as Uint8ClampedArray<ArrayBuffer>;
			paintFrame(oldPixels, frame.width, frame.height);
			if (!frameMirror) {
				if (!hasVisiblePixels()) return;
				frameMirror = true;
				display.hidden = false;
				log("\nPreview switched to Android compositor mirror.\n");
			}
			captureStats.textContent = `Preview: Android compositor mirror · ${++drawn} presented frames`;
		} else {
			vm!.requestFrame();
		}
	};
	document.addEventListener("visibilitychange", () => {
		cancelAnimationFrame(mirrorRaf);
		if (!document.hidden && bridge === proc) mirrorRaf = requestAnimationFrame(tick);
	}, { signal: listener.signal });
	mirrorRaf = requestAnimationFrame(tick);
}

function recordVisible(bootStart: number) {
	if (firstFrameAt) return;
	firstFrameAt = performance.now();
	log(`\nFirst visible app frame: ${Math.round(firstFrameAt - bootStart)} ms\n`);
	display.hidden = false;
	startupProgress.hidden = true;
	status.textContent = `Android launched ${packageName}.`;
	previewRunning = true;
	save.hidden = useGpu || checkpoint || !navigator.storage?.getDirectory;
	activeUntil = performance.now() + 2000;
	scheduleCapture(0);
}

if (builtinProbe) {
	const label = glesProbe ? "GLES" : networkProbe ? "network" : "counter";
	fileInput.disabled = true;
	start.disabled = false;
	start.textContent = `Boot and launch ${label} probe`;
	status.textContent = `Ready to test Android ${label} (${useGpu ? "virtio-gpu" : "software"}).`;
}
fileInput.addEventListener("change", () => { start.disabled = !fileInput.files?.length; });
resume.hidden = !saved;
if (saved && checkpoint) resume.textContent = "Launch installed APK";
if (saved && opts.get("autorun") === "1") void launch(true);
start.addEventListener("click", () => void launch(false));
resume.addEventListener("click", () => void launch(true));
async function launch(restoring: boolean) {
	const apk = fileInput.files?.[0];
	if (restoring ? !saved : !apk && !builtinProbe) return;
	start.disabled = fileInput.disabled = resume.disabled = true;
	startupStatus(restoring && saved?.snapshot ? "Loading saved Android snapshot…" : "Preparing Android…");
	const decoder = new TextDecoder();
	let diskError: string | undefined;
	const diskReport = () => {
		const disk = vm?.disks[1];
		if (disk) log(`\nAndroid data disk: ${disk.store ?? "no store"}, ${disk.storedBlocks ?? 0} stored blocks, ${disk.flushSeq} flushes${disk.seeded ? ", seeded this boot" : ""}\n`);
	};
	try {
		if (![1, 2, 4].includes(cpuCount)) throw new Error("Use cpus=1, cpus=2, or cpus=4.");
		if (cpuCount > 1) {
			const reason = webCpuBlocker({ worker: true });
			if (reason) throw new Error(reason);
		}
		const bootStart = performance.now();
		let releaseDisk: (() => void) | undefined;
		if (checkpoint) {
			await new Promise<void>((resolve, reject) => {
				void navigator.locks.request(session.key, { ifAvailable: true }, async lock => {
					if (!lock) { reject(new Error("This Android checkpoint is open in another tab.")); return; }
					await new Promise<void>(release => { releaseDisk = release; resolve(); });
				}).catch(reject);
			});
		}
		const restore = restoring && saved?.snapshot ? await session.read(saved.snapshot) : undefined;
		try {
			const template = checkpoint ? await fetch(artifact("android-data.kwsparse.gz")).then(async response => {
				if (!response.ok) throw new Error("Android data disk template is unavailable.");
				return new Uint8Array(await response.arrayBuffer());
			}) : undefined;
			startupStatus(restore ? "Restoring Android…" : "Booting Android…");
			vm = await createWorker({
				kernel: artifact(cpuCount > 1 ? "kernel-smp.wasm" : "kernel.wasm"),
				...(restore ? { restore } : {
					initrd: artifact(networkProbe ? "initrd-network-probe.cpio.gz" : "initrd-runner.cpio.gz"),
					cmdline: "console=hvc0 rdinit=/init printk.devkmsg=on unkernel.android_display=phone" +
						(useGpu ? " unkernel.android_gpu=virgl" : "") +
						(network ? " unkernel.android_net=1" : "") +
						(checkpoint ? " unkernel.android_data=checkpoint" : ""),
				}),
				disks: [{ kind: "http", url: artifact("android.ext4").href, readOnly: true },
					...(template ? [{ kind: "data" as const, template, name: session.key }] : [])],
				display: { width: 450, height: 1000 },
				memoryMiB: 2048,
				cpus: cpuCount,
				...(network ? { net: { kind: "net", backend: { kind: "wisp", servers: [relay.href] } } } : {}),
				...(useGpu ? { gpu: true, gl: { module: artifact("virgl.mjs"), forwarder: false, eager: true } } : {}),
				log(message) { log(`\n${message}\n`); },
				onDiskError(index, error) {
					if (index !== 1) return;
					diskError = String(error);
					log(`\nAndroid data disk write failed: ${diskError}\n`);
				},
				onOutput(bytes) { log(decoder.decode(bytes, { stream: true })); },
			});
			void vm.exited.then(() => releaseDisk?.());
		} catch (error) { releaseDisk?.(); throw error; }
		if (checkpoint && !vm.disks[1]?.persistent) throw new Error("Android persistent data disk is unavailable.");
		if (useGpu) {
			if (!vm.gl?.gpu) throw new Error("The browser did not expose the virtio-gpu 3D renderer.");
			log(`\nBrowser GPU: ${await vm.gl.ready}\n`);
		}
		const deadline = Date.now() + 300_000;
		let ready = false;
		let exited = false;
		let nextNetReport = bootStart + 15_000;
		void vm.exited.then(() => { exited = true; });
		while (!exited && Date.now() < deadline) {
			try {
				ready = await run("getprop", ["sys.boot_completed"], 8_000) === "1";
				if (ready) break;
			} catch { /* The command socket starts during boot. */ }
			if (networkProbe && performance.now() > nextNetReport) {
				nextNetReport = performance.now() + 20_000;
				const crash = await run("logcat", ["-d", "-b", "crash", "-t", "35"], 3000).catch(String);
				const interfaces = await run("ip", ["-brief", "address"], 3000).catch(String);
				log(`\nNetwork probe interfaces:\n${interfaces}\nAndroid crash log:\n${crash}\n`);
			}
			await delay(1000);
		}
		if (!ready) throw new Error("Android did not finish booting.");
		startupStatus(restoring ? "Checking the installed APK…" : "Preparing to install the APK…");
		const stats = await vm.stats();
		log(`\nAndroid boot ready: ${Math.round(performance.now() - bootStart)} ms, ${stats.cpus} CPUs\n`);
		if (stats.cpus !== cpuCount) throw new Error(`Requested ${cpuCount} CPUs, received ${stats.cpus}.`);
		if (checkpoint) {
			diskReport();
			const mounts = await run("cat", ["/proc/mounts"]);
			const data = mounts.split("\n").filter(line => line.split(" ")[1] === "/data").at(-1);
			log(`\nAndroid /data mount: ${data ?? "missing"}\n`);
			if (!data?.startsWith("/dev/wdb /data ext4 ")) throw new Error("Android did not mount the saved data disk.");
		}
		if (dex64) {
			await run("setprop", ["dalvik.vm.dex2oat64.enabled", "true"]);
			if (await run("getprop", ["dalvik.vm.dex2oat64.enabled"]) !== "true") throw new Error("Android did not enable dex2oat64.");
		}
		if (useGpu) {
			const egl = await run("getprop", ["ro.hardware.egl"]);
			const gralloc = await run("getprop", ["ro.hardware.gralloc"]);
			const devices = await run("ls", ["-l", "/dev/dri"]).catch(String);
			log(`\nAndroid graphics: EGL=${egl}, gralloc=${gralloc}\n${devices}\n`);
		}
		if (restore) await run("setprop", ["ctl.start", "lmkd"]).catch(() => {});
		if (restoring) {
			packageName = saved!.packageName;
			if (!(await run("pm", ["path", packageName]).catch(() => "")).startsWith("package:")) {
				if (!checkpoint) throw new Error("The saved Android snapshot is missing its APK.");
				log(`\nInstalled files on Android data disk:\n${await run("ls", ["/data/app"]).catch(String)}\n`);
				diskReport();
				packageName = "";
				if (!apk && !builtinProbe) throw new Error("The saved checkpoint is missing its APK. Choose the original APK to repair it.");
				restoring = false;
			} else log(`\n${restore ? "Resumed guest memory" : "Reused installed APK"}: ${packageName}\n`);
		}
		if (!restoring) {
			startupStatus("Preparing to install the APK…");
			const packages = async () => new Set((await run("pm", ["list", "packages", "-3"])).split("\n").filter(line => line.startsWith("package:")).map(line => line.slice(8).trim()));
			const before = await packages();
			const installStart = performance.now();
			if (checkpoint && !builtinProbe && saved && before.has(saved.packageName)) {
				packageName = saved.packageName;
				await install(apk!, true);
			} else if (builtinProbe) {
				startupStatus("Installing the bundled APK…");
				await run("pm", ["install", "-r", "/unkernel/probe.apk"], 90_000);
			} else await install(apk!);
			log(`\nAPK installed: ${Math.round(performance.now() - installStart)} ms\n`);
			const added = [...await packages()].filter(name => !before.has(name));
			if (!packageName) {
				if (added.length !== 1 || !added[0]) throw new Error("Installed the APK but could not identify its package.");
				packageName = added[0];
			}
			if (checkpoint) {
				startupStatus("Saving the installed APK…");
				await run("sync", []);
				if (!await vm.sync({ timeout: 30_000 })) throw new Error(`Could not flush the installed APK to browser storage${diskError ? `: ${diskError}` : "."}`);
				diskReport();
				session.installed(packageName);
				saved = session.meta();
			}
		}
		startupStatus(restore ? `Resuming ${packageName}…` : `Launching ${packageName}…`);
		if (!restore) {
			const launcherIntent = ["-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER"];
			const resolved = launchComponent || (await run("cmd", ["package", "resolve-activity", "--brief", "--user", "0", ...launcherIntent, "-p", packageName]))
				.split("\n").find(line => line.startsWith(packageName + "/"));
			if (!resolved?.startsWith(packageName + "/")) throw new Error("Could not find a launch activity for the installed APK.");
			await run("input", ["keyevent", "KEYCODE_WAKEUP"]).catch(() => {});
			await run("wm", ["dismiss-keyguard"]).catch(() => {});
			const launch = await run("am", ["start", "--user", "0", ...launcherIntent, "-n", resolved]);
			log(`\n--- Launch result ---\n${launch}\n`);
			if (launch.includes("Error:")) throw new Error(launch);
			if (networkProbe) void reportNetworkProbe();
		}
		if (useGpu) listenForGpuFrames();
		await startBridge().catch(error => log(`\nAndroid bridge: ${error}\n`));
		let blankFrames = 0;
		const renderDeadline = Date.now() + 180_000;
		while (Date.now() < renderDeadline && !exited) {
			const activities = await run("dumpsys", ["activity", "activities"]);
			const foreground = activities.split("\n").some(line =>
				/(?:topResumedActivity|mResumedActivity)/.test(line) && line.includes(packageName + "/"));
			if (foreground) {
				startupStatus(`Waiting for a visible frame from ${packageName}…`);
				try {
					if (!readyForDisplay) {
						readyForDisplay = true;
						if (mirror && bridge) await delay(1800);
					}
					const captured = frameMirror || directGpuPreview || (virtualDisplay ? (await virtualDisplay.frame(context), true) : await screencap());
					if (captured && hasVisiblePixels()) {
						recordVisible(bootStart);
						if (glesProbe) void delay(2500).then(collectGraphicsDiagnostics);
						if (opts.get("bridgeDebug") === "1") void delay(5000).then(async () => {
							for (const [file, args] of [["ls", ["-l", "/dev/fb0", "/system/bin/app_process", "/system/bin/app_process64", "/unkernel"]], ["logcat", ["-d", "-t", "200", "-s", "AndroidRuntime", "System.err", "SurfaceFlinger", "ImageReader_JNI"]]] as const) {
								log(`\n${await run(file, [...args]).catch(String)}\n`);
							}
						});
						return;
					}
				} catch (error) {
					log(`\nDisplay: ${error}\n`);
					await virtualDisplay?.close();
					virtualDisplay = undefined;
				}
				if (++blankFrames === 3) {
					try { await startVirtualDisplay(); }
					catch (error) { log(`\nVirtual display: ${error}\n`); }
				}
			}
			await delay(1800);
		}
		throw new Error(`${packageName} started, but no foreground app frame was verified.`);
	} catch (error) {
		startupProgress.hidden = true;
		status.textContent = String(error);
		if (vm && packageName) await collectGraphicsDiagnostics();
		await vm?.stop();
		vm = undefined;
		packageName = "";
		start.disabled = !apk && !builtinProbe;
		fileInput.disabled = builtinProbe;
		resume.disabled = false;
	}
}

async function reportNetworkProbe() {
	for (let attempt = 0; attempt < 18; attempt++) {
		await delay(4000);
		if (!vm) return;
		const result = await run("logcat", ["-d", "-s", "UnkernelNetProbe:I"], 3500).catch(() => "");
		const report = result.split("\n").find(line => line.includes("Android internet validated:"));
		if (report) {
			log(`\n${report}\n`);
			return;
		}
	}
	log("\nAndroid network probe did not report a result.\n");
}

document.addEventListener("visibilitychange", () => {
	scheduleCapture(0);
});

function sendInput(line: string) {
	const writer = input;
	if (!writer) return false;
	void writer.write(inputEncoder.encode(line + "\n")).catch(error => {
		if (input === writer) { input = undefined; log(`\nAndroid input: ${error}\n`); }
	});
	return true;
}

function point(event: PointerEvent) {
	const rect = display.getBoundingClientRect();
	return [Math.min(719, Math.max(0, Math.floor((event.clientX - rect.left) * 720 / rect.width))),
		Math.min(1599, Math.max(0, Math.floor((event.clientY - rect.top) * 1600 / rect.height)))];
}

function touch(action: number, event: PointerEvent) {
	const [x, y] = point(event);
	activeUntil = performance.now() + 2000;
	if (counterProbe && !frameMirror) {
		if (action !== 1) return;
		void run("am", ["broadcast", "-a", "dev.unkernel.probe.TAP_WINDOW", "-p", "dev.unkernel.probe",
			"--ei", "x", String(x), "--ei", "y", String(y)]).then(() => scheduleCapture(0)).catch(error => log(`\n${error}\n`));
	} else if (sendInput(`touch ${action} ${x} ${y}`)) scheduleCapture(50);
	else if (action === 1) void run("input", ["tap", String(x), String(y)]).then(() => scheduleCapture(0)).catch(error => log(`\n${error}\n`));
}

display.addEventListener("pointerdown", event => {
	if (!previewRunning || saving || inputPointer !== undefined || event.button !== 0) return;
	display.focus({ preventScroll: true });
	inputPointer = event.pointerId;
	display.setPointerCapture(event.pointerId);
	touch(0, event);
});
display.addEventListener("pointermove", event => {
	if (inputPointer !== event.pointerId || (input?.desiredSize ?? 0) <= 0) return;
	const now = performance.now();
	if (now - inputMoves >= 16) { inputMoves = now; touch(2, event); }
});
for (const [type, action] of [["pointerup", 1], ["pointercancel", 3], ["lostpointercapture", 3]] as const) {
	display.addEventListener(type, event => {
		if (inputPointer !== event.pointerId) return;
		inputPointer = undefined;
		touch(action, event);
	});
}

const keys: Record<string, number> = { Enter: 66, Backspace: 67, Tab: 61, Escape: 4,
	ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22, Delete: 112 };
display.addEventListener("keydown", event => {
	if (saving || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
	const code = keys[event.key];
	if (!code && !/^[ -~]$/.test(event.key)) return;
	if (sendInput(code ? `key ${code}` : `text ${event.key}`)) event.preventDefault();
});

save.addEventListener("click", async () => {
	if (!vm || saving || useGpu || checkpoint || inputPointer !== undefined) return;
	save.disabled = saving = true;
	const started = performance.now();
	status.textContent = "Saving the running Android session…";
	const proc = bridge;
	try {
		if (input) await input.close();
		if (proc) await Promise.race([proc.ended, delay(5000).then(() => { if (bridge === proc) return proc.close(); })]);
		while (capturing) await delay(20);
		// The browser guest has no Bluetooth hardware. Its service can keep
		// a traced or blocked thread that the kernel cannot park for a snapshot.
		const bluetooth = "com.android.bluetooth";
		const btPackage = await run("pm", ["path", bluetooth]).catch(() => "");
		if (btPackage.startsWith("package:")) {
			await run("pm", ["disable-user", "--user", "0", bluetooth]);
			await run("am", ["force-stop", "--user", "0", bluetooth]);
		}
		// lmkd owns the pressure trigger that starts the psimon kernel
		// thread. Stop it only while the snapshot is being taken.
		await run("setprop", ["ctl.stop", "lmkd"]);
		for (let i = 0; i < 20; i++) {
			if (await run("getprop", ["init.svc.lmkd"]) === "stopped") break;
			await delay(100);
		}
		const snapshot = await vm.snapshot({ dropCaches: true });
		const size = await session.save(packageName, snapshot, session.meta()?.snapshot);
		status.textContent = `Saved ${Math.round(size / 1048576)} MiB. Reload to resume this APK.`;
		log(`\nAndroid snapshot saved: ${Math.round(performance.now() - started)} ms\n`);
	} catch (error) {
		status.textContent = `Could not save Android: ${error}`;
	} finally {
		await run("setprop", ["ctl.start", "lmkd"]).catch(() => {});
		save.disabled = saving = false;
		await startBridge().catch(error => log(`\nAndroid bridge: ${error}\n`));
		scheduleCapture(0);
	}
});
