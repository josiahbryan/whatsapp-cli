import type { Database } from "bun:sqlite";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import * as qrcode from "qrcode";
import { saveAttachment } from "../storage/attachments.js";
import { bumpChatUpdatedAt, upsertChat } from "../storage/chats.js";
import { upsertContact } from "../storage/contacts.js";
import { openDatabase } from "../storage/db.js";
import { syncGroupParticipants } from "../storage/groups.js";
import { getMessageByWaId, insertMessage, updateAttachmentPath } from "../storage/messages.js";
import { applyReaction } from "../storage/reactions.js";
import { chatKindFromId, chatPhoneFromId } from "../util/chat-id.js";
import { RpcError } from "../util/errors.js";
import { FileLogger } from "../util/log.js";
import type { AccountPaths } from "../util/paths.js";
import { isProcessAlive } from "../util/pidfile.js";
import type { WhatsAppClient } from "../wa/client.js";
import { backfillChats } from "./backfill.js";
import { DaemonServer } from "./server.js";
import type { DaemonState } from "./state.js";
import { StateMachine } from "./state.js";
import { Watchdog } from "./watchdog.js";

export interface DaemonOptions {
	paths: AccountPaths;
	client: WhatsAppClient;
	backfillLimitPerChat: number;
}

const SELF_ID = "self@c.us";

export class Daemon {
	private readonly sm = new StateMachine();
	private readonly server: DaemonServer;
	private db: Database | null = null;
	private pidFd: number | null = null;
	private ownsPidFile = false;
	private readonly logger: FileLogger;
	private watchdog: Watchdog | null = null;

	constructor(private readonly opts: DaemonOptions) {
		this.server = new DaemonServer(opts.paths.socket);
		this.logger = new FileLogger({ path: opts.paths.logFile, maxBytes: 10 * 1024 * 1024 });
		this.sm.onTransition((s) => this.logger.info("state", { state: s }));
		this.sm.onTransition((s) => this.onStateTransition(s));
		this.sm.onTransition((s) => {
			if (s === "ready" && this.startedOnce && !this.watchdog) this.startWatchdog();
		});
	}

	private startedOnce = false;

	async start(): Promise<void> {
		mkdirSync(this.opts.paths.accountDir, { recursive: true });
		mkdirSync(this.opts.paths.sessionDir, { recursive: true });
		mkdirSync(this.opts.paths.filesDir, { recursive: true });

		this.sm.transition("starting");

		this.acquirePidLock();
		this.db = openDatabase(this.opts.paths.db);
		this.wireClientEvents();
		this.registerHandlers();

		await this.server.start();
		const ready = this.awaitReady();
		try {
			await this.opts.client.initialize();
		} catch (err) {
			this.logger.error("startup failed: client initialize threw", {
				state: this.sm.current,
				error: err instanceof Error ? (err.stack ?? err.message) : String(err),
			});
			throw err;
		}
		this.logger.info("client initialized; waiting for ready", { state: this.sm.current });
		await ready;

		// A LOGOUT recovery can re-enter this startup path's events (qr → authenticating →
		// ready). Restart the watchdog on any later return to ready.

		if (this.db) {
			await backfillChats(
				this.db,
				this.opts.client,
				{ limitPerChat: this.opts.backfillLimitPerChat },
				this.logger,
			);
		}

		this.startWatchdog();
		this.startedOnce = true;
	}

	// Monitor the live client; if the Chrome page dies or the injected Store hooks
	// detach (the "ready but capturing nothing" failure, common after an OOM-kill /
	// SPA reload on a loaded host), relaunch + re-inject instead of sitting silently
	// in `ready`. Only runs when the client exposes a health probe (the real client).
	private startWatchdog(): void {
		const client = this.opts.client;
		if (typeof client.healthCheck !== "function") return;
		this.watchdog = new Watchdog({
			intervalMs: 60_000,
			timeoutMs: 30_000,
			failuresBeforeRecover: 3,
			check: async () => {
				await client.healthCheck?.();
			},
			recover: async () => {
				this.logger.info("watchdog recovering", { reason: "client unhealthy 3x" });
				if (typeof client.reinitialize !== "function") {
					this.logger.info("watchdog recovery skipped", { reason: "no reinitialize" });
					return;
				}
				try {
					await client.reinitialize();
					this.logger.info("watchdog recovery complete");
				} catch (err) {
					this.logger.info("watchdog recovery failed", {
						error: err instanceof Error ? (err.stack ?? err.message) : String(err),
					});
				}
			},
		});
		this.watchdog.start();
		this.logger.info("watchdog started", { interval_ms: 60_000, failures_before_recover: 3 });
	}

	async stop(): Promise<void> {
		if (this.watchdog) {
			this.watchdog.stop();
			this.watchdog = null;
		}
		try {
			await this.opts.client.destroy();
		} catch {
			// best-effort; proceed with shutdown
		}
		await this.server.stop();
		if (this.db) {
			this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
			this.db.close();
			this.db = null;
		}
		this.releasePidLock();
		if (this.sm.current !== "stopped" && this.sm.current !== "failed") {
			try {
				this.sm.transition("stopped");
			} catch {
				// already in a terminal state
			}
		}
	}

	// WhatsApp logged this device out (phone unlinked it, phone migrated, or server expiry).
	// The profile has already been renamed to session.logged-out-<ts> (PreservingLocalAuth).
	// Relaunch Chrome on a fresh, empty profile so the login page and QR come up, and the
	// daemon sits in qr_required instead of crash-looping on a half-torn-down page.
	private recoverFromLogout(): void {
		const client = this.opts.client;
		if (this.watchdog) {
			this.watchdog.stop();
			this.watchdog = null;
			this.logger.info("watchdog stopped", { reason: "logout" });
		}
		if (typeof client.reinitialize !== "function") return;
		this.logger.warn("logout recovery: relaunching browser on a fresh profile in 5s");
		setTimeout(() => {
			client
				.reinitialize?.()
				.then(() => this.logger.info("logout recovery: relaunched", { state: this.sm.current }))
				.catch((err) => {
					this.logger.error("logout recovery failed; exiting for systemd restart", {
						error: err instanceof Error ? (err.stack ?? err.message) : String(err),
					});
					process.exit(1);
				});
		}, 5000);
	}

	private awaitReady(): Promise<void> {
		return new Promise((resolve, reject) => {
			this.sm.onTransition((s) => {
				if (s === "ready") resolve();
				if (s === "failed") reject(new Error("daemon failed during startup"));
			});
		});
	}

	private onStateTransition(s: DaemonState): void {
		writeFileSync(this.opts.paths.stateJson, `${JSON.stringify({ state: s })}\n`);
		this.server.broadcast({ event: "state", data: { state: s } });
	}

	private acquirePidLock(): void {
		const tryOpen = (): void => {
			try {
				this.pidFd = openSync(this.opts.paths.pidFile, "wx");
				writeSync(this.pidFd, Buffer.from(`${process.pid}\n`));
				this.ownsPidFile = true;
			} catch (err) {
				const e = err as NodeJS.ErrnoException;
				if (e.code !== "EEXIST") throw err;

				// Pidfile exists — check if the recorded pid is still alive
				let stalePid: number | null = null;
				try {
					const contents = readFileSync(this.opts.paths.pidFile, "utf8").trim();
					const parsed = Number.parseInt(contents, 10);
					if (Number.isFinite(parsed) && parsed > 0) stalePid = parsed;
				} catch {
					// unreadable pidfile — treat as stale
				}

				// If stalePid is null (empty/malformed file), treat as alive to avoid racing
				// a concurrent process that just created the file but hasn't written its pid yet
				const alive = stalePid === null || isProcessAlive(stalePid);
				if (!alive) {
					// Stale pidfile — remove it and retry once
					try {
						unlinkSync(this.opts.paths.pidFile);
					} catch {
						// already removed by a concurrent process — that's fine
					}
					try {
						this.pidFd = openSync(this.opts.paths.pidFile, "wx");
						writeSync(this.pidFd, Buffer.from(`${process.pid}\n`));
						this.ownsPidFile = true;
					} catch (retryErr) {
						const re = retryErr as NodeJS.ErrnoException;
						if (re.code === "EEXIST") {
							throw new Error(`daemon already running (pidfile ${this.opts.paths.pidFile})`);
						}
						throw retryErr;
					}
					return;
				}

				throw new Error(`daemon already running (pidfile ${this.opts.paths.pidFile})`);
			}
		};
		tryOpen();
	}

	private releasePidLock(): void {
		if (this.pidFd !== null) {
			try {
				closeSync(this.pidFd);
			} catch {
				// fd may already be closed
			}
			this.pidFd = null;
		}
		if (this.ownsPidFile) {
			try {
				unlinkSync(this.opts.paths.pidFile);
			} catch {
				// already removed or next start's O_EXCL will handle it
			}
			this.ownsPidFile = false;
		}
	}

	private wireClientEvents(): void {
		const { client } = this.opts;

		client.setDiagnosticLogger?.((msg, fields) => this.logger.info(msg, fields));

		client.on("qr", (qrData) => {
			this.logger.info("qr received", { qr: qrData, state: this.sm.current });
			void qrcode
				.toBuffer(qrData, { type: "png" })
				.then((png) => {
					writeFileSync(this.opts.paths.qrPng, png);
					this.logger.info("qr.png written", {
						path: this.opts.paths.qrPng,
						bytes: png.byteLength,
					});
				})
				.catch((err) => {
					this.logger.error("qr.png write failed", {
						path: this.opts.paths.qrPng,
						error: err instanceof Error ? (err.stack ?? err.message) : String(err),
					});
				})
				.finally(() => {
					const s = this.sm.current;
					if (s === "starting" || s === "disconnected" || s === "authenticating") {
						this.sm.transition("qr_required");
					}
				});
		});
		client.on("authenticated", () => {
			if (
				this.sm.current === "starting" ||
				this.sm.current === "qr_required" ||
				this.sm.current === "disconnected"
			) {
				this.sm.transition("authenticating");
			}
		});
		client.on("ready", () => {
			if (existsSync(this.opts.paths.qrPng)) unlinkSync(this.opts.paths.qrPng);
			if (this.sm.current === "authenticating") this.sm.transition("ready");
		});
		client.on("disconnected", (reason) => {
			this.logger.warn("client disconnected", { reason: String(reason), state: this.sm.current });
			if (this.sm.current === "ready") this.sm.transition("disconnected");
			if (String(reason) === "LOGOUT") this.recoverFromLogout();
		});

		client.on("message", (m) => {
			const db = this.db;
			if (!db) return;
			let attachmentPath: string | null = null;
			if (m.attachment?.data && m.attachment.data.byteLength > 0) {
				try {
					attachmentPath = saveAttachment(
						this.opts.paths.filesDir,
						m.wa_id,
						m.attachment.data,
						m.attachment.mimetype,
						m.attachment.filename,
					);
				} catch (err) {
					this.logger.info("attachment save failed", {
						wa_id: m.wa_id,
						error: err instanceof Error ? err.message : String(err),
					});
				}
			}
			try {
				db.transaction(() => {
					upsertChat(db, {
						id: m.chat_id,
						kind: chatKindFromId(m.chat_id),
						name: null,
						phone: chatPhoneFromId(m.chat_id),
						updated_at: m.timestamp,
					});
					const rowid = insertMessage(db, {
						wa_id: m.wa_id,
						chat_id: m.chat_id,
						from_id: m.from_id,
						from_name: m.from_name,
						from_me: m.from_me ? 1 : 0,
						timestamp: m.timestamp,
						type: m.type,
						body: m.body,
						quoted_wa_id: m.quoted_wa_id,
						attachment_path: attachmentPath,
						attachment_mime: m.attachment?.mimetype ?? null,
						attachment_filename: m.attachment?.filename ?? null,
					});
					bumpChatUpdatedAt(db, m.chat_id, m.timestamp);
					if (rowid !== null) {
						this.logger.info("message captured", {
							wa_id: m.wa_id,
							chat_id: m.chat_id,
							type: m.type,
							from_me: m.from_me,
							rowid,
						});
						this.server.broadcast({ event: "message", data: { ...m, rowid } });
					} else {
						this.logger.info("message duplicate ignored", {
							wa_id: m.wa_id,
							chat_id: m.chat_id,
						});
					}
				})();
			} catch (err) {
				// Never swallow a capture failure — log it loudly so a schema/insert
				// problem is visible instead of surfacing as an unhandled rejection.
				this.logger.info("message insert failed", {
					wa_id: m.wa_id,
					chat_id: m.chat_id,
					error: err instanceof Error ? (err.stack ?? err.message) : String(err),
				});
			}
		});

		client.on("reaction", (r) => {
			if (!this.db) return;
			applyReaction(this.db, r);
			this.server.broadcast({ event: "reaction", data: r });
		});

		client.on("contact_update", (c) => {
			if (!this.db) return;
			upsertContact(this.db, {
				id: c.id,
				phone: c.phone,
				pushname: c.pushname,
				verified_name: c.verified_name,
				is_business: c.is_business ? 1 : 0,
				is_my_contact: c.is_my_contact ? 1 : 0,
				about: c.about,
				updated_at: Date.now(),
			});
		});

		client.on("group_update", (g) => {
			if (!this.db) return;
			syncGroupParticipants(
				this.db,
				g.chat_id,
				g.participants.map((p) => ({
					contact_id: p.contact_id,
					is_admin: p.is_admin ? 1 : 0,
				})),
			);
		});
	}

	private recordOutgoing(msg: {
		chat_id: string;
		wa_id: string;
		timestamp: number;
		type: "chat" | "document";
		body: string | null;
		attachment_path: string | null;
		reply_to?: string;
	}): number {
		const db = this.db;
		if (!db) return 0;
		let rowid = 0;
		db.transaction(() => {
			upsertChat(db, {
				id: msg.chat_id,
				kind: chatKindFromId(msg.chat_id),
				name: null,
				phone: chatPhoneFromId(msg.chat_id),
				updated_at: msg.timestamp,
			});
			const inserted = insertMessage(db, {
				wa_id: msg.wa_id,
				chat_id: msg.chat_id,
				from_id: SELF_ID,
				from_name: null,
				from_me: 1,
				timestamp: msg.timestamp,
				type: msg.type,
				body: msg.body,
				quoted_wa_id: msg.reply_to ?? null,
				attachment_path: msg.attachment_path,
				attachment_mime: null,
				attachment_filename: null,
			});
			bumpChatUpdatedAt(db, msg.chat_id, msg.timestamp);
			if (inserted !== null) rowid = inserted;
			else {
				const existing = getMessageByWaId(db, msg.wa_id);
				rowid = existing?.rowid ?? 0;
			}
		})();
		return rowid;
	}

	private requireReady(): void {
		if (this.sm.current !== "ready") {
			throw new RpcError("not_ready", `daemon not ready: ${this.sm.current}`);
		}
	}

	private registerHandlers(): void {
		this.server.setHandlers({
			status: async () => ({ state: this.sm.current, pid: process.pid }),
			send: async (params) => {
				this.requireReady();
				let chat_id = String(params.chat_id);
				if (chat_id === "me") {
					const self = this.opts.client.getSelfJid();
					if (!self) throw new RpcError("not_ready", "self jid not available yet");
					chat_id = self;
				}
				const replyTo = typeof params.reply_to === "string" ? params.reply_to : undefined;
				if ("text" in params && typeof params.text === "string") {
					const res = await this.opts.client.sendText(chat_id, params.text, {
						reply_to_wa_id: replyTo,
					});
					const rowid = this.recordOutgoing({
						chat_id,
						wa_id: res.wa_id,
						timestamp: res.timestamp,
						type: "chat",
						body: params.text,
						attachment_path: null,
						reply_to: replyTo,
					});
					return { wa_id: res.wa_id, rowid };
				}
				if ("file_path" in params && typeof params.file_path === "string") {
					const caption = typeof params.caption === "string" ? params.caption : undefined;
					const res = await this.opts.client.sendMedia(chat_id, {
						file_path: params.file_path,
						caption,
						reply_to_wa_id: replyTo,
					});
					const rowid = this.recordOutgoing({
						chat_id,
						wa_id: res.wa_id,
						timestamp: res.timestamp,
						type: "document",
						body: caption ?? null,
						attachment_path: params.file_path,
						reply_to: replyTo,
					});
					return { wa_id: res.wa_id, rowid };
				}
				throw new RpcError("invalid_params", "send requires text or file_path");
			},
			download: async (params) => {
				this.requireReady();
				const wa_id = String(params.wa_id ?? "");
				if (!wa_id) throw new RpcError("invalid_params", "download requires wa_id");
				const db = this.db;
				if (!db) throw new RpcError("not_ready", "database not open");
				const row = getMessageByWaId(db, wa_id);
				if (!row) throw new RpcError("not_found", `unknown wa_id: ${wa_id}`);
				if (row.attachment_path) {
					return {
						wa_id,
						path: row.attachment_path,
						mime: row.attachment_mime,
						filename: row.attachment_filename,
						cached: true,
					};
				}
				const media = await this.opts.client.downloadMediaFor(wa_id);
				if (!media) throw new RpcError("no_media", `no media for ${wa_id}`);
				const path = saveAttachment(
					this.opts.paths.filesDir,
					wa_id,
					media.data,
					media.mimetype,
					media.filename,
				);
				updateAttachmentPath(db, wa_id, {
					path,
					mime: media.mimetype,
					filename: media.filename,
				});
				return {
					wa_id,
					path,
					mime: media.mimetype,
					filename: media.filename,
					cached: false,
				};
			},
			react: async (params) => {
				this.requireReady();
				await this.opts.client.sendReaction(String(params.message_wa_id), String(params.emoji));
				return null;
			},
			subscribe: async (_params, ctx) => {
				ctx.subscribed = true;
				return { state: this.sm.current };
			},
			unsubscribe: async (_params, ctx) => {
				ctx.subscribed = false;
				return null;
			},
			shutdown: async () => {
				setImmediate(() => {
					void this.stop().then(() => process.exit(0));
				});
				return null;
			},
		});
	}
}
