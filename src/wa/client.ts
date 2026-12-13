import type { WaEventMap, WaMessageEvent } from "./events.js";

export interface SendTextOpts {
	reply_to_wa_id?: string;
}

export interface SendMediaOpts extends SendTextOpts {
	caption?: string;
	file_path: string;
}

export interface SendResult {
	wa_id: string;
	timestamp: number;
}

export interface DownloadedMedia {
	mimetype: string;
	filename: string | null;
	data: Buffer;
}

export interface ChatHandle {
	id: string;
	kind: "dm" | "group";
	name?: string | null;
	updated_at?: number;
	fetchMessages(limit: number): Promise<WaMessageEvent[]>;
}

export type DiagnosticLogger = (
	msg: string,
	fields?: Record<string, string | number | boolean>,
) => void;

export interface WhatsAppClient {
	initialize(): Promise<void>;
	on<K extends keyof WaEventMap>(event: K, listener: WaEventMap[K]): void;
	off<K extends keyof WaEventMap>(event: K, listener: WaEventMap[K]): void;
	getChatById(chat_id: string): Promise<ChatHandle>;
	listChats(): Promise<ChatHandle[]>;
	getSelfJid(): string | null;
	setDiagnosticLogger?(fn: DiagnosticLogger): void;
	sendText(chat_id: string, text: string, opts?: SendTextOpts): Promise<SendResult>;
	sendMedia(chat_id: string, opts: SendMediaOpts): Promise<SendResult>;
	sendReaction(message_wa_id: string, emoji: string): Promise<void>;
	downloadMediaFor(message_wa_id: string): Promise<DownloadedMedia | null>;
	/** Watchdog liveness probe: rejects if the page/Store hooks are dead. */
	healthCheck?(): Promise<void>;
	/** Watchdog recovery: relaunch + re-inject, preserving the paired session. */
	reinitialize?(): Promise<void>;
	destroy(): Promise<void>;
}
