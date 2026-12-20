import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, open, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { BlobObjectStorage } from "../../../server/modules/sync";
import { ciphertextReader } from "./ciphertext-stream";
import { consumeUploadBody } from "./upload-body";

type DirSyncState = {
	queued?: PromiseWithResolvers<void>;
};

export class LocalDiskBlobObjectStorage implements BlobObjectStorage {
	private readonly rootDir: string;
	private readonly uploadsDirPath: string;
	private readonly existingDirs = new Set<string>();
	private readonly durableDirs = new Set<string>();
	private readonly dirSyncs = new Map<string, DirSyncState>();
	private directoryEpoch = 0;

	private get uploadsDir(): string {
		return this.uploadsDirPath;
	}

	constructor(private readonly baseDir: string) {
		this.rootDir = path.resolve(baseDir);
		this.uploadsDirPath = path.join(this.rootDir, ".uploads");
	}

	/** Single-server storage: call before accepting requests, never during uploads.
	 * Keep parts inside the blob directory so mount points and symlinks also
	 * keep the final rename on the same filesystem. */
	async initialize(): Promise<void> {
		this.directoryEpoch += 1;
		this.existingDirs.clear();
		this.durableDirs.clear();
		await this.ensureDir(this.uploadsDir);
		for (const entry of await readdir(this.uploadsDir, { withFileTypes: true })) {
			if (entry.isFile() && entry.name.endsWith(".part")) {
				await rm(path.join(this.uploadsDir, entry.name));
			}
		}
	}

	readonly authoritativeAbsence = true;

	openCiphertext(body: ReadableStream<Uint8Array>, signal?: AbortSignal) {
		const reader = ciphertextReader(body, signal);
		const temporaryPath = this.partPath();
		let published = false;
		return {
			prepare: async (_key: string, size: number, checksum: Uint8Array) => {
				await this.ensureDir(this.uploadsDir);
				await writeDurablePart(temporaryPath, reader.chunks(size, checksum));
			},
			put: async (key: string) => {
				const target = this.resolveKeyPath(key);
				await this.ensureDir(path.dirname(target));
				await this.renameIntoPlace(temporaryPath, target);
				published = true;
				await this.ensureDurable(key);
				return "stored" as const;
			},
			close: async () => {
				reader.close();
				if (!published) await this.discardPart(temporaryPath);
			},
		};
	}

	async putCiphertext(key: string, bytes: Uint8Array<ArrayBuffer>) {
		// The caller has verified this private buffer. Only a complete write
		// followed by an atomic rename makes the generation visible.
		await this.writeAtomically(key, async temp => {
			await writeDurablePart(temp, bytes);
			return true;
		});
		await this.ensureDurable(key);
		return "stored" as const;
	}

	async ensureDurable(key: string) {
		// Persist the rename and the links to any newly created ancestors.
		// Concurrent mkdir calls can each observe directories created by another
		// writer, so neither writer can rely on its own mkdir result alone.
		// Only record an ancestor as durable after its parent directory fsync
		// completes, and coalesce concurrent fsyncs on the same directory via
		// group commit so every caller observes a sync started after its rename.
		const epoch = this.directoryEpoch;
		const leafDir = path.dirname(this.resolveKeyPath(key));
		const unconfirmed: string[] = [];
		for (let directory = leafDir; directory !== this.rootDir && !this.durableDirs.has(directory); directory = path.dirname(directory)) {
			unconfirmed.push(directory);
		}
		if (unconfirmed.length === 0) {
			await this.syncDirectory(leafDir);
			return;
		}
		const dirsToSync = [leafDir, ...unconfirmed.map(directory => path.dirname(directory))];
		await Promise.all(dirsToSync.map(directory => this.syncDirectory(directory)));
		if (this.directoryEpoch === epoch) {
			for (const directory of unconfirmed) {
				this.durableDirs.add(directory);
			}
		}
	}

	async upload(
		key: string,
		body: ReadableStream<Uint8Array>,
		declaredSizeBytes: number,
	): Promise<{ size: number; sizeMismatch: boolean }> {
		const stored = await this.writeAtomically(key, async temporaryPath => {
			const written = await consumeUploadBody(body, declaredSizeBytes, (readable) =>
				pipeline(
					Readable.fromWeb(readable as unknown as import("node:stream/web").ReadableStream),
					createWriteStream(temporaryPath, { flags: "wx" }),
				),
			);
			return !written.sizeMismatch;
		});
		return { size: stored ? declaredSizeBytes : 0, sizeMismatch: !stored };
	}

	private async writeAtomically(key: string, write: (temporaryPath: string) => Promise<boolean>) {
		const filePath = this.resolveKeyPath(key);
		await Promise.all([
			this.ensureDir(path.dirname(filePath)),
			this.ensureDir(this.uploadsDir),
		]);
		const temporaryPath = this.partPath();
		let completed = false;
		try {
			if (!await write(temporaryPath)) return false;
			await this.renameIntoPlace(temporaryPath, filePath);
			completed = true;
			return true;
		} finally {
			if (!completed) await this.discardPart(temporaryPath);
		}
	}

	private async renameIntoPlace(temporaryPath: string, filePath: string): Promise<void> {
		try {
			await rename(temporaryPath, filePath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			const targetDir = path.dirname(filePath);
			this.existingDirs.delete(targetDir);
			this.durableDirs.delete(targetDir);
			await this.ensureDir(targetDir);
			await rename(temporaryPath, filePath);
		}
	}

	private async ensureDir(directory: string): Promise<void> {
		if (this.existingDirs.has(directory)) return;
		const epoch = this.directoryEpoch;
		await mkdir(directory, { recursive: true });
		if (this.directoryEpoch === epoch) {
			this.existingDirs.add(directory);
		}
	}

	private invalidateDirectoryPrefix(target: string): void {
		this.directoryEpoch += 1;
		const prefix = target + path.sep;
		for (const dir of this.existingDirs) {
			if (dir === target || dir.startsWith(prefix)) this.existingDirs.delete(dir);
		}
		for (const dir of this.durableDirs) {
			if (dir === target || dir.startsWith(prefix)) this.durableDirs.delete(dir);
		}
	}

	private syncDirectory(directory: string): Promise<void> {
		const current = this.dirSyncs.get(directory);
		if (current) {
			current.queued ??= Promise.withResolvers<void>();
			return current.queued.promise;
		}
		const state: DirSyncState = {};
		this.dirSyncs.set(directory, state);
		return this.runSyncLoop(directory, state);
	}

	private async runSyncLoop(directory: string, state: DirSyncState): Promise<void> {
		try {
			await fsyncDirectory(directory);
		} finally {
			const next = state.queued;
			if (next) {
				state.queued = undefined;
				void this.runSyncLoop(directory, state).then(next.resolve, next.reject);
			} else {
				this.dirSyncs.delete(directory);
			}
		}
	}

	private partPath() {
		return path.join(this.uploadsDir, `${randomUUID()}.part`);
	}

	private async discardPart(temporaryPath: string) {
		await rm(temporaryPath, { force: true }).catch(() => {
			console.warn("[blob-storage] incomplete upload cleanup failed", { temporaryPath });
		});
	}

	async download(key: string): Promise<ReadableStream<Uint8Array> | null> {
		const filePath = this.resolveKeyPath(key);
		let handle;
		try {
			handle = await open(filePath, "r");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return null;
			}
			throw error;
		}
		try {
			return Readable.toWeb(handle.createReadStream()) as unknown as ReadableStream<Uint8Array>;
		} catch (error) {
			await handle.close().catch(() => {});
			throw error;
		}
	}

	async delete(key: string): Promise<void> {
		await rm(this.resolveKeyPath(key), { force: true });
	}

	async deleteMany(keys: readonly string[]): Promise<{ failedKeys: readonly string[] }> {
		const results = await Promise.allSettled(keys.map((key) => this.delete(key)));
		return {
			failedKeys: results.flatMap((result, index) =>
				result.status === "rejected" ? [keys[index]] : [],
			),
		};
	}

	async deleteByPrefix(prefix: string): Promise<void> {
		const target = this.resolveKeyPath(prefix);
		this.invalidateDirectoryPrefix(target);
		await rm(target, { recursive: true, force: true });
		this.invalidateDirectoryPrefix(target);
	}

	async exists(key: string): Promise<boolean> {
		return pathExists(this.resolveKeyPath(key));
	}

	private resolveKeyPath(key: string): string {
		const segments = key.split("/");
		if (segments.includes("..")) {
			throw new Error(`blob key must not contain ".." segments: ${key}`);
		}
		// Keep the legacy file "v3" separate. Both IDs are UUIDs, so a dot
		// separates them without creating a directory for every object.
		let diskKey = key;
		if (segments[1] === "v3" && segments.length > 2) {
			const [vault, , directory, id, generation] = segments;
			diskKey = segments.length === 5 && id && generation
				? `${vault}/.v3/${directory}/${id}.${generation}`
				: `${vault}/.v3/${segments.slice(2).join("/")}`;
		}
		const resolvedBase = this.rootDir;
		const resolved = path.resolve(resolvedBase, diskKey);
		if (resolved !== resolvedBase && !resolved.startsWith(resolvedBase + path.sep)) {
			throw new Error(`blob key escapes storage base directory: ${key}`);
		}
		if (resolved === resolvedBase || path.relative(resolvedBase, resolved).split(path.sep)[0] === ".uploads") {
			throw new Error("blob key targets reserved storage directory");
		}
		return resolved;
	}
}

async function fsyncDirectory(directory: string): Promise<void> {
	const handle = await open(directory, "r");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

async function writeDurablePart(filePath: string, bytes: Uint8Array | AsyncIterable<Uint8Array>) {
	const file = await open(filePath, "wx");
	try {
		await writeFile(file, bytes);
		// Bun's writeFile ignores the flush option for async iterables.
		// Persist all ciphertext before the atomic rename can publish it.
		await file.sync();
	} finally {
		await file.close();
	}
}

async function pathExists(filePath: string): Promise<boolean> {
	try {
		await stat(filePath);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return false;
		}
		throw error;
	}
}
