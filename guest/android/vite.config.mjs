// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
import { fileURLToPath } from "node:url";
import { attachAndroidRelay } from "./network-relay.mjs";

const path = relative => fileURLToPath(new URL(relative, import.meta.url));
export default {
	root: path("../../web"),
	plugins: [{
		name: "unkernel-android-network",
		configureServer(server) {
			if (server.httpServer) attachAndroidRelay(server.httpServer);
		},
	}],
	server: {
		host: "127.0.0.1",
		headers: {
			"Cross-Origin-Opener-Policy": "same-origin",
			"Cross-Origin-Embedder-Policy": "require-corp",
		},
		fs: { allow: [path("../..")] },
	},
};
