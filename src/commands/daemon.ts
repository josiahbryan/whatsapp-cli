import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { Daemon } from "../daemon/index.js";
import { IpcClient } from "../ipc/client.js";
import { selfSpawnArgs } from "../util/bun-spawn.js";
import { envelopeOk, formatEnvelope } from "../util/json.js";
import { accountPaths } from "../util/paths.js";
import type { WhatsAppClient } from "../wa/client.js";
import { FakeWhatsAppClient } from "../wa/fake-client.js";
import { RealWhatsAppClient } from "../wa/real-client.js";
import type { GlobalFlags } from "./types.js";

async function tryIpc(socketPath: string): Promise<IpcClient | null> {
	if (!existsSync(socketPath)) return null;
	const c = new IpcClient(socketPath);
	try {
		await c.connect();
		return c;
	} catch {
		await c.close().catch(() => {});
		return null;
	}
}

export async function runStart(args: Record<string, unknown>, flags: GlobalFlags): Promise<void> {
	const paths = accountPaths(flags.account);
	if (!args.foreground) {
		const child = spawn(
			process.execPath,
			selfSpawnArgs(["daemon", "start", "--foreground", "--account", flags.account]),
			{ detached: true, stdio: "ignore" },
		);
		child.unref();
		process.stdout.write(formatEnvelope(envelopeOk({ spawned: true })));
		return;
	}

	const client: WhatsAppClient =
		process.env.WA_CLI_FAKE_CLIENT === "1"
			? new FakeWhatsAppClient()
			: new RealWhatsAppClient({
					sessionDir: paths.sessionDir,
					filesDir: paths.filesDir,
				});
	const backfill = args.backfill ? Number.parseInt(String(args.backfill), 10) : 25;
	const daemon = new Daemon({
		paths,
		client,
		backfillLimitPerChat: backfill,
	});
	const shutdown = async (sig: string): Promise<void> => {
		await daemon.stop();
		process.stderr.write(`received ${sig}, exiting\n`);
		process.exit(0);
	};
	// whatsapp-web.js runs async work from page event handlers (e.g. its framenavigated
	// re-inject after a logout) without catching it. Under Bun an unhandled rejection kills
	// the process, which is how a logout became a crash on 2026-12-18. Log it in full and keep
	// running; the client's page monitor and the watchdog handle recovery.
	const logFatal = (kind: string, err: unknown): void => {
		const text = err instanceof Error ? (err.stack ?? `${err.name}: ${err.message}`) : String(err);
		const line = `[${new Date().toISOString()}] [error] ${kind} error=${JSON.stringify(text)}\n`;
		try {
			appendFileSync(paths.logFile, line);
		} catch {
			// fall through to stderr
		}
		process.stderr.write(line);
	};
	process.on("unhandledRejection", (reason) => logFatal("unhandledRejection (continuing)", reason));
	process.on("uncaughtException", (err) => {
		logFatal("uncaughtException (exiting)", err);
		process.exit(1);
	});
	process.on("SIGTERM", () => void shutdown("SIGTERM"));
	process.on("SIGINT", () => void shutdown("SIGINT"));
	try {
		await daemon.start();
	} catch (err) {
		logFatal("daemon start failed (exiting 1)", err);
		await daemon.stop().catch(() => {});
		process.exit(1);
	}
	await new Promise(() => {
		// run forever; signals drive shutdown
	});
}

export async function runStop(_args: Record<string, unknown>, _flags: GlobalFlags): Promise<void> {
	const paths = accountPaths(_flags.account);
	const client = await tryIpc(paths.socket);
	if (!client) {
		process.stdout.write(formatEnvelope(envelopeOk({ was_running: false })));
		return;
	}
	try {
		await client.call("shutdown", {});
		process.stdout.write(formatEnvelope(envelopeOk({ was_running: true })));
	} catch {
		process.stdout.write(formatEnvelope(envelopeOk({ was_running: true })));
	} finally {
		await client.close();
	}
}

export async function runStatus(_args: Record<string, unknown>, flags: GlobalFlags): Promise<void> {
	const paths = accountPaths(flags.account);
	const client = await tryIpc(paths.socket);
	if (!client) {
		process.stdout.write(formatEnvelope(envelopeOk({ state: "stopped" })));
		return;
	}
	try {
		const res = (await client.call("status", {})) as { state: string; pid: number };
		process.stdout.write(formatEnvelope(envelopeOk(res)));
	} finally {
		await client.close();
	}
}

export async function runLogs(args: Record<string, unknown>, flags: GlobalFlags): Promise<void> {
	const paths = accountPaths(flags.account);
	const n = args.n ? Number.parseInt(String(args.n), 10) : 100;
	if (!existsSync(paths.logFile)) {
		process.stdout.write(formatEnvelope(envelopeOk({ lines: [] })));
		return;
	}
	const content = readFileSync(paths.logFile, "utf8");
	const split = content.split("\n");
	const parts = content.endsWith("\n") ? split.slice(0, -1) : split;
	const tail = parts.slice(-n);
	process.stdout.write(formatEnvelope(envelopeOk({ lines: tail })));
	if (args.follow) {
		process.stderr.write("--follow not supported in v1\n");
	}
}
