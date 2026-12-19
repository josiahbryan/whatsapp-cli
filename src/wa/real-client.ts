import { existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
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

const errText = (err: unknown): string =>
	err instanceof Error ? (err.stack ?? `${err.name}: ${err.message}`) : String(err);

/**
 * LocalAuth, except that a WhatsApp LOGOUT renames the Chrome profile to
 * `session.logged-out-<timestamp>` and does NOT rm -rf it. Upstream LocalAuth deletes the
 * whole profile on logout and logs nothing. On 2026-12-18 that wiped a paired profile and
 * left no evidence of what had happened.
 */
export class PreservingLocalAuth extends LocalAuth {
	constructor(
		opts: { dataPath: string },
		private readonly onEvent: (msg: string, fields: Record<string, string>) => void,
	) {
		super(opts);
	}

	// Upstream types declare `logout` as a property, so override it as one.
	override logout = async (): Promise<void> => {
		const dir = (this as unknown as { userDataDir?: string }).userDataDir;
		if (!dir || !existsSync(dir)) {
			this.onEvent("wa logout: no profile dir to preserve", { user_data_dir: String(dir) });
			return;
		}
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		const target = join(dirname(dir), `session.logged-out-${stamp}`);
		renameSync(dir, target);
		this.onEvent("wa logout: profile preserved (renamed, not deleted)", {
			from: dir,
			to: target,
		});
	};
}

/** What the page looks like right now — logged on every startup failure / login-page tick. */
export interface PageSnapshot {
	url: string;
	title: string;
	is_login_page: boolean;
	qr_ref: string;
	debug_version: string;
	socket_state: string;
	wwebjs_injected: boolean;
	body_text: string;
}

export class RealWhatsAppClient implements WhatsAppClient {
	private readonly client: Client;
	private listeners: { [K in keyof WaEventMap]?: Array<WaEventMap[K]> } = {};
	private diag: DiagnosticLogger | null = null;
	private monitorTimer: ReturnType<typeof setInterval> | null = null;
	private hookedPages = new WeakSet<object>();
	private lastQrRef = "";
	private wasOnLoginPage = false;
	private authenticated = false;
	private loginLeftTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(private readonly opts: RealOpts) {
		mkdirSync(opts.sessionDir, { recursive: true });
		mkdirSync(opts.filesDir, { recursive: true });
		this.client = new Client({
			authStrategy: new PreservingLocalAuth({ dataPath: opts.sessionDir }, (msg, fields) =>
				this.diag?.(msg, fields),
			),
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
		this.client.on("authenticated", () => {
			this.authenticated = true;
			this.diag?.("wa authenticated");
			this.emit("authenticated");
		});
		this.client.on("ready", () => {
			this.diag?.("wa ready");
			this.emit("ready");
			// Probe the injected WhatsApp Web Store so a broken module graph
			// (the usual cause of "metadata syncs but messages don't") is visible
			// in the log instead of silently producing zero captures.
			void this.logStoreShape();
		});
		this.client.on("disconnected", (reason: string) => {
			this.authenticated = false;
			this.diag?.("wa disconnected", { reason: String(reason) });
			this.emit("disconnected", String(reason));
		});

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

	// whatsapp-web.js 1.34.8 cannot handle WhatsApp Web's current logged-out page
	// (https://web.whatsapp.com/login/). That page never loads `WAWebSocketModel`, so the
	// library's inject() waits for a Socket.state that never comes, never emits `qr`, and
	// initialize() rejects with a bare "Waiting failed: 30000ms exceeded". (This was the
	// crash-loop from 2026-12-18 to 2026-12-19.) The page itself does render a working QR,
	// and the QR string is on the canvas wrapper's `data-ref`. So: a page monitor runs for
	// the client's whole lifetime. It hooks page diagnostics, emits `qr` from the login page
	// (rotating with WhatsApp), and an initialize() failure while sitting on the login page
	// is logged in full and tolerated. The daemon stays up in qr_required and does not die.
	async initialize(): Promise<void> {
		this.startMonitor();
		this.diag?.("wa initialize begin");
		// Hook page diagnostics as soon as the library creates the page (before goto), so
		// no console output from the initial load is missed.
		const early = setInterval(() => {
			const page = this.currentPage();
			if (page) {
				this.hookPage(page);
				clearInterval(early);
			}
		}, 50);
		try {
			await this.client.initialize();
			clearInterval(early);
			this.diag?.("wa initialize resolved");
		} catch (err) {
			clearInterval(early);
			const snap = await this.snapshot();
			this.diag?.("wa initialize failed", { error: errText(err), ...snapFields(snap) });
			if (snap?.is_login_page) {
				this.diag?.("wa on login page: waiting for QR scan (initialize failure tolerated)", {
					url: snap.url,
				});
				await this.tick();
				return;
			}
			throw err;
		}
	}

	private startMonitor(): void {
		if (this.monitorTimer) return;
		this.monitorTimer = setInterval(() => void this.tick(), 2000);
	}

	private stopMonitor(): void {
		if (this.monitorTimer) clearInterval(this.monitorTimer);
		this.monitorTimer = null;
		if (this.loginLeftTimer) clearTimeout(this.loginLeftTimer);
		this.loginLeftTimer = null;
	}

	private currentPage(): PupPage | null {
		return (this.client as unknown as { pupPage?: PupPage | null }).pupPage ?? null;
	}

	// Attach full page diagnostics (console, page errors, navigations, failed requests)
	// once per page object. Everything is logged verbatim — no filtering or trimming.
	private hookPage(page: PupPage): void {
		if (this.hookedPages.has(page)) return;
		this.hookedPages.add(page);
		this.diag?.("wa page hooked");
		page.on("console", (m: unknown) => {
			const mm = m as { type(): string; text(): string };
			this.diag?.("wa page console", { type: mm.type(), text: mm.text() });
		});
		page.on("pageerror", (e: unknown) => this.diag?.("wa page error", { error: errText(e) }));
		page.on("framenavigated", (f: unknown) => {
			const ff = f as { parentFrame(): unknown; url(): string };
			if (ff.parentFrame() === null) this.diag?.("wa page navigated", { url: ff.url() });
		});
		page.on("requestfailed", (r: unknown) => {
			const rr = r as { url(): string; method(): string; failure(): { errorText?: string } | null };
			this.diag?.("wa page request failed", {
				url: rr.url(),
				method: rr.method(),
				error: rr.failure()?.errorText ?? "",
			});
		});
		page.on("close", () => this.diag?.("wa page closed"));
		page.on("error", (e: unknown) => this.diag?.("wa page crashed", { error: errText(e) }));
	}

	async snapshot(): Promise<PageSnapshot | null> {
		const page = this.currentPage();
		if (!page) return null;
		try {
			return (await page.evaluate(() => {
				type El = { getAttribute(n: string): string | null; closest(sel: string): El | null };
				const w = globalThis as unknown as {
					require?: (n: string) => unknown;
					Debug?: { VERSION?: string };
					WWebJS?: unknown;
					location: { href: string; pathname: string };
					document: {
						title: string;
						body?: { innerText?: string } | null;
						querySelector(sel: string): El | null;
					};
				};
				const document = w.document;
				const location = w.location;
				const qrEl =
					document.querySelector('[data-testid="link-device-qr-code"][data-ref]') ??
					document.querySelector("canvas[aria-label]")?.closest("[data-ref]") ??
					document.querySelector("div[data-ref]");
				const onLogin = location.pathname.startsWith("/login") || Boolean(qrEl);
				// Don't require() WAWebSocketModel on the login page: that page never defines it,
				// and every require() attempt makes WhatsApp's module loader print a multi-KB
				// error to the console (which we log in full), so polling it would flood the log.
				let socketState = "(not queried: login page)";
				if (!onLogin) {
					socketState = "(no WAWebSocketModel)";
					try {
						const m = w.require?.("WAWebSocketModel") as { Socket?: { state?: string } } | null;
						if (m?.Socket) socketState = String(m.Socket.state);
					} catch (e) {
						socketState = `(require threw: ${String((e as Error)?.message ?? e)})`;
					}
				}
				return {
					url: location.href,
					title: document.title,
					is_login_page: onLogin,
					qr_ref: qrEl?.getAttribute("data-ref") ?? "",
					debug_version: String(w.Debug?.VERSION ?? ""),
					socket_state: socketState,
					wwebjs_injected: typeof w.WWebJS !== "undefined",
					body_text: document.body?.innerText ?? "",
				};
			})) as PageSnapshot;
		} catch (err) {
			this.diag?.("wa page snapshot failed", { error: errText(err) });
			return null;
		}
	}

	private async tick(): Promise<void> {
		const page = this.currentPage();
		if (!page) return;
		this.hookPage(page);
		const snap = await this.snapshot();
		if (!snap) return;
		if (snap.is_login_page) {
			if (!this.wasOnLoginPage) {
				this.diag?.("wa login page detected (device not linked)", snapFields(snap));
			}
			this.wasOnLoginPage = true;
			if (snap.qr_ref && snap.qr_ref !== this.lastQrRef) {
				this.lastQrRef = snap.qr_ref;
				this.diag?.("wa login page qr", { qr: snap.qr_ref, url: snap.url });
				this.emit("qr", snap.qr_ref);
			}
			return;
		}
		if (this.wasOnLoginPage) {
			// Left the login page (QR scanned). The library's framenavigated handler normally
			// re-injects and fires authenticated/ready. If it hasn't within 60s, inject by hand.
			this.wasOnLoginPage = false;
			this.lastQrRef = "";
			this.diag?.("wa left login page", snapFields(snap));
			if (this.loginLeftTimer) clearTimeout(this.loginLeftTimer);
			this.loginLeftTimer = setTimeout(() => void this.injectIfStuck(), 60_000);
		}
	}

	private async injectIfStuck(): Promise<void> {
		this.loginLeftTimer = null;
		if (this.authenticated) return;
		const snap = await this.snapshot();
		this.diag?.("wa post-login check", { authenticated: this.authenticated, ...snapFields(snap) });
		if (!snap || snap.is_login_page || snap.wwebjs_injected) return;
		this.diag?.("wa post-login: not authenticated 60s after leaving login page; forcing inject");
		try {
			await (this.client as unknown as { inject(): Promise<void> }).inject();
			this.diag?.("wa forced inject resolved");
		} catch (err) {
			this.diag?.("wa forced inject failed", { error: errText(err) });
		}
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
		this.wasOnLoginPage = false;
		this.lastQrRef = "";
		await this.initialize();
		this.diag?.("wa reinitialize complete");
	}

	async destroy(): Promise<void> {
		this.stopMonitor();
		await this.client.destroy();
	}
}

type PupPage = {
	on(event: string, listener: (...args: unknown[]) => void): unknown;
	evaluate: (fn: () => unknown) => Promise<unknown>;
};

function snapFields(snap: PageSnapshot | null): Record<string, string | boolean> {
	if (!snap) return { page: "unavailable" };
	return {
		url: snap.url,
		title: snap.title,
		is_login_page: snap.is_login_page,
		qr_ref: snap.qr_ref,
		debug_version: snap.debug_version,
		socket_state: snap.socket_state,
		wwebjs_injected: snap.wwebjs_injected,
		body_text: snap.body_text,
	};
}
