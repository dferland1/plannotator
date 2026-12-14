/**
 * Pi review published over the tailnet: the serve orchestration and the owner gate.
 * Every test injects a fake runner, so the real `tailscale` CLI never runs.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { TailscaleRunResult } from "../generated/tailscale.ts";
import { publishOverTailnet, resetTailnetForTests, TailnetPublishError } from "./tailnet.ts";

const OWNED = JSON.stringify({ Self: { UserID: 1 }, User: { "1": { LoginName: "Owner@Example.com" } } });
const SERVE_OUTPUT = [
	"Available within your tailnet:",
	"",
	"https://box.tail1234.ts.net:19432/",
	"|-- proxy http://127.0.0.1:19432",
	"",
	"Serve started and running in the background.",
].join("\n");

function makeRunner(responses: {
	identity?: TailscaleRunResult;
	serveStatus?: TailscaleRunResult;
	serve?: TailscaleRunResult;
}) {
	const calls: string[][] = [];
	const runner = (args: string[]): TailscaleRunResult => {
		calls.push(args);
		if (args[0] === "status") return responses.identity ?? { status: 0, stdout: OWNED, stderr: "" };
		if (args[0] === "serve" && args[1] === "status") return responses.serveStatus ?? { status: 0, stdout: "{}", stderr: "" };
		if (args.includes("off")) return { status: 0, stdout: "", stderr: "" };
		return responses.serve ?? { status: 0, stdout: SERVE_OUTPUT, stderr: "" };
	};
	return { runner, calls };
}

function request(headers: Record<string, string>, url = "/"): IncomingMessage {
	return { headers, url } as unknown as IncomingMessage;
}

function response() {
	const seen: { status?: number; body?: string } = {};
	const res = {
		writeHead: (status: number) => {
			seen.status = status;
		},
		end: (body: string) => {
			seen.body = body;
		},
	} as unknown as ServerResponse;
	return { res, seen };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => resetTailnetForTests());

describe("publishOverTailnet", () => {
	test("publishes the loopback port and returns the tailnet HTTPS URL and host", () => {
		const { runner, calls } = makeRunner({});
		const session = publishOverTailnet(19432, { run: runner });
		expect(session.url).toBe("https://box.tail1234.ts.net:19432");
		expect(session.hostname).toBe("box.tail1234.ts.net");
		expect(calls).toContainEqual(["serve", "--bg", "--https=19432", "http://127.0.0.1:19432"]);
		session.stop();
	});

	test("stop takes down our mapping only, once", () => {
		const { runner, calls } = makeRunner({});
		const session = publishOverTailnet(19432, { run: runner });
		session.stop();
		session.stop();
		expect(calls.filter((args) => args.includes("off"))).toEqual([["serve", "--https=19432", "off"]]);
	});

	test("an HTTPS port other than the local one is honoured", () => {
		const { runner, calls } = makeRunner({
			serve: { status: 0, stdout: SERVE_OUTPUT.replaceAll("19432", "8444"), stderr: "" },
		});
		const session = publishOverTailnet(19432, { run: runner, httpsPort: 8444 });
		expect(calls).toContainEqual(["serve", "--bg", "--https=8444", "http://127.0.0.1:19432"]);
		session.stop();
		expect(calls.at(-1)).toEqual(["serve", "--https=8444", "off"]);
	});

	test("never overwrites a mapping already on the HTTPS port", () => {
		const { runner, calls } = makeRunner({
			serveStatus: {
				status: 0,
				stdout: JSON.stringify({
					TCP: { "19432": { HTTPS: true } },
					Web: { "box.tail1234.ts.net:19432": { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } },
				}),
				stderr: "",
			},
		});
		expect(() => publishOverTailnet(19432, { run: runner })).toThrow(/already routes port 19432/);
		expect(calls.some((args) => args.includes("--bg"))).toBe(false);
		expect(calls.some((args) => args.includes("off"))).toBe(false);
	});

	test("fails closed on serve status it cannot read", () => {
		const { runner, calls } = makeRunner({ serveStatus: { status: 0, stdout: "not json", stderr: "" } });
		expect(() => publishOverTailnet(19432, { run: runner })).toThrow(TailnetPublishError);
		expect(calls.some((args) => args.includes("--bg"))).toBe(false);
	});

	test("says why when this user may not change the serve config", () => {
		const { runner } = makeRunner({
			serve: { status: 1, stdout: "", stderr: "Access denied: serve config denied\n\nUse 'sudo tailscale serve --bg'." },
		});
		expect(() => publishOverTailnet(19432, { run: runner })).toThrow(/serve/i);
	});

	test("takes a mapping back down when serve printed no URL for our port", () => {
		const { runner, calls } = makeRunner({ serve: { status: 0, stdout: "Serve started.", stderr: "" } });
		expect(() => publishOverTailnet(19432, { run: runner })).toThrow(/could not find an https/);
		expect(calls.at(-1)).toEqual(["serve", "--https=19432", "off"]);
	});

	test("a machine with no named owner and no allowlist is refused before anything is published", () => {
		const { runner, calls } = makeRunner({
			identity: { status: 0, stdout: JSON.stringify({ Self: { UserID: 1, Tags: ["tag:server"] }, User: {} }), stderr: "" },
		});
		expect(() => publishOverTailnet(19432, { run: runner })).toThrow(/tagged Tailscale device/);
		expect(calls.some((args) => args[0] === "serve")).toBe(false);
	});
});

describe("the owner gate", () => {
	const serve = { "x-forwarded-for": "100.64.0.9", "tailscale-user-login": "owner@example.com" };

	test("this machine's own tab (no serve headers) passes", () => {
		const { runner } = makeRunner({});
		const session = publishOverTailnet(19432, { run: runner });
		const { res, seen } = response();
		expect(session.refuse(request({ host: "127.0.0.1:19432" }), res)).toBe(false);
		expect(seen.status).toBeUndefined();
		session.stop();
	});

	test("the owner's tab through serve passes, whatever the login's case", () => {
		const { runner } = makeRunner({});
		const session = publishOverTailnet(19432, { run: runner });
		const { res } = response();
		expect(session.refuse(request({ ...serve, "tailscale-user-login": "OWNER@Example.com" }), res)).toBe(false);
		session.stop();
	});

	test("another account gets the refusal page, and an API call gets JSON", async () => {
		const { runner } = makeRunner({});
		const session = publishOverTailnet(19432, { run: runner });
		const other = { ...serve, "tailscale-user-login": "someone@else.com" };

		const page = response();
		expect(session.refuse(request(other, "/"), page.res)).toBe(true);
		await settle();
		expect(page.seen.status).toBe(403);
		expect(page.seen.body).toContain("owner");

		const api = response();
		expect(session.refuse(request(other, "/api/plan"), api.res)).toBe(true);
		await settle();
		expect(api.seen.status).toBe(403);
		expect(JSON.parse(api.seen.body as string).code).toBe("tailnet_identity_refused");
		session.stop();
	});

	test("a request through serve with no login (a tagged device) is refused", () => {
		const { runner } = makeRunner({});
		const session = publishOverTailnet(19432, { run: runner });
		const { res } = response();
		expect(session.refuse(request({ "x-forwarded-for": "100.64.0.9" }), res)).toBe(true);
		session.stop();
	});

	test("a funnel request is refused whatever it carries", () => {
		const { runner } = makeRunner({});
		const session = publishOverTailnet(19432, { run: runner });
		const { res } = response();
		expect(session.refuse(request({ ...serve, "tailscale-funnel-request": "?1" }), res)).toBe(true);
		session.stop();
	});
});
