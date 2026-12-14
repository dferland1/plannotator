/**
 * Pi review server: findings handed in at start show up as external annotations, and a
 * review asked to publish over the tailnet that cannot leaves nothing listening.
 * The real `tailscale` never runs: the publish test empties PATH.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NO_BROWSER } from "../../../tests/helpers/no-browser.ts";
import { startReviewServer } from "./serverReview.ts";

const ENV_KEYS = ["PLANNOTATOR_DATA_DIR", "PLANNOTATOR_PORT", "PLANNOTATOR_REMOTE", "PLANNOTATOR_BROWSER", "PLANNOTATOR_TAILSCALE", "PATH"] as const;
const saved: Record<string, string | undefined> = {};
let dataDir = "";

beforeEach(() => {
	for (const key of ENV_KEYS) saved[key] = process.env[key];
	dataDir = mkdtempSync(join(tmpdir(), "plannotator-pi-review-seed-"));
	process.env.PLANNOTATOR_DATA_DIR = dataDir;
	process.env.PLANNOTATOR_REMOTE = "0";
	process.env.PLANNOTATOR_BROWSER = NO_BROWSER;
	delete process.env.PLANNOTATOR_PORT;
	delete process.env.PLANNOTATOR_TAILSCALE;
});

afterEach(() => {
	for (const key of ENV_KEYS) {
		if (saved[key] === undefined) delete process.env[key];
		else process.env[key] = saved[key]!;
	}
	rmSync(dataDir, { recursive: true, force: true });
});

const start = (extra: Record<string, unknown> = {}) =>
	startReviewServer({
		rawPatch: "",
		gitRef: "HEAD",
		origin: "pi",
		htmlContent: "<!doctype html><html><body>review</body></html>",
		...extra,
	});

const listening = (port: number) =>
	new Promise<boolean>((resolve) => {
		const socket = createConnection({ port, host: "127.0.0.1" });
		socket.once("connect", () => {
			socket.destroy();
			resolve(true);
		});
		socket.once("error", () => resolve(false));
	});

describe("seedAnnotations", () => {
	test("a general finding is in the review's annotation list when it opens", async () => {
		const server = await start({
			seedAnnotations: [{ source: "adversarial-review", scope: "general", type: "concern", text: "The retry hides the root cause." }],
		});
		try {
			const res = await fetch(`http://127.0.0.1:${server.port}/api/external-annotations`);
			const body = (await res.json()) as { annotations: { source: string; scope: string; text: string }[] };
			expect(body.annotations).toHaveLength(1);
			expect(body.annotations[0]).toMatchObject({ source: "adversarial-review", scope: "general", text: "The retry hides the root cause." });
		} finally {
			server.stop();
		}
	});

	test("a line finding keeps its file and lines", async () => {
		const server = await start({
			seedAnnotations: [{ source: "adversarial-review", scope: "line", filePath: "src/a.ts", lineStart: 3, lineEnd: 4, text: "Off by one." }],
		});
		try {
			const res = await fetch(`http://127.0.0.1:${server.port}/api/external-annotations`);
			const body = (await res.json()) as { annotations: Record<string, unknown>[] };
			expect(body.annotations[0]).toMatchObject({ filePath: "src/a.ts", lineStart: 3, lineEnd: 4 });
		} finally {
			server.stop();
		}
	});

	test("a malformed set is logged and the review still opens, with none", async () => {
		const errors: string[] = [];
		const original = console.error;
		console.error = (...args: unknown[]) => void errors.push(args.join(" "));
		const server = await start({ seedAnnotations: [{ scope: "general", text: "no source" }] });
		console.error = original;
		try {
			expect(errors.join("\n")).toContain("seed annotations rejected");
			const res = await fetch(`http://127.0.0.1:${server.port}/api/external-annotations`);
			expect(((await res.json()) as { annotations: unknown[] }).annotations).toEqual([]);
		} finally {
			server.stop();
		}
	});

	test("none given: the list is empty", async () => {
		const server = await start();
		try {
			const res = await fetch(`http://127.0.0.1:${server.port}/api/external-annotations`);
			expect(((await res.json()) as { annotations: unknown[] }).annotations).toEqual([]);
		} finally {
			server.stop();
		}
	});
});

describe("tailnet publish that cannot happen", () => {
	test("throws with the reason and leaves no listener behind", async () => {
		// A port that is free now, pinned, so the probe below knows which socket to look at.
		const probe = createServer();
		await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
		const port = (probe.address() as { port: number }).port;
		await new Promise<void>((resolve) => probe.close(() => resolve()));
		process.env.PLANNOTATOR_PORT = String(port);
		// No `tailscale` on PATH: the publish fails after the server bound, before anything is mapped.
		process.env.PATH = mkdtempSync(join(tmpdir(), "plannotator-empty-path-"));
		await expect(start({ tailnet: true })).rejects.toThrow(/Could not publish the review over the tailnet/);
		expect(await listening(port)).toBe(false);
	});

	test("PLANNOTATOR_TAILSCALE=1 alone asks for it", async () => {
		process.env.PATH = mkdtempSync(join(tmpdir(), "plannotator-empty-path-"));
		process.env.PLANNOTATOR_TAILSCALE = "1";
		await expect(start()).rejects.toThrow(/Could not publish the review over the tailnet/);
	});

	test("PLANNOTATOR_TAILSCALE=0 beats the option's default and the review stays local", async () => {
		process.env.PLANNOTATOR_TAILSCALE = "0";
		const server = await start();
		try {
			expect(server.published).toBe(false);
			expect(await listening(server.port)).toBe(true);
		} finally {
			server.stop();
		}
	});
});
