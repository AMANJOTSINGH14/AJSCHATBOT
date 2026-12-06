import { attachmentTypes, MAX_ATTACHMENT_BYTES, supportsAttachments, type Attachment, type AttachmentType } from "../core/attachments";
import type { Db } from "./db";

export function validateAttachment(input: unknown, secrets: string[] = []): Attachment | undefined {
  if (input === undefined || input === null) return;
  if (typeof input !== "object") throw new Error("Invalid attachment.");
  const { name, mimeType, data } = input as Partial<Attachment>;
  if (typeof name !== "string" || !name.trim() || name.length > 255 || /[\\/\x00-\x1f]/.test(name)) throw new Error("Invalid attachment filename.");
  if (!attachmentTypes.includes(mimeType as AttachmentType)) throw new Error("Choose a PNG, JPEG, WebP, or PDF file.");
  if (typeof data !== "string" || !data.length || data.length > 4 * Math.ceil(MAX_ATTACHMENT_BYTES / 3)) throw new Error("Choose a nonempty attachment up to 4 MiB.");
  const bytes = Buffer.from(data, "base64");
  if (!bytes.length || bytes.length > MAX_ATTACHMENT_BYTES || bytes.toString("base64") !== data) throw new Error("Invalid attachment data or size.");
  const matches = mimeType === "application/pdf" ? bytes.subarray(0, 5).toString() === "%PDF-"
    : mimeType === "image/jpeg" ? bytes.subarray(0, 3).toString("hex") === "ffd8ff"
    : mimeType === "image/png" ? bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
    : bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP";
  if (!matches) throw new Error("The file contents do not match the selected image or PDF type.");
  if (secrets.some(secret => secret && (bytes.includes(Buffer.from(secret)) || name.includes(secret)))) {
    throw new Error("This attachment contains a configured credential. Remove it before sending.");
  }
  return { name: name.trim(), mimeType: mimeType!, size: bytes.length, data };
}

export function requireAttachmentSupport(provider: string | undefined): void {
  if (!supportsAttachments(provider)) throw new Error("This model accepts text only. Choose an image/PDF-capable model or remove the attachment.");
}

type Owner = "run_id" | "queue_id";
export function saveAttachment(db: Db, owner: Owner, id: string | number, file: Attachment): void {
  db.prepare(`INSERT INTO attachments (${owner}, name, mime_type, bytes) VALUES (?, ?, ?, ?)`).run(id, file.name, file.mimeType, Buffer.from(file.data, "base64"));
}
export function loadAttachment(db: Db, owner: Owner, id: string | number): Attachment | undefined {
  const row = db.prepare(`SELECT name, mime_type, bytes FROM attachments WHERE ${owner}=?`).get(id) as { name: string; mime_type: AttachmentType; bytes: Buffer } | undefined;
  if (row) return { name: row.name, mimeType: row.mime_type, size: row.bytes.length, data: row.bytes.toString("base64") };
}
