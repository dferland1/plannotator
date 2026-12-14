/**
 * Publish a Pi review server over the tailnet (the Pi mirror of the Bun CLI's
 * `--tailscale`, packages/server/tailscale-serve.ts and session-tailnet.ts).
 *
 * The server stays bound to loopback. `tailscale serve` puts an HTTPS tailnet
 * port in front of it, so another device on the tailnet reaches the review
 * with TLS while nothing listens beyond localhost. This is serve, never funnel.
 *
 * Rules, as in the Bun CLI:
 *   - A serve mapping already on our HTTPS port is never overwritten.
 *     Unreadable `serve status` output fails closed.
 *   - Our mapping is removed when the review stops, and on process exit.
 *     `--bg` mappings outlive a hard kill; the warning names the command.
 *   - Only the Tailscale account that owns this computer may open the session.
 *     Every other account gets the refusal page.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import {
	buildServeArgs,
	buildServeOffArgs,
	describeTailscaleFailure,
	explainTailscaleSetup,
	extractServeHttpsUrl,
	parseTailscaleSelfIdentity,
	runTailscale,
	serveStatusProxy,
	TAILSCALE_CLI_TIMEOUT_MS,
	TAILSCALE_SERVE_TIMEOUT_MS,
	type TailscaleRunner,
} from "../generated/tailscale.ts";
import { tailnetAudience, type TailnetAudience } from "../generated/tailnet-audience.ts";
import { normalizeTailnetLogin, TAILSCALE_LOGIN_HEADER } from "../generated/inbox/tailnet.ts";
import { decodeTailscaleHeaderValue } from "../generated/tailscale.ts";
import { tailnetNotOwnerResponse } from "../generated/inbox/tailnet-refusal.ts";
import { loadConfig, resolveInboxTailscaleAllow } from "../generated/config.ts";

export class TailnetPublishError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TailnetPublishError";
	}
}

/** What a published session gives its server. */
export interface TailnetSession {
	/** The HTTPS URL a tailnet device opens. */
	url: string;
	/** The MagicDNS name the browser sends as Host. */
	hostname: string;
	/** Answers 403 and returns true when the request is not the owner's (or this machine's own). */
	refuse(req: IncomingMessage, res: ServerResponse): boolean;
	/** Take the mapping down. Safe to call more than once. */
	stop(): void;
}

const liveMappings = new Map<number, TailscaleRunner>();
let exitHookInstalled = false;

function warnLeaked(httpsPort: number): void {
	process.stderr.write(
		`[plannotator] Warning: could not remove the tailscale serve mapping for port ${httpsPort}. ` +
			`Remove it manually with: tailscale serve --https=${httpsPort} off\n`,
	);
}

function takeDown(httpsPort: number, run: TailscaleRunner): boolean {
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const result = run(buildServeOffArgs(httpsPort), TAILSCALE_SERVE_TIMEOUT_MS);
			if (!result.error && result.status === 0) return true;
		} catch {
			// Retry once, then warn.
		}
	}
	return false;
}

function cleanupAll(): void {
	for (const [httpsPort, run] of [...liveMappings]) {
		if (takeDown(httpsPort, run)) liveMappings.delete(httpsPort);
		else warnLeaked(httpsPort);
	}
}

function installExitHook(): void {
	if (exitHookInstalled) return;
	exitHookInstalled = true;
	process.on("exit", cleanupAll);
	// SIGHUP only once a mapping exists: a blanket listener would override the
	// ignored disposition `nohup` relies on.
	process.once("SIGHUP", () => process.exit(129));
}

/** The owner logins Tailscale names for this machine, else the config allowlist. Throws when nobody is the owner. */
function readOwners(run: TailscaleRunner): string[] {
	const status = run(["status", "--json"], TAILSCALE_CLI_TIMEOUT_MS);
	if (status.error || status.status !== 0) throw new TailnetPublishError(describeTailscaleFailure(status));
	const identity = parseTailscaleSelfIdentity(status.stdout);
	if (!identity) throw new TailnetPublishError("could not read `tailscale status --json`");
	if (identity.login) return [normalizeTailnetLogin(identity.login)];
	const allowed = [...new Set(resolveInboxTailscaleAllow(loadConfig()).map(normalizeTailnetLogin))];
	if (allowed.length > 0) return allowed;
	const why = identity.tagged ? "this machine is a tagged Tailscale device, so it has no owner" : "Tailscale did not say who owns this machine";
	throw new TailnetPublishError(`${why}; add your Tailscale login to inboxTailscaleAllow in config.json`);
}

export interface PublishOptions {
	/** The tailnet HTTPS port; default the local port. */
	httpsPort?: number;
	run?: TailscaleRunner;
}

/**
 * Publish the loopback `port` over the tailnet. Throws a TailnetPublishError
 * with the next step when Tailscale is unavailable, serve is not allowed for
 * this user, the HTTPS port is taken, or no owner can be named.
 */
export function publishOverTailnet(port: number, options: PublishOptions = {}): TailnetSession {
	const run = options.run ?? runTailscale;
	const httpsPort = options.httpsPort ?? port;

	const owners = readOwners(run);

	const status = run(["serve", "status", "--json"], TAILSCALE_SERVE_TIMEOUT_MS);
	if (status.error || status.status !== 0) throw new TailnetPublishError(describeTailscaleFailure(status));
	const existing = serveStatusProxy(status.stdout, httpsPort);
	if (existing.state === "malformed") {
		throw new TailnetPublishError(
			"could not parse `tailscale serve status --json` output; refusing to modify the serve config. Inspect it with `tailscale serve status`.",
		);
	}
	if (existing.state === "mapped") {
		throw new TailnetPublishError(
			`tailscale serve already routes port ${httpsPort}. Clear it with \`tailscale serve --https=${httpsPort} off\` if it is stale, or set PLANNOTATOR_PORT to a free port.`,
		);
	}

	const serve = run(buildServeArgs(port, httpsPort), TAILSCALE_SERVE_TIMEOUT_MS);
	const failed = Boolean(serve.error) || serve.status !== 0;
	const url = failed ? undefined : extractServeHttpsUrl(`${serve.stdout}\n${serve.stderr}`, httpsPort);
	if (!url) {
		const explained = explainTailscaleSetup(serve);
		if (explained) throw new TailnetPublishError(explained);
		if (failed) throw new TailnetPublishError(`could not start tailscale serve. ${describeTailscaleFailure(serve)}`);
		// The mapping may exist though no URL was readable for our port: take it back down.
		if (!takeDown(httpsPort, run)) warnLeaked(httpsPort);
		throw new TailnetPublishError(`could not find an https:// URL for port ${httpsPort} in \`tailscale serve\` output.`);
	}

	liveMappings.set(httpsPort, run);
	installExitHook();
	const hostname = new URL(url).hostname.toLowerCase();
	let stopped = false;

	return {
		url,
		hostname,
		refuse(req, res) {
			const headers = new Headers();
			for (const [name, value] of Object.entries(req.headers)) {
				if (typeof value === "string") headers.set(name, value);
				else if (Array.isArray(value)) headers.set(name, value.join(", "));
			}
			const audience: TailnetAudience = tailnetAudience(headers, owners);
			if (audience !== "peer") return false;
			const login = headers.get(TAILSCALE_LOGIN_HEADER);
			const refusal = tailnetNotOwnerResponse(
				"session",
				new URL(req.url ?? "/", "http://localhost").pathname,
				login ? decodeTailscaleHeaderValue(login)?.trim() || null : null,
			);
			const responseHeaders: Record<string, string> = {};
			refusal.headers.forEach((value, name) => {
				responseHeaders[name] = value;
			});
			void refusal.text().then((body) => {
				res.writeHead(refusal.status, responseHeaders);
				res.end(body);
			});
			return true;
		},
		stop() {
			if (stopped) return;
			stopped = true;
			if (takeDown(httpsPort, run)) liveMappings.delete(httpsPort);
			else warnLeaked(httpsPort);
		},
	};
}

/** Test only: forget the live mappings. */
export function resetTailnetForTests(): void {
	liveMappings.clear();
}
