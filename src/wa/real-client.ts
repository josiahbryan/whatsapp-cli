import { mkdirSync } from "node:fs";
import { Client, LocalAuth, MessageMedia } from "whatsapp-web.js";
import type {
	ChatHandle,
	DiagnosticLogger,
	DownloadedMedia,
	SendMediaOpts,
	SendResult,
	SendTextOpts,
	WhatsAppClient,
} from "./client.js";
import type {
	WaContactMeta,
	WaEventMap,
	WaGroupMeta,
	WaMessageEvent,
	WaReactionEvent,
} from "./events.js";

export interface RealOpts {
	sessionDir: string;
	filesDir: string;
}

export class RealWhatsAppClient implements WhatsAppClient {
	private readonly client: Client;
	private listeners: { [K in keyof WaEventMap]?: Array<WaEventMap[K]> } = {};
	private diag: DiagnosticLogger | null = null;

	constructor(private readonly opts: RealOpts) {
		mkdirSync(opts.sessionDir, { recursive: true });
		mkdirSync(opts.filesDir, { recursive: true });
		this.client = new Client({
			authStrategy: new LocalAuth({ dataPath: opts.sessionDir }),
			puppeteer: {
				headless: true,
				args: ["--no-sandbox", "--disable-setuid-sandbox"],
			},
		});
		this.wireEvents();
	}

	on<K extends keyof WaEventMap>(event: K, listener: WaEventMap[K]): void {
		if (!this.listeners[event]) {
			this.listeners[event] = [];
		}
		(this.listeners[event] as Array<WaEventMap[K]>).push(listener);
	}

	off<K extends keyof WaEventMap>(event: K, listener: WaEventMap[K]): void {
		const arr = this.listeners[event];
		if (!arr) return;
		const idx = arr.indexOf(listener);
		if (idx >= 0) arr.splice(idx, 1);
	}

	private emit<K extends keyof WaEventMap>(event: K, ...args: Parameters<WaEventMap[K]>): void {
		const arr = this.listeners[event];
		if (!arr) return;
		for (const l of [...arr]) (l as (...a: unknown[]) => void)(...args);
	}

	private wireEvents(): void {
		this.client.on("qr", (qr: string) => {
			this.emit("qr", qr);
		});
		this.client.on("authenticated", () => this.emit("authenticated"));
		this.client.on("ready", () => {
			this.emit("ready");
			// Probe the injected WhatsApp Web Store so a broken module graph
			// (the usual cause of "metadata syncs but messages don't") is visible
			// in the log instead of silently producing zero captures.
			void this.logStoreShape();
		});
		this.client.on("disconnected", (reason: string) => this.emit("disconnected", reason));

		// Diagnostic events (pair-flake investigation).
		const c = this.client as unknown as {
			on(event: string, listener: (...args: unknown[]) => void): unknown;
		};
		c.on("loading_screen", (percent: unknown, message: unknown) => {
			this.diag?.("wa loading_screen", {
				percent: Number(percent) || 0,
				message: String(message ?? ""),
			});
		});
		c.on("change_state", (state: unknown) => {
			this.diag?.("wa change_state", { state: String(state ?? "") });
		});
		c.on("auth_failure", (message: unknown) => {
			this.diag?.("wa auth_failure", { message: String(message ?? "") });
		});

		this.client.on("message", (m) => {
			void this.handleIncoming(m, false);
		});
		this.client.on("message_create", (m) => {
			if ((m as unknown as { fromMe?: boolean }).fromMe) void this.handleIncoming(m, true);
		});
		this.client.on("message_reaction", (r) => {
			const rr = r as unknown as {
				msgId?: { _serialized?: string };
				senderId?: string;
				reaction?: string;
				timestamp?: number;
			};
			const ev: WaReactionEvent = {
				message_wa_id: rr.msgId?._serialized ?? "",
				reactor_id: rr.senderId ?? "",
				emoji: rr.reaction ?? "",
				timestamp: rr.timestamp ? rr.timestamp * 1000 : Date.now(),
			};
			this.emit("reaction", ev);
		});
		this.client.on("contact_changed", async () => {
			const contacts = await this.client.getContacts();
			for (const c of contacts) this.emit("contact_update", this.toContactMeta(c));
		});
		this.client.on("group_update", async (n) => {
			const nEvent = n as unknown as { id?: { _serialized?: string } };
			const chat = await this.client.getChatById(nEvent.id?._serialized ?? "");
			if (!chat.isGroup) return;
			const g = chat as typeof chat & {
				participants?: Array<{ id: { _serialized: string }; isAdmin?: boolean }>;
			};
			const meta: WaGroupMeta = {
				chat_id: chat.id._serialized,
				participants: (g.participants ?? []).map((p) => ({
					contact_id: p.id._serialized,
					is_admin: Boolean(p.isAdmin),
				})),
			};
			this.emit("group_update", meta);
		});
	}

	// Handle an incoming whatsapp-web.js message event. Logs every receipt (so the
	// log proves whether the message event is firing at all) and logs — never
	// swallows — any error building the event.
	private async handleIncoming(m: unknown, fromMe: boolean): Promise<void> {
		try {
			const ev = await this.toMessageEvent(m, fromMe);
			this.diag?.("wa message received", {
				wa_id: ev.wa_id,
				chat_id: ev.chat_id,
				type: ev.type,
				from_me: ev.from_me,
				has_body: ev.body != null,
				has_attachment: ev.attachment != null,
			});
			this.emit("message", ev);
		} catch (err) {
			this.diag?.("wa message handler error", {
				from_me: fromMe,
				error: err instanceof Error ? (err.stack ?? err.message) : String(err),
			});
		}
	}

	// Report the shape of the injected WhatsApp Web Store after `ready`. A broken
	// module graph (WhatsApp Web lazy-loading / renaming internal modules) shows up
	// here as has_Msg/has_ConversationMsgs=false while has_Chat stays true — exactly
	// the "metadata syncs, messages don't" failure.
	async logStoreShape(): Promise<void> {
		try {
			const page = (
				this.client as unknown as {
					pupPage?: { evaluate: (fn: () => unknown) => Promise<unknown> };
				}
			).pupPage;
			if (!page) {
				this.diag?.("wa store shape", { pup_page: false });
				return;
			}
			const shape = (await page.evaluate(() => {
				const w = globalThis as unknown as {
					Store?: Record<string, unknown>;
					WWebJS?: { getChat?: unknown; getMessageModel?: unknown };
					require?: (name: string) => unknown;
				};
				// whatsapp-web.js >= 1.34 no longer builds a `window.Store` global; it
				// resolves WhatsApp Web's own modules via `window.require('WAWeb...')`.
				// Report BOTH so the log is meaningful whichever era the lib is in.
				const canRequire = (name: string): boolean => {
					try {
						return Boolean(w.require?.(name));
					} catch {
						return false;
					}
				};
				const s = w.Store;
				return {
					// legacy (pre-1.34) signal
					has_legacy_store: Boolean(s),
					legacy_store_keys: s ? Object.keys(s).length : 0,
					// current (1.34+) signals — these are what live capture depends on
					has_WWebJS: Boolean(w.WWebJS),
					has_WWebJS_getChat: Boolean(w.WWebJS?.getChat),
					has_require: typeof w.require === "function",
					has_MsgModule: canRequire("WAWebMsgCollection") || canRequire("WAWebMsgStore"),
					has_ChatLoadMessages: canRequire("WAWebChatLoadMessages"),
				};
			})) as Record<string, string | number | boolean>;
			this.diag?.("wa store shape", shape);
		} catch (err) {
			this.diag?.("wa store shape probe failed", {
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	private async toMessageEvent(m: unknown, fromMe: boolean): Promise<WaMessageEvent> {
		const mm = m as {
			id: { _serialized: string };
			from: string;
			to: string;
			timestamp: number;
			type: string;
			body: string;
			hasQuotedMsg?: boolean;
			getQuotedMessage?: () => Promise<{ id: { _serialized: string } }>;
			hasMedia?: boolean;
			downloadMedia?: () => Promise<{
				data: string;
				mimetype: string;
				filename?: string;
			}>;
			_data?: { notifyName?: string };
		};
		const chatId = fromMe ? mm.to : mm.from;
		let quotedWaId: string | null = null;
		if (mm.hasQuotedMsg && mm.getQuotedMessage) {
			try {
				const q = await mm.getQuotedMessage();
				quotedWaId = q.id._serialized;
			} catch (err) {
				this.diag?.("wa quoted message fetch failed", {
					error: err instanceof Error ? err.message : String(err),
				});
				quotedWaId = null;
			}
		}
		let attachment: WaMessageEvent["attachment"] = null;
		if (mm.hasMedia && mm.downloadMedia) {
			try {
				const media = await mm.downloadMedia();
				if (media?.data) {
					attachment = {
						mimetype: media.mimetype,
						filename: media.filename ?? null,
						data: Buffer.from(media.data, "base64"),
					};
				}
			} catch (err) {
				this.diag?.("wa media download failed", {
					error: err instanceof Error ? err.message : String(err),
				});
				attachment = null;
			}
		}
		return {
			wa_id: mm.id._serialized,
			chat_id: chatId,
			from_id: mm.from,
			from_name: mm._data?.notifyName ?? null,
			from_me: fromMe,
			timestamp: mm.timestamp * 1000,
			type: this.normalizeType(mm.type),
			body: mm.body ?? null,
			quoted_wa_id: quotedWaId,
			attachment,
		};
	}

	private normalizeType(t: string): WaMessageEvent["type"] {
		const allowed: WaMessageEvent["type"][] = [
			"chat",
			"image",
			"video",
			"audio",
			"voice",
			"document",
			"sticker",
			"system",
		];
		return (allowed as string[]).includes(t) ? (t as WaMessageEvent["type"]) : "system";
	}

	private toContactMeta(c: unknown): WaContactMeta {
		const cc = c as {
			id: { _serialized: string; user?: string };
			pushname?: string | null;
			verifiedName?: string | null;
			isBusiness?: boolean;
			isMyContact?: boolean;
		};
		return {
			id: cc.id._serialized,
			phone: cc.id.user ?? null,
			pushname: cc.pushname ?? null,
			verified_name: cc.verifiedName ?? null,
			is_business: Boolean(cc.isBusiness),
			is_my_contact: Boolean(cc.isMyContact),
			about: null,
		};
	}

	async initialize(): Promise<void> {
		await this.client.initialize();
	}

	private toHandle(chat: unknown): ChatHandle {
		const c = chat as {
			id: { _serialized: string };
			isGroup: boolean;
			name?: string | null;
			timestamp?: number;
		};
		const chatId = c.id._serialized;
		return {
			id: chatId,
			kind: c.isGroup ? "group" : "dm",
			name: c.name ?? null,
			updated_at: typeof c.timestamp === "number" ? c.timestamp * 1000 : Date.now(),
			fetchMessages: (limit: number) => this.fetchMessagesNative(chat, limit),
		};
	}

	// Backfill / history reader. whatsapp-web.js >= 1.34 dropped the `window.Store`
	// global this used to reach into directly; it now exposes `Chat.fetchMessages()`,
	// which internally uses WhatsApp Web's current module graph
	// (`window.WWebJS.getChat` + `window.require('WAWebChatLoadMessages')`). We call
	// that and map the returned Message objects WITHOUT downloading media (bulk
	// backfill must stay cheap — media is fetched on demand by the `download` command).
	private async fetchMessagesNative(chat: unknown, limit: number): Promise<WaMessageEvent[]> {
		const c = chat as {
			id?: { _serialized?: string };
			fetchMessages?: (opts: { limit: number }) => Promise<unknown[]>;
		};
		const chatId = c.id?._serialized ?? "";
		if (typeof c.fetchMessages !== "function") {
			this.diag?.("wa fetchMessages empty", { chat_id: chatId, reason: "no_fetchMessages_api" });
			return [];
		}
		let msgs: unknown[];
		try {
			msgs = await c.fetchMessages({ limit: Math.max(1, limit) });
		} catch (err) {
			this.diag?.("wa fetchMessages failed", {
				chat_id: chatId,
				error: err instanceof Error ? (err.stack ?? err.message) : String(err),
			});
			return [];
		}
		if (msgs.length === 0) {
			this.diag?.("wa fetchMessages empty", { chat_id: chatId, reason: "no_messages", loaded: 0 });
		}
		return msgs.map((m) => {
			const ev = this.libMessageToEvent(m);
			// Every message returned here belongs to the chat we fetched, which is
			// already seeded in `chats`. Force chat_id to it so an @lid-addressed
			// from/to can never derive a chat_id that violates the chat_id FK.
			ev.chat_id = chatId;
			return ev;
		});
	}

	// Map a whatsapp-web.js Message instance to our event shape synchronously (no
	// media download, no quoted-message round-trip) — for bulk backfill/history.
	private libMessageToEvent(m: unknown): WaMessageEvent {
		const mm = m as {
			id: { _serialized: string; fromMe?: boolean };
			from?: string;
			to?: string;
			author?: string;
			fromMe?: boolean;
			timestamp?: number;
			type?: string;
			body?: string;
			hasMedia?: boolean;
			_data?: {
				notifyName?: string;
				quotedStanzaID?: string;
				mimetype?: string;
				filename?: string;
			};
		};
		const fromMe = Boolean(mm.fromMe ?? mm.id.fromMe);
		const chatId = fromMe ? (mm.to ?? "") : (mm.from ?? "");
		const mime = mm._data?.mimetype ?? null;
		return {
			wa_id: mm.id._serialized,
			chat_id: chatId,
			from_id: fromMe ? (mm.from ?? "") : (mm.author ?? mm.from ?? ""),
			from_name: mm._data?.notifyName ?? null,
			from_me: fromMe,
			timestamp: (mm.timestamp ?? 0) * 1000,
			type: this.normalizeType(mm.type ?? "chat"),
			body: mm.body ?? null,
			quoted_wa_id: mm._data?.quotedStanzaID ?? null,
			attachment:
				mm.hasMedia && mime
					? { mimetype: mime, filename: mm._data?.filename ?? null, data: Buffer.alloc(0) }
					: null,
		};
	}

	async getChatById(chat_id: string): Promise<ChatHandle> {
		const chat = await this.client.getChatById(chat_id);
		return this.toHandle(chat);
	}

	async listChats(): Promise<ChatHandle[]> {
		const chats = await this.client.getChats();
		this.diag?.("listChats resolved", { count: chats.length });
		return chats.map((c) => this.toHandle(c));
	}

	getSelfJid(): string | null {
		const info = (this.client as unknown as { info?: { wid?: { _serialized?: string } } }).info;
		return info?.wid?._serialized ?? null;
	}

	setDiagnosticLogger(fn: DiagnosticLogger): void {
		this.diag = fn;
	}

	async sendText(chat_id: string, text: string, opts: SendTextOpts = {}): Promise<SendResult> {
		const sendOpts: Record<string, unknown> = {};
		if (opts.reply_to_wa_id) sendOpts.quotedMessageId = opts.reply_to_wa_id;
		const m = await this.client.sendMessage(chat_id, text, sendOpts);
		return { wa_id: m.id._serialized, timestamp: m.timestamp * 1000 };
	}

	async sendMedia(chat_id: string, opts: SendMediaOpts): Promise<SendResult> {
		const media = MessageMedia.fromFilePath(opts.file_path);
		const sendOpts: Record<string, unknown> = {};
		if (opts.caption) sendOpts.caption = opts.caption;
		if (opts.reply_to_wa_id) sendOpts.quotedMessageId = opts.reply_to_wa_id;
		const m = await this.client.sendMessage(chat_id, media, sendOpts);
		return { wa_id: m.id._serialized, timestamp: m.timestamp * 1000 };
	}

	async downloadMediaFor(message_wa_id: string): Promise<DownloadedMedia | null> {
		const c = this.client as unknown as {
			getMessageById?: (id: string) => Promise<{
				hasMedia?: boolean;
				downloadMedia?: () => Promise<{
					data: string;
					mimetype: string;
					filename?: string;
				} | null>;
			} | null>;
		};
		if (!c.getMessageById) return null;
		const msg = await c.getMessageById(message_wa_id);
		if (!msg?.hasMedia || !msg.downloadMedia) return null;
		const media = await msg.downloadMedia();
		if (!media?.data) return null;
		return {
			mimetype: media.mimetype,
			filename: media.filename ?? null,
			data: Buffer.from(media.data, "base64"),
		};
	}

	async sendReaction(message_wa_id: string, emoji: string): Promise<void> {
		// whatsapp-web.js doesn't expose react() on Message directly by wa_id alone;
		// we use the runtime page function via the underlying client.
		const client = this.client as unknown as {
			pupPage?: {
				evaluate: (
					fn: (id: string, e: string) => unknown,
					id: string,
					e: string,
				) => Promise<unknown>;
			};
		};
		if (!client.pupPage) throw new Error("client page not ready");
		await client.pupPage.evaluate(
			(id: string, e: string) => {
				const wa = (
					globalThis as unknown as {
						WWebJS?: { react?: (id: string, e: string) => Promise<unknown> };
					}
				).WWebJS;
				return wa?.react?.(id, e);
			},
			message_wa_id,
			emoji,
		);
	}

	// Liveness probe for the watchdog. Throws if the page is unresponsive (Chrome
	// died / reloaded) or if the injected Store message bindings have detached —
	// the "status=ready but capturing nothing" condition.
	async healthCheck(): Promise<void> {
		const page = (
			this.client as unknown as {
				pupPage?: { evaluate: (fn: () => unknown) => Promise<unknown> };
			}
		).pupPage;
		if (!page) throw new Error("healthCheck: no pupPage");
		// A responsive page with whatsapp-web.js's helpers injected is healthy.
		// whatsapp-web.js >= 1.34 exposes `window.WWebJS.getChat` (and dropped the
		// legacy `window.Store` global), so probe the current signal first and fall
		// back to the legacy one. (The page.evaluate itself rejecting = dead page.)
		const ok = (await page.evaluate(() => {
			const w = globalThis as unknown as {
				WWebJS?: { getChat?: unknown };
				Store?: { Msg?: unknown; Chat?: unknown };
			};
			if (w.WWebJS?.getChat) return true;
			return Boolean(w.Store?.Msg && w.Store.Chat);
		})) as boolean;
		if (!ok) throw new Error("healthCheck: WWebJS/Store bindings missing");
	}

	// Tear down and relaunch the browser against the SAME session dir (pairing is
	// preserved by LocalAuth), re-injecting the Store and re-firing `ready` so the
	// message hooks re-attach. Used by the watchdog to recover a detached page.
	async reinitialize(): Promise<void> {
		this.diag?.("wa reinitialize begin");
		try {
			await this.client.destroy();
		} catch (err) {
			this.diag?.("wa reinitialize destroy failed", {
				error: err instanceof Error ? err.message : String(err),
			});
		}
		await this.client.initialize();
		this.diag?.("wa reinitialize complete");
	}

	async destroy(): Promise<void> {
		await this.client.destroy();
	}
}
