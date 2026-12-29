/*
 * ioBroker Script Restore Adapter
 * Restore ioBroker scripts from backup archives
 * Copyright (c) 2024 ipod86 <david@graef.email>
 * MIT License
 */

import type { Dirent } from "node:fs";
import * as utils from "@iobroker/adapter-core";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import * as tar from "tar";
import * as ftp from "basic-ftp";
import { Writable } from "node:stream";
import * as https from "node:https";
import * as http from "node:http";
import SftpClient from "ssh2-sftp-client";
import { createHash } from "node:crypto";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const SMB2 = require("@marsaud/smb2");

function sanitizeId(raw: string): string {
	return raw.replace(/\s/g, "_").replace(/[^a-zA-Z0-9_\-.]/g, "_");
}

interface ScriptEntry {
	name: string;
	path: string;
	type: string;
	source: string;
	/** javascript instance the script ran on in the backup, e.g. "javascript.1" */
	engine?: string;
	desc?: string;
	debug?: boolean;
	verbose?: boolean;
}

interface HistoryCacheEntry {
	mtimeMs: number;
	size: number;
	/** script path -> sha1 of its source */
	hashes: Map<string, string>;
}

function hashSource(src: string): string {
	return createHash("sha1").update(src, "utf8").digest("hex");
}

class ScriptRestore extends utils.Adapter {
	public constructor(options: Partial<utils.AdapterOptions> = {}) {
		super({
			...options,
			name: "script-restore",
		});
		this.on("ready", this.onReady.bind(this));
		this.on("message", this.onMessage.bind(this));
		this.on("unload", this.onUnload.bind(this));
	}

	private onReady(): void {
		this.log.info(`Script Restore ready. Backup path: ${this.config.backupPath || "/opt/iobroker/backups"}`);
	}

	private historyCache = new Map<string, HistoryCacheEntry>();

	private onUnload(callback: () => void): void {
		try {
			this.historyCache.clear();
		} finally {
			callback();
		}
	}

	private async onMessage(obj: ioBroker.Message): Promise<void> {
		if (!obj.callback) {
			return;
		}

		try {
			switch (obj.command) {
				case "listLocalFiles":
					await this.handleListLocalFiles(obj);
					break;
				case "parseLocalFile":
					await this.handleParseLocalFile(obj);
					break;
				case "parseUploadedFile":
					await this.handleParseUploadedFile(obj);
					break;
				case "getSourceConfig": {
					let language = "en";
					try {
						const sysCfg = await this.getForeignObjectAsync("system.config");
						const lang = (sysCfg?.common as unknown as Record<string, unknown>)?.language;
						if (typeof lang === "string" && lang) {
							language = lang;
						}
					} catch {
						// keep default
					}
					this.sendTo(
						obj.from,
						obj.command,
						{
							localEnabled: this.config.localEnabled !== false,
							ftpEnabled: !!this.config.ftpEnabled,
							smbEnabled: !!this.config.smbEnabled,
							httpEnabled: !!this.config.httpEnabled,
							sftpEnabled: !!this.config.sftpEnabled,
							webdavEnabled: !!this.config.webdavEnabled,
							language,
						},
						obj.callback,
					);
					break;
				}
				case "testLocalPath":
					await this.handleTestLocalPath(obj);
					break;
				case "suggestBackupPath":
					await this.handleSuggestBackupPath(obj);
					break;
				case "parseHttpUrl":
					await this.handleParseHttpUrl(obj);
					break;
				case "testSftp":
					await this.handleTestSftp(obj);
					break;
				case "listSftpFiles":
					await this.handleListSftpFiles(obj);
					break;
				case "parseSftpFile":
					await this.handleParseSftpFile(obj);
					break;
				case "testWebdav":
					await this.handleTestWebdav(obj);
					break;
				case "listWebdavFiles":
					await this.handleListWebdavFiles(obj);
					break;
				case "parseWebdavFile":
					await this.handleParseWebdavFile(obj);
					break;
				case "testFtp":
					await this.handleTestFtp(obj);
					break;
				case "testSmb":
					await this.handleTestSmb(obj);
					break;
				case "listFtpFiles":
					await this.handleListFtpFiles(obj);
					break;
				case "parseFtpFile":
					await this.handleParseFtpFile(obj);
					break;
				case "listSmbFiles":
					await this.handleListSmbFiles(obj);
					break;
				case "parseSmbFile":
					await this.handleParseSmbFile(obj);
					break;
				case "restoreScript":
					await this.handleRestoreScript(obj);
					break;
				case "enableScript":
					await this.handleEnableScript(obj);
					break;
				case "getJsInstances":
					this.sendTo(obj.from, obj.command, { instances: await this.getJsInstances() }, obj.callback);
					break;
				case "getCurrentScript":
					await this.handleGetCurrentScript(obj);
					break;
				case "scriptHistory":
					await this.handleScriptHistory(obj);
					break;
				case "getScriptFromBackup":
					await this.handleGetScriptFromBackup(obj);
					break;
				default:
					this.sendTo(obj.from, obj.command, { error: "Unknown command" }, obj.callback);
			}
		} catch (e) {
			this.log.error(`Error handling ${obj.command}: ${(e as Error).message}`);
			this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
		}
	}

	// ─── Local ───────────────────────────────────────────────────────────────

	private async handleListLocalFiles(obj: ioBroker.Message): Promise<void> {
		if (this.config.localEnabled === false) {
			this.sendTo(obj.from, obj.command, { error: "Local source not enabled" }, obj.callback);
			return;
		}
		const backupPath = this.config.backupPath || "/opt/iobroker/backups";
		try {
			const files = await this.listLocalBackups(backupPath);
			this.sendTo(obj.from, obj.command, { files, path: backupPath }, obj.callback);
		} catch (e) {
			this.sendTo(
				obj.from,
				obj.command,
				{ error: `Verzeichnis nicht lesbar: ${(e as Error).message}` },
				obj.callback,
			);
		}
	}

	private async listLocalBackups(backupPath: string): Promise<string[]> {
		const entries = await fs.readdir(backupPath, { withFileTypes: true, encoding: "utf8" });
		return entries
			.filter(e => {
				const n = String(e.name);
				return (
					e.isFile() &&
					(n.startsWith("iobroker") || n.startsWith("javascript") || n.includes("_backupiobroker")) &&
					(n.endsWith(".tar.gz") || n.endsWith(".tar") || n.endsWith(".json") || n.endsWith(".jsonl"))
				);
			})
			.map(e => String(e.name))
			.sort()
			.reverse();
	}

	private async handleParseLocalFile(obj: ioBroker.Message): Promise<void> {
		if (this.config.localEnabled === false) {
			this.sendTo(obj.from, obj.command, { error: "Local source not enabled" }, obj.callback);
			return;
		}
		const backupPath = this.config.backupPath || "/opt/iobroker/backups";
		const msg = obj.message as { filename: string };
		const filename = path.basename(msg.filename);
		const filepath = path.join(backupPath, filename);
		try {
			const buf = await fs.readFile(filepath);
			const scripts = await this.parseBuffer(buf, filename);
			this.sendTo(obj.from, obj.command, { scripts }, obj.callback);
		} catch (e) {
			this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
		}
	}

	private async handleParseUploadedFile(obj: ioBroker.Message): Promise<void> {
		const msg = obj.message as { name: string; data: string };
		try {
			const buf = Buffer.from(msg.data, "base64");
			const scripts = await this.parseBuffer(buf, msg.name);
			this.sendTo(obj.from, obj.command, { scripts }, obj.callback);
		} catch (e) {
			this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
		}
	}

	// ─── Tests ───────────────────────────────────────────────────────────────

	private async handleTestFtp(obj: ioBroker.Message): Promise<void> {
		const client = new ftp.Client();
		client.ftp.verbose = false;
		try {
			await client.access({
				host: this.config.ftpHost,
				port: this.config.ftpPort || 21,
				user: this.config.ftpUser || "anonymous",
				password: this.config.ftpPassword,
				secure: this.config.ftpSecure || false,
			});
			const list = await client.list(this.config.ftpPath || "/");
			const count = list.filter(i => i.type === ftp.FileType.File).length;
			this.sendTo(
				obj.from,
				obj.command,
				`✓ Verbunden! ${count} Datei(en) in: ${this.config.ftpPath || "/"}`,
				obj.callback,
			);
		} catch (e) {
			this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
		} finally {
			client.close();
		}
	}

	private async handleTestSmb(obj: ioBroker.Message): Promise<void> {
		const smb = new SMB2({
			share: `\\\\${this.config.smbHost}\\${this.config.smbShare}`,
			username: this.config.smbUser || "",
			password: this.config.smbPassword || "",
			domain: this.config.smbDomain || "",
		});
		try {
			const files = await this.smbReaddir(smb, this.config.smbPath || "");
			this.sendTo(
				obj.from,
				obj.command,
				`✓ Verbunden! ${files.length} Einträge in: \\\\${this.config.smbHost}\\${this.config.smbShare}${this.config.smbPath ? `\\${this.config.smbPath}` : ""}`,
				obj.callback,
			);
		} catch (e) {
			this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
		} finally {
			smb.disconnect();
		}
	}

	// ─── FTP ─────────────────────────────────────────────────────────────────

	private createFtpClient(): ftp.Client {
		const client = new ftp.Client();
		client.ftp.verbose = false;
		return client;
	}

	private async ftpConnect(client: ftp.Client): Promise<void> {
		await client.access({
			host: this.config.ftpHost,
			port: this.config.ftpPort || 21,
			user: this.config.ftpUser || "anonymous",
			password: this.config.ftpPassword,
			secure: this.config.ftpSecure || false,
		});
	}

	private async handleListFtpFiles(obj: ioBroker.Message): Promise<void> {
		if (!this.config.ftpEnabled) {
			this.sendTo(obj.from, obj.command, { error: "FTP not enabled" }, obj.callback);
			return;
		}
		const client = this.createFtpClient();
		try {
			await this.ftpConnect(client);
			const remotePath = this.config.ftpPath || "/";
			const list = await client.list(remotePath);
			const files = list
				.filter(item => {
					const n = item.name;
					return (
						item.type === ftp.FileType.File &&
						(n.startsWith("iobroker") || n.startsWith("javascript") || n.includes("_backupiobroker")) &&
						(n.endsWith(".tar.gz") || n.endsWith(".tar") || n.endsWith(".json") || n.endsWith(".jsonl"))
					);
				})
				.map(item => item.name)
				.sort()
				.reverse();
			this.sendTo(obj.from, obj.command, { files, path: remotePath }, obj.callback);
		} catch (e) {
			this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
		} finally {
			client.close();
		}
	}

	private async handleParseFtpFile(obj: ioBroker.Message): Promise<void> {
		if (!this.config.ftpEnabled) {
			this.sendTo(obj.from, obj.command, { error: "FTP not enabled" }, obj.callback);
			return;
		}
		const msg = obj.message as { filename: string };
		const filename = path.basename(msg.filename);
		const remotePath = path.posix.join(this.config.ftpPath || "/", filename);
		const client = this.createFtpClient();
		try {
			await this.ftpConnect(client);
			const chunks: Buffer[] = [];
			const writable = new Writable({
				write(chunk, _enc, cb) {
					chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
					cb();
				},
			});
			await client.downloadTo(writable, remotePath);
			const buf = Buffer.concat(chunks);
			const scripts = await this.parseBuffer(buf, filename);
			this.sendTo(obj.from, obj.command, { scripts }, obj.callback);
		} catch (e) {
			this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
		} finally {
			client.close();
		}
	}

	// ─── SMB ─────────────────────────────────────────────────────────────────

	private createSmbClient(): typeof SMB2 {
		return new SMB2({
			share: `\\\\${this.config.smbHost}\\${this.config.smbShare}`,
			username: this.config.smbUser || "",
			password: this.config.smbPassword || "",
			domain: this.config.smbDomain || "",
		});
	}

	private smbReaddir(smb: typeof SMB2, dirPath: string): Promise<string[]> {
		return new Promise((resolve, reject) => {
			smb.readdir(dirPath, (err: Error | null, files: string[]) => {
				if (err) {
					reject(err);
				} else {
					resolve(files);
				}
			});
		});
	}

	private smbReadFile(smb: typeof SMB2, filePath: string): Promise<Buffer> {
		return new Promise((resolve, reject) => {
			smb.readFile(filePath, (err: Error | null, data: Buffer) => {
				if (err) {
					reject(err);
				} else {
					resolve(data);
				}
			});
		});
	}

	private async handleListSmbFiles(obj: ioBroker.Message): Promise<void> {
		if (!this.config.smbEnabled) {
			this.sendTo(obj.from, obj.command, { error: "SMB not enabled" }, obj.callback);
			return;
		}
		const smb = this.createSmbClient();
		try {
			const smbPath = this.config.smbPath || "";
			const entries = await this.smbReaddir(smb, smbPath);
			const files = entries
				.filter(n => {
					return (
						(n.startsWith("iobroker") || n.startsWith("javascript") || n.includes("_backupiobroker")) &&
						(n.endsWith(".tar.gz") || n.endsWith(".tar") || n.endsWith(".json") || n.endsWith(".jsonl"))
					);
				})
				.sort()
				.reverse();
			this.sendTo(obj.from, obj.command, { files, path: smbPath }, obj.callback);
		} catch (e) {
			this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
		} finally {
			smb.disconnect();
		}
	}

	private async handleParseSmbFile(obj: ioBroker.Message): Promise<void> {
		if (!this.config.smbEnabled) {
			this.sendTo(obj.from, obj.command, { error: "SMB not enabled" }, obj.callback);
			return;
		}
		const msg = obj.message as { filename: string };
		const filename = path.basename(msg.filename);
		const smbPath = this.config.smbPath || "";
		const filePath = smbPath ? `${smbPath}\\${filename}` : filename;
		const smb = this.createSmbClient();
		try {
			const buf = await this.smbReadFile(smb, filePath);
			const scripts = await this.parseBuffer(buf, filename);
			this.sendTo(obj.from, obj.command, { scripts }, obj.callback);
		} catch (e) {
			this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
		} finally {
			smb.disconnect();
		}
	}

	// ─── Parsing ─────────────────────────────────────────────────────────────

	private async parseBuffer(buf: Buffer, filename: string): Promise<ScriptEntry[]> {
		const name = filename.toLowerCase();
		if (name.endsWith(".tar.gz") || name.endsWith(".tgz") || name.endsWith(".tar")) {
			return this.parseTarArchive(buf, name.endsWith(".tar") && !name.endsWith(".tar.gz"));
		}
		return this.parseJsonContent(buf.toString("utf8"), filename);
	}

	private async parseTarArchive(buf: Buffer, isPlainTar: boolean): Promise<ScriptEntry[]> {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "script-restore-"));
		const tmpFile = path.join(tmpDir, `archive.tar${isPlainTar ? "" : ".gz"}`);
		try {
			await fs.writeFile(tmpFile, buf);

			const targets = new Set(["objects.jsonl", "objects.json", "scripts.json", "script.json"]);
			await tar
				.x({
					file: tmpFile,
					cwd: tmpDir,
					filter: (p: string) => targets.has(path.basename(p)),
				})
				.catch(async () => {
					// fallback: extract everything if selective filter fails
					await tar.x({ file: tmpFile, cwd: tmpDir }).catch(() => {});
				});

			const found = await this.findFile(tmpDir, [...targets]);
			if (!found) {
				throw new Error(
					"Keine passende Datei im Archiv gefunden (objects.json, objects.jsonl, scripts.json, script.json)",
				);
			}

			const content = await fs.readFile(found, "utf8");
			return this.parseJsonContent(content, path.basename(found));
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		}
	}

	private async findFile(dir: string, names: string[]): Promise<string | null> {
		const walk = async (d: string): Promise<string | null> => {
			let entries: Dirent[];
			try {
				entries = await fs.readdir(d, { withFileTypes: true, encoding: "utf8" });
			} catch {
				return null;
			}
			for (const e of entries) {
				const p = path.join(d, String(e.name));
				if (e.isDirectory()) {
					const found = await walk(p);
					if (found) {
						return found;
					}
				} else if (names.includes(String(e.name))) {
					return p;
				}
			}
			return null;
		};
		return walk(dir);
	}

	private parseJsonContent(content: string, filename: string): ScriptEntry[] {
		const scripts: ScriptEntry[] = [];
		const trimmed = content.trimStart();

		const isJsonl =
			filename.endsWith(".jsonl") ||
			(trimmed.startsWith("{") && !trimmed.startsWith('{\n  "') && trimmed.includes("\n{"));

		if (isJsonl) {
			for (const line of content.split("\n")) {
				const l = line.trim();
				if (!l) {
					continue;
				}
				try {
					const item = JSON.parse(l) as Record<string, unknown>;
					this.processItem((item._id || item.id) as string, item.value || item.doc || item, scripts);
				} catch {
					// skip invalid lines
				}
			}
		} else {
			const data = JSON.parse(content) as Record<string, unknown>;
			for (const [k, v] of Object.entries(data)) {
				this.processItem(k, v, scripts);
			}
		}

		return scripts.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
	}

	private processItem(key: string, val: unknown, scripts: ScriptEntry[]): void {
		if (!key || typeof val !== "object" || val === null) {
			return;
		}
		const v = val as Record<string, unknown>;

		if (["channel", "device", "folder", "meta"].includes(v.type as string)) {
			return;
		}
		if (v.type !== "script" && !key.startsWith("script.js.")) {
			return;
		}

		const c = v.common as Record<string, unknown> | undefined;
		if (!c || (c.engineType === undefined && c.source === undefined)) {
			return;
		}

		const rawEngineType = typeof c.engineType === "string" ? c.engineType : "JS";
		const engineType = rawEngineType.toLowerCase();
		let stype: string;
		if (engineType === "fbd") {
			stype = "FBD";
		} else if (engineType.includes("ts") || engineType.includes("typescript")) {
			stype = "TypeScript";
		} else if (engineType.includes("blockly")) {
			stype = "Blockly";
		} else if (engineType.includes("rules")) {
			stype = "Rules";
		} else {
			stype = "JS";
		}

		let name: string;
		const nameObj = c.name;
		if (typeof nameObj === "object" && nameObj !== null) {
			const n = nameObj as Record<string, string>;
			name = n.de || n.en || Object.values(n)[0] || key.split(".").pop() || key;
		} else {
			name = typeof nameObj === "string" && nameObj ? nameObj : (key.split(".").pop() ?? key);
		}

		const scriptPath = key.startsWith("script.js.") ? key.slice(10) : key;

		const engine = typeof c.engine === "string" ? c.engine.replace(/^system\.adapter\./, "") : undefined;
		scripts.push({
			name,
			path: scriptPath,
			type: stype,
			source: typeof c.source === "string" ? c.source : "",
			engine: engine && /^javascript\.\d+$/.test(engine) ? engine : undefined,
			desc: typeof c.desc === "string" ? c.desc : undefined,
			debug: typeof c.debug === "boolean" ? c.debug : undefined,
			verbose: typeof c.verbose === "boolean" ? c.verbose : undefined,
		});
	}

	// ─── Suggest backup path ─────────────────────────────────────────────────

	private async handleTestLocalPath(obj: ioBroker.Message): Promise<void> {
		const msgs: Record<string, Record<string, string>> = {
			pathNotFound: {
				en: "✗ Path not found",
				de: "✗ Pfad nicht gefunden",
				ru: "✗ Путь не найден",
				pt: "✗ Caminho não encontrado",
				nl: "✗ Pad niet gevonden",
				fr: "✗ Chemin introuvable",
				it: "✗ Percorso non trovato",
				es: "✗ Ruta no encontrada",
				pl: "✗ Ścieżka nie znaleziona",
				uk: "✗ Шлях не знайдено",
				"zh-cn": "✗ 路径未找到",
			},
			noBackups: {
				en: "⚠ No backups found in folder",
				de: "⚠ Keine Backups im Ordner gefunden",
				ru: "⚠ Резервные копии в папке не найдены",
				pt: "⚠ Nenhum backup encontrado na pasta",
				nl: "⚠ Geen back-ups gevonden in map",
				fr: "⚠ Aucune sauvegarde trouvée dans le dossier",
				it: "⚠ Nessun backup trovato nella cartella",
				es: "⚠ No se encontraron copias de seguridad en la carpeta",
				pl: "⚠ Nie znaleziono kopii zapasowych w folderze",
				uk: "⚠ У папці резервних копій не знайдено",
				"zh-cn": "⚠ 文件夹中未找到备份",
			},
			backupsFound: {
				en: "✓ {n} backup(s) found",
				de: "✓ {n} Backup(s) gefunden",
				ru: "✓ Найдено резервных копий: {n}",
				pt: "✓ {n} backup(s) encontrado(s)",
				nl: "✓ {n} back-up(s) gevonden",
				fr: "✓ {n} sauvegarde(s) trouvée(s)",
				it: "✓ {n} backup trovati",
				es: "✓ {n} copia(s) de seguridad encontrada(s)",
				pl: "✓ Znaleziono {n} kopii zapasowych",
				uk: "✓ Знайдено резервних копій: {n}",
				"zh-cn": "✓ 找到 {n} 个备份",
			},
		};

		let lang = "en";
		try {
			const sysConfig = await this.getForeignObjectAsync("system.config");
			lang = (sysConfig?.common as unknown as { language?: string })?.language ?? "en";
		} catch {
			/* use default */
		}

		const t = (key: string, n?: number): string => {
			const m = msgs[key]?.[lang] ?? msgs[key]?.en ?? key;
			return n !== undefined ? m.replace("{n}", String(n)) : m;
		};

		const backupPath = this.config.backupPath?.trim() || "/opt/iobroker/backups";
		this.log.info(`testLocalPath: path="${backupPath}"`);
		try {
			const rawEntries = await fs.readdir(backupPath, { withFileTypes: true, encoding: "utf8" });
			const files = rawEntries.filter(e => {
				const n = String(e.name);
				return (
					e.isFile() &&
					(n.startsWith("iobroker") || n.startsWith("javascript") || n.includes("_backupiobroker")) &&
					(n.endsWith(".tar.gz") || n.endsWith(".tar") || n.endsWith(".json") || n.endsWith(".jsonl"))
				);
			});
			if (files.length === 0) {
				this.sendTo(obj.from, obj.command, { result: t("noBackups") }, obj.callback);
			} else {
				this.sendTo(obj.from, obj.command, { result: t("backupsFound", files.length) }, obj.callback);
			}
		} catch {
			this.sendTo(obj.from, obj.command, { result: t("pathNotFound") }, obj.callback);
		}
	}

	private async handleSuggestBackupPath(obj: ioBroker.Message): Promise<void> {
		const candidates = ["/opt/iobroker/backups", "/root/backups"];
		try {
			const backupObj = (await this.getForeignObjectAsync("system.adapter.backitup.0")) as ioBroker.Object | null;
			if (backupObj?.native?.defaultFolder) {
				candidates.unshift(backupObj.native.defaultFolder as string);
			}
		} catch {
			// adapter not installed
		}
		for (const p of candidates) {
			try {
				await fs.access(p);
				this.sendTo(obj.from, obj.command, { result: p }, obj.callback);
				return;
			} catch {
				// not accessible
			}
		}
		this.sendTo(obj.from, obj.command, { result: "" }, obj.callback);
	}

	// ─── HTTP ────────────────────────────────────────────────────────────────

	private downloadUrl(urlRaw: string): Promise<Buffer> {
		const url = urlRaw.startsWith("http://") || urlRaw.startsWith("https://") ? urlRaw : `https://${urlRaw}`;
		return new Promise((resolve, reject) => {
			const mod = url.startsWith("https") ? https : http;
			const req = mod.get(url, { timeout: 30000 }, res => {
				if (res.statusCode !== 200) {
					reject(new Error(`HTTP ${res.statusCode}`));
					return;
				}
				const chunks: Buffer[] = [];
				res.on("data", (c: Buffer) => chunks.push(c));
				res.on("end", () => resolve(Buffer.concat(chunks)));
				res.on("error", reject);
			});
			req.on("error", reject);
			req.on("timeout", () => {
				req.destroy(new Error("Request timed out"));
			});
		});
	}

	private async handleParseHttpUrl(obj: ioBroker.Message): Promise<void> {
		if (!this.config.httpEnabled) {
			this.sendTo(obj.from, obj.command, { error: "HTTP not enabled" }, obj.callback);
			return;
		}
		const msg = obj.message as { url: string };
		const filename = msg.url.split("/").pop() || "backup";
		try {
			const buf = await this.downloadUrl(msg.url);
			const scripts = await this.parseBuffer(buf, filename);
			this.sendTo(obj.from, obj.command, { scripts }, obj.callback);
		} catch (e) {
			this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
		}
	}

	// ─── SFTP ────────────────────────────────────────────────────────────────

	private async handleTestSftp(obj: ioBroker.Message): Promise<void> {
		const sftp = new SftpClient();
		try {
			await sftp.connect({
				host: this.config.sftpHost,
				port: this.config.sftpPort || 22,
				username: this.config.sftpUser,
				password: this.config.sftpPassword,
			});
			const list = await sftp.list(this.config.sftpPath || "/");
			const count = list.filter(i => i.type === "-").length;
			this.sendTo(
				obj.from,
				obj.command,
				`✓ Verbunden! ${count} Datei(en) in: ${this.config.sftpPath || "/"}`,
				obj.callback,
			);
		} catch (e) {
			this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
		} finally {
			await sftp.end();
		}
	}

	private async handleListSftpFiles(obj: ioBroker.Message): Promise<void> {
		if (!this.config.sftpEnabled) {
			this.sendTo(obj.from, obj.command, { error: "SFTP not enabled" }, obj.callback);
			return;
		}
		const sftp = new SftpClient();
		try {
			await sftp.connect({
				host: this.config.sftpHost,
				port: this.config.sftpPort || 22,
				username: this.config.sftpUser,
				password: this.config.sftpPassword,
			});
			const remotePath = this.config.sftpPath || "/";
			const list = await sftp.list(remotePath);
			const files = list
				.filter(i => {
					const n = i.name;
					return (
						i.type === "-" &&
						(n.startsWith("iobroker") || n.startsWith("javascript") || n.includes("_backupiobroker")) &&
						(n.endsWith(".tar.gz") || n.endsWith(".tar") || n.endsWith(".json") || n.endsWith(".jsonl"))
					);
				})
				.map(i => i.name)
				.sort()
				.reverse();
			this.sendTo(obj.from, obj.command, { files, path: remotePath }, obj.callback);
		} catch (e) {
			this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
		} finally {
			await sftp.end();
		}
	}

	private async handleParseSftpFile(obj: ioBroker.Message): Promise<void> {
		if (!this.config.sftpEnabled) {
			this.sendTo(obj.from, obj.command, { error: "SFTP not enabled" }, obj.callback);
			return;
		}
		const msg = obj.message as { filename: string };
		const filename = path.basename(msg.filename);
		const remotePath = path.posix.join(this.config.sftpPath || "/", filename);
		const sftp = new SftpClient();
		try {
			await sftp.connect({
				host: this.config.sftpHost,
				port: this.config.sftpPort || 22,
				username: this.config.sftpUser,
				password: this.config.sftpPassword,
			});
			const buf = await sftp.get(remotePath);
			const scripts = await this.parseBuffer(buf, filename);
			this.sendTo(obj.from, obj.command, { scripts }, obj.callback);
		} catch (e) {
			this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
		} finally {
			await sftp.end();
		}
	}

	// ─── WebDAV ──────────────────────────────────────────────────────────────

	private async handleTestWebdav(obj: ioBroker.Message): Promise<void> {
		try {
			const { createClient: createWebdavClient } = await import("webdav");
			const client = createWebdavClient(this.config.webdavUrl, {
				username: this.config.webdavUser,
				password: this.config.webdavPassword,
			});
			const list = await client.getDirectoryContents(this.config.webdavPath || "/", {
				signal: AbortSignal.timeout(30_000),
			});
			const arr = Array.isArray(list) ? list : (list as { data: unknown[] }).data;
			this.sendTo(
				obj.from,
				obj.command,
				`✓ Verbunden! ${arr.length} Einträge in: ${this.config.webdavPath || "/"}`,
				obj.callback,
			);
		} catch (e) {
			this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
		}
	}

	private async handleListWebdavFiles(obj: ioBroker.Message): Promise<void> {
		if (!this.config.webdavEnabled) {
			this.sendTo(obj.from, obj.command, { error: "WebDAV not enabled" }, obj.callback);
			return;
		}
		try {
			const { createClient: createWebdavClient } = await import("webdav");
			const client = createWebdavClient(this.config.webdavUrl, {
				username: this.config.webdavUser,
				password: this.config.webdavPassword,
			});
			const remotePath = this.config.webdavPath || "/";
			const list = await client.getDirectoryContents(remotePath, { signal: AbortSignal.timeout(30_000) });
			const arr = Array.isArray(list) ? list : (list as { data: { basename: string; type: string }[] }).data;
			const files = arr
				.filter((i: { basename: string; type: string }) => {
					const n = i.basename;
					return (
						i.type === "file" &&
						(n.startsWith("iobroker") || n.startsWith("javascript") || n.includes("_backupiobroker")) &&
						(n.endsWith(".tar.gz") || n.endsWith(".tar") || n.endsWith(".json") || n.endsWith(".jsonl"))
					);
				})
				.map((i: { basename: string }) => i.basename)
				.sort()
				.reverse();
			this.sendTo(obj.from, obj.command, { files, path: remotePath }, obj.callback);
		} catch (e) {
			this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
		}
	}

	private async handleParseWebdavFile(obj: ioBroker.Message): Promise<void> {
		if (!this.config.webdavEnabled) {
			this.sendTo(obj.from, obj.command, { error: "WebDAV not enabled" }, obj.callback);
			return;
		}
		const msg = obj.message as { filename: string };
		const filename = path.basename(msg.filename);
		try {
			const { createClient: createWebdavClient } = await import("webdav");
			const client = createWebdavClient(this.config.webdavUrl, {
				username: this.config.webdavUser,
				password: this.config.webdavPassword,
			});
			const remotePath = (this.config.webdavPath ? `${this.config.webdavPath}/` : "/") + filename;
			const buf = Buffer.from(
				(await client.getFileContents(remotePath, { signal: AbortSignal.timeout(30_000) })) as ArrayBuffer,
			);
			const scripts = await this.parseBuffer(buf, filename);
			this.sendTo(obj.from, obj.command, { scripts }, obj.callback);
		} catch (e) {
			this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
		}
	}

	// ─── Restore to ioBroker ─────────────────────────────────────────────────

	private async handleRestoreScript(obj: ioBroker.Message): Promise<void> {
		const msg = obj.message as {
			path: string;
			name: string;
			type: string;
			source: string;
			suffix: string;
			overwrite?: boolean;
			engine?: string;
			desc?: string;
			debug?: boolean;
			verbose?: boolean;
		};
		const suffix = msg.suffix ?? "";

		// Append suffix to the last path segment (same logic as scriptRecovery.js)
		// Sanitize each segment to prevent invalid object IDs from backup content
		const parts = msg.path.split(".").map((p: string) => sanitizeId(p));
		parts[parts.length - 1] = parts[parts.length - 1] + suffix;
		const newScriptPath = parts.join(".");
		const newId = `script.js.${newScriptPath}`;
		const newName = msg.name + suffix;

		let existing: ioBroker.Object | null | undefined;
		try {
			existing = await this.getForeignObjectAsync(newId);
		} catch {
			existing = null;
		}
		if (existing && !msg.overwrite) {
			this.sendTo(obj.from, obj.command, { exists: true, id: newId }, obj.callback);
			return;
		}

		const engineTypeMap: Record<string, string> = {
			TypeScript: "TypeScript/ts",
			Blockly: "Blockly",
			Rules: "Rules",
			FBD: "FBD",
			JS: "Javascript/js",
		};
		const engineType = engineTypeMap[msg.type] || "Javascript/js";
		const instances = await this.getJsInstances();
		const engine = msg.engine && instances.includes(msg.engine) ? msg.engine : instances[0] || "javascript.0";

		try {
			await this.ensureScriptFolders(newId);
			await this.setForeignObjectAsync(newId, {
				type: "script",
				common: {
					name: newName,
					engineType,
					engine: `system.adapter.${engine}`,
					source: msg.source || "",
					enabled: false,
					debug: !!msg.debug,
					verbose: !!msg.verbose,
					...(msg.desc ? { desc: msg.desc } : {}),
				} as unknown as ioBroker.ScriptCommon,
				native: {},
			});
			this.log.info(`Script restored: ${newId} (${engine})`);
			this.sendTo(obj.from, obj.command, { success: true, id: newId, engine }, obj.callback);
		} catch (e) {
			this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
		}
	}

	private async handleEnableScript(obj: ioBroker.Message): Promise<void> {
		const msg = obj.message as { id: string };
		try {
			await this.extendForeignObjectAsync(msg.id, { common: { enabled: true } as ioBroker.ScriptCommon });
			this.log.info(`Script enabled: ${msg.id}`);
			this.sendTo(obj.from, obj.command, { success: true }, obj.callback);
		} catch (e) {
			this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
		}
	}

	// ─── Compare / history ───────────────────────────────────────────────────

	private async getJsInstances(): Promise<string[]> {
		try {
			const res = await this.getObjectViewAsync("system", "instance", {
				startkey: "system.adapter.javascript.",
				endkey: "system.adapter.javascript.\u9999",
			});
			return res.rows
				.map(r => r.id.replace(/^system\.adapter\./, ""))
				.filter(id => /^javascript\.\d+$/.test(id))
				.sort((a, b) => Number(a.split(".")[1]) - Number(b.split(".")[1]));
		} catch {
			return [];
		}
	}

	/**
	 * Reads the script that currently exists in ioBroker under the path from the backup.
	 *
	 * @param scriptPath path of the script below script.js
	 */
	private async readCurrentScript(scriptPath: string): Promise<{ id: string; source: string } | null> {
		const candidates = [`script.js.${scriptPath}`];
		const sanitized = `script.js.${scriptPath
			.split(".")
			.map(p => sanitizeId(p))
			.join(".")}`;
		if (!candidates.includes(sanitized)) {
			candidates.push(sanitized);
		}
		for (const id of candidates) {
			try {
				const o = await this.getForeignObjectAsync(id);
				if (o && o.type === "script") {
					const src = (o.common as unknown as Record<string, unknown>).source;
					return { id, source: typeof src === "string" ? src : "" };
				}
			} catch {
				// try next candidate
			}
		}
		return null;
	}

	private async handleGetCurrentScript(obj: ioBroker.Message): Promise<void> {
		const msg = obj.message as { path: string };
		const current = await this.readCurrentScript(String(msg.path || ""));
		if (!current) {
			this.sendTo(obj.from, obj.command, { exists: false }, obj.callback);
			return;
		}
		this.sendTo(obj.from, obj.command, { exists: true, id: current.id, source: current.source }, obj.callback);
	}

	/**
	 * Parses one backup file from the local backup directory.
	 *
	 * @param filepath absolute path of the backup file
	 */
	private async parseLocalBackup(filepath: string): Promise<ScriptEntry[]> {
		const buf = await fs.readFile(filepath);
		return this.parseBuffer(buf, path.basename(filepath));
	}

	private async handleScriptHistory(obj: ioBroker.Message): Promise<void> {
		if (this.config.localEnabled === false) {
			this.sendTo(obj.from, obj.command, { error: "Local source not enabled" }, obj.callback);
			return;
		}
		const scriptPath = String((obj.message as { path: string }).path || "");
		const backupPath = this.config.backupPath || "/opt/iobroker/backups";
		let files: string[];
		try {
			files = await this.listLocalBackups(backupPath);
		} catch (e) {
			this.sendTo(obj.from, obj.command, { error: (e as Error).message }, obj.callback);
			return;
		}

		const entries: { file: string; mtime: number; hash: string | null }[] = [];
		const seen = new Set<string>();
		for (const file of files) {
			const filepath = path.join(backupPath, file);
			seen.add(file);
			try {
				const st = await fs.stat(filepath);
				let cached = this.historyCache.get(file);
				if (!cached || cached.mtimeMs !== st.mtimeMs || cached.size !== st.size) {
					const scripts = await this.parseLocalBackup(filepath);
					cached = {
						mtimeMs: st.mtimeMs,
						size: st.size,
						hashes: new Map(scripts.map(s => [s.path, hashSource(s.source)])),
					};
					this.historyCache.set(file, cached);
				}
				entries.push({ file, mtime: st.mtimeMs, hash: cached.hashes.get(scriptPath) ?? null });
			} catch (e) {
				this.log.debug(`History: cannot read ${file}: ${(e as Error).message}`);
			}
		}
		// forget backups that were deleted meanwhile
		for (const k of [...this.historyCache.keys()]) {
			if (!seen.has(k)) {
				this.historyCache.delete(k);
			}
		}

		const current = await this.readCurrentScript(scriptPath);
		this.sendTo(
			obj.from,
			obj.command,
			{
				entries: entries.sort((a, b) => b.mtime - a.mtime),
				currentHash: current ? hashSource(current.source) : null,
				total: files.length,
			},
			obj.callback,
		);
	}

	private async handleGetScriptFromBackup(obj: ioBroker.Message): Promise<void> {
		if (this.config.localEnabled === false) {
			this.sendTo(obj.from, obj.command, { error: "Local source not enabled" }, obj.callback);
			return;
		}
		const msg = obj.message as { filename: string; path: string };
		const backupPath = this.config.backupPath || "/opt/iobroker/backups";
		const scripts = await this.parseLocalBackup(path.join(backupPath, path.basename(String(msg.filename))));
		const script = scripts.find(s => s.path === msg.path);
		this.sendTo(obj.from, obj.command, script ? { script } : { error: "Script not found in backup" }, obj.callback);
	}

	private async ensureScriptFolders(scriptId: string): Promise<void> {
		// scriptId = "script.js.folderA.folderB.scriptName"
		// Create folder objects for each intermediate path segment
		const parts = scriptId.split(".").map(p => sanitizeId(p));
		for (let i = 2; i < parts.length - 1; i++) {
			const folderId = parts.slice(0, i + 1).join(".");
			try {
				const existing = await this.getForeignObjectAsync(folderId);
				if (!existing) {
					await this.setForeignObjectAsync(folderId, {
						type: "folder",
						common: { name: parts[i] },
						native: {},
					});
				}
			} catch {
				// ignore individual folder creation errors
			}
		}
	}
}

if (require.main !== module) {
	module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new ScriptRestore(options);
} else {
	(() => new ScriptRestore())();
}
