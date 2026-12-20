import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync, mkdirSync, symlinkSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LocalDiskBlobObjectStorage } from "./local-disk-object-storage";

function streamOf(text: string): ReadableStream<Uint8Array> {
	return new Response(text).body as ReadableStream<Uint8Array>;
}

describe("LocalDiskBlobObjectStorage", () => {
	let dir = "";
	afterEach(() => {
		if (dir) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("round-trips and isolates vault prefixes", async () => {
		dir = mkdtempSync(path.join(tmpdir(), "synch-blob-disk-"));
		const storage = new LocalDiskBlobObjectStorage(dir);
		await expect(storage.upload("vault-1/blob-1", streamOf("hello"), 5)).resolves.toEqual({
			size: 5,
			sizeMismatch: false,
		});
		expect(await storage.exists("vault-1/blob-1")).toBe(true);
		expect(await storage.download("vault-1/missing")).toBeNull();
		await storage.deleteByPrefix("vault-1/");
		expect(await storage.exists("vault-1/blob-1")).toBe(false);
	});

	it("keeps generated keys separate from legacy files and purges both with the vault", async () => {
		dir = mkdtempSync(path.join(tmpdir(), "synch-blob-disk-"));
		const storage = new LocalDiskBlobObjectStorage(dir);
		await storage.upload("vault/v3", streamOf("legacy"), 6);
		const key = "vault/v3/pages/id/generation";
		await storage.upload(key, streamOf("page"), 4);
		expect(readFileSync(path.join(dir, "vault/.v3/pages/id.generation"), "utf8")).toBe("page");
		await storage.delete("vault/v3/pages/id/previous");
		expect(await new Response(await storage.download(key)).text()).toBe("page");
		expect(await new Response(await storage.download("vault/v3")).text()).toBe("legacy");
		await storage.deleteByPrefix("vault/");
		expect(await storage.exists(key)).toBe(false);
	});

	it("removes generated objects without leaving a directory per ID or deleting other generations", async () => {
		dir = mkdtempSync(path.join(tmpdir(), "synch-blob-disk-"));
		const storage = new LocalDiskBlobObjectStorage(dir);
		const oldKey = "vault/v3/blocks/id/previous";
		const newKey = "vault/v3/blocks/id/current";
		await storage.upload(oldKey, streamOf("old"), 3);
		await storage.upload(newKey, streamOf("new"), 3);
		await storage.delete(oldKey);
		expect(await new Response(await storage.download(newKey)).text()).toBe("new");
		expect(await storage.deleteMany([oldKey, newKey])).toEqual({ failedKeys: [] });
		expect(readdirSync(path.join(dir, "vault/.v3/blocks"))).toEqual([]);
	});

	it("deletes many keys without touching other vault prefixes", async () => {
		dir = mkdtempSync(path.join(tmpdir(), "synch-blob-disk-"));
		const storage = new LocalDiskBlobObjectStorage(dir);
		await storage.upload("vault-1/blob-1", streamOf("one"), 3);
		await storage.upload("vault-1/blob-2", streamOf("two"), 3);
		await storage.upload("vault-2/blob-1", streamOf("keep"), 4);

		await storage.deleteMany(["vault-1/blob-1", "vault-1/blob-2"]);

		expect(await storage.exists("vault-1/blob-1")).toBe(false);
		expect(await storage.exists("vault-1/blob-2")).toBe(false);
		expect(await storage.exists("vault-2/blob-1")).toBe(true);
	});

	it("reports failed keys without rolling back deletes that succeeded", async () => {
		dir = mkdtempSync(path.join(tmpdir(), "synch-blob-disk-"));
		const storage = new LocalDiskBlobObjectStorage(dir);
		await storage.upload("vault-1/blob-1", streamOf("one"), 3);
		await storage.upload("vault-1/blob-2", streamOf("two"), 3);

		await expect(
			storage.deleteMany(["vault-1/blob-1", "vault-1/../escape", "vault-1/blob-2"]),
		).resolves.toEqual({
			failedKeys: ["vault-1/../escape"],
		});
		expect(await storage.exists("vault-1/blob-1")).toBe(false);
		expect(await storage.exists("vault-1/blob-2")).toBe(false);
	});

	it.each(["input_error", "short", "long"])("cleans up a %s upload and permits a subsequent retry", async (failure) => {
		dir = mkdtempSync(path.join(tmpdir(), "synch-blob-disk-"));
		const storage = new LocalDiskBlobObjectStorage(dir);
		let controller!: ReadableStreamDefaultController<Uint8Array>;
		const interrupted = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
		const failedAttempt = storage.upload("vault/blob", interrupted, 4);
		const settled = Promise.allSettled([failedAttempt]);
		controller.enqueue(new TextEncoder().encode("x"));
		if (failure === "input_error") controller.error(new Error("connection reset"));
		else {
			if (failure === "long") controller.enqueue(new Uint8Array(4));
			controller.close();
		}
		const [result] = await settled;
		if (failure === "input_error") expect(result.status).toBe("rejected");
		else expect(result).toMatchObject({ status: "fulfilled", value: { sizeMismatch: true } });
		expect(await storage.exists("vault/blob")).toBe(false);
		expect(readdirSync(path.join(dir, "vault"))).toEqual([]);
		await storage.upload("vault/blob", streamOf("good"), 4);
		expect(await new Response(await storage.download("vault/blob")).text()).toBe("good");
		expect(readdirSync(path.join(dir, "vault"))).toEqual(["blob"]);
	});

	it.each(["stream", "buffer"])("never publishes a %s if syncing the part fails", async (mode) => {
		dir = mkdtempSync(path.join(tmpdir(), "synch-blob-disk-"));
		const storage = new LocalDiskBlobObjectStorage(dir);
		const key = "vault/v3/blocks/id/current";
		const bytes = new TextEncoder().encode("new");
		await storage.putCiphertext(key, new TextEncoder().encode("old"));
		const probe = await open(dir, "r");
		const prototype = Object.getPrototypeOf(probe) as typeof probe;
		await probe.close();
		const sync = vi.spyOn(prototype, "sync").mockRejectedValueOnce(new Error("sync failed"));
		try {
			if (mode === "stream") {
				const source = storage.openCiphertext(streamOf("new"));
				try {
					const checksum = createHash("sha256").update(bytes).digest();
					await expect(source.prepare(key, bytes.length, checksum)).rejects.toThrow("sync failed");
				} finally {
					await source.close();
				}
			} else {
				await expect(storage.putCiphertext(key, bytes)).rejects.toThrow("sync failed");
			}
		} finally {
			sync.mockRestore();
		}
		expect(await new Response(await storage.download(key)).text()).toBe("old");
		expect(readdirSync(path.join(dir, ".uploads"))).toEqual([]);
	});

	it("rejects traversal keys", async () => {
		dir = mkdtempSync(path.join(tmpdir(), "synch-blob-disk-"));
		const storage = new LocalDiskBlobObjectStorage(dir);
		await expect(storage.upload("../escape", streamOf("x"), 1)).rejects.toThrow(
			/must not contain "\.\." segments/,
		);
	});

	it.each(["input_error", "short", "long"])("preserves a completed retry when an overlapping upload fails (%s)", async (failure) => {
		dir = mkdtempSync(path.join(tmpdir(), "synch-blob-race-"));
		const storage = new LocalDiskBlobObjectStorage(dir);
		let controller!: ReadableStreamDefaultController<Uint8Array>;
		const first = storage.upload("vault/blob", new ReadableStream({ start(c) { controller = c; } }), 4);
		const settled = Promise.allSettled([first]);
		controller.enqueue(new TextEncoder().encode("x"));
		await expect.poll(() => {
			try {
				const part = readdirSync(path.join(dir, ".uploads")).find(name => name.endsWith(".part"));
				return part ? readFileSync(path.join(dir, ".uploads", part)).length : 0;
			} catch { return 0; }
		}).toBe(1);
		expect(await storage.download("vault/blob")).toBeNull();
		await storage.upload("vault/blob", streamOf("good"), 4);
		if (failure === "input_error") controller.error(new Error("disconnected"));
		else {
			if (failure === "long") controller.enqueue(new Uint8Array(4));
			controller.close();
		}
		await settled;
		expect(await new Response(await storage.download("vault/blob")).text()).toBe("good");
		expect(readdirSync(path.join(dir, ".uploads"))).toEqual([]);
	});

	it("cleans abandoned parts at startup without touching completed blobs", async () => {
		dir = mkdtempSync(path.join(tmpdir(), "synch-blob-startup-"));
		const first = new LocalDiskBlobObjectStorage(dir);
		await first.initialize();
		await first.upload("vault/blob", streamOf("good"), 4);
		writeFileSync(path.join(dir, ".uploads", "abandoned.part"), "partial");
		const next = new LocalDiskBlobObjectStorage(dir);
		await next.initialize();
		expect(readdirSync(path.join(dir, ".uploads"))).toEqual([]);
		expect(await new Response(await next.download("vault/blob")).text()).toBe("good");
	});
	it("keeps temporary files inside a symlinked storage root and reserves their namespace", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "synch-blob-link-"));
		try {
			const target = path.join(root, "target");
			const link = path.join(root, "blobs");
			mkdirSync(target);
			symlinkSync(target, link, "dir");
			const storage = new LocalDiskBlobObjectStorage(link);
			await storage.initialize();
			writeFileSync(path.join(target, ".uploads", "pending.part"), "partial");
			await storage.upload("vault/blob", streamOf("good"), 4);
			for (const key of [".uploads/pending.part", "./.uploads/pending.part", ""]) {
				await expect(storage.download(key)).rejects.toThrow("reserved storage directory");
				await expect(storage.deleteByPrefix(key)).rejects.toThrow("reserved storage directory");
				await expect(storage.upload(key, streamOf("x"), 1)).rejects.toThrow("reserved storage directory");
			}
			await storage.deleteByPrefix("vault/");
			expect(readFileSync(path.join(target, ".uploads", "pending.part"), "utf8")).toBe("partial");
			expect(readdirSync(root).sort()).toEqual(["blobs", "target"]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("handles concurrent putCiphertext writes and recreates directories after deleteByPrefix", async () => {
		dir = mkdtempSync(path.join(tmpdir(), "synch-blob-concurrent-"));
		const storage = new LocalDiskBlobObjectStorage(dir);
		await storage.initialize();

		const keys = Array.from({ length: 16 }, (_, i) => `vault-1/v3/blocks/blob-${i}/gen-${i}`);
		await Promise.all(
			keys.map((key, i) => storage.putCiphertext(key, new Uint8Array([i, i + 1, i + 2, i + 3]))),
		);
		for (const [i, key] of keys.entries()) {
			const bytes = new Uint8Array(await new Response(await storage.download(key)).arrayBuffer());
			expect(bytes).toEqual(new Uint8Array([i, i + 1, i + 2, i + 3]));
		}

		await storage.deleteByPrefix("vault-1/");
		expect(await storage.exists(keys[0])).toBe(false);
		expect(await storage.download(keys[0])).toBeNull();

		// Re-creating the same vault prefix must recreate directories and re-sync ancestors cleanly.
		await storage.putCiphertext(keys[0], new Uint8Array([9, 8, 7, 6]));
		const restored = new Uint8Array(await new Response(await storage.download(keys[0])).arrayBuffer());
		expect(restored).toEqual(new Uint8Array([9, 8, 7, 6]));
	});

	it("recovers if a cached target directory is removed externally before rename", async () => {
		dir = mkdtempSync(path.join(tmpdir(), "synch-blob-recover-dir-"));
		const storage = new LocalDiskBlobObjectStorage(dir);
		await storage.initialize();

		const firstKey = "vault-1/v3/blocks/blob-1/gen-1";
		const secondKey = "vault-1/v3/blocks/blob-2/gen-2";
		await storage.putCiphertext(firstKey, new Uint8Array([1, 2, 3]));
		rmSync(path.join(dir, "vault-1/.v3/blocks"), { recursive: true, force: true });

		await storage.putCiphertext(secondKey, new Uint8Array([4, 5, 6]));
		const bytes = new Uint8Array(await new Response(await storage.download(secondKey)).arrayBuffer());
		expect(bytes).toEqual(new Uint8Array([4, 5, 6]));
	});
});
