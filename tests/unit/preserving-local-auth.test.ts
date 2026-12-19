import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PreservingLocalAuth } from "../../src/wa/real-client.js";

describe("PreservingLocalAuth", () => {
	test("logout renames the profile to session.logged-out-<ts> instead of deleting it", async () => {
		const dir = mkdtempSync(join(tmpdir(), "wacli-auth-"));
		try {
			const profile = join(dir, "session");
			mkdirSync(join(profile, "Default"), { recursive: true });
			writeFileSync(join(profile, "Default", "marker"), "keep me");
			const events: Array<[string, Record<string, string>]> = [];
			const auth = new PreservingLocalAuth({ dataPath: dir }, (m, f) => events.push([m, f]));
			(auth as unknown as { userDataDir: string }).userDataDir = profile;
			await auth.logout();
			expect(existsSync(profile)).toBe(false);
			const renamed = readdirSync(dir).filter((n) => n.startsWith("session.logged-out-"));
			expect(renamed.length).toBe(1);
			expect(existsSync(join(dir, renamed[0] as string, "Default", "marker"))).toBe(true);
			expect(events[0]?.[0]).toContain("profile preserved");
			expect(events[0]?.[1].to).toBe(join(dir, renamed[0] as string));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
