export const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;
export const attachmentTypes = ["image/png", "image/jpeg", "image/webp", "application/pdf"] as const;
export type AttachmentType = typeof attachmentTypes[number];
export interface AttachmentInfo { name: string; mimeType: AttachmentType; size: number }
export interface Attachment extends AttachmentInfo { data: string }

export function supportsAttachments(provider?: string): boolean {
  return provider === "gemini" || provider === "openai" || provider === "anthropic";
}

// Media usage depends on resolution and PDF page content. This is a planning estimate.
export function attachmentTokens(file?: AttachmentInfo): number {
  if (!file) return 0;
  return file.mimeType === "application/pdf" ? 4096 + Math.ceil(file.size / 32) : 4096;
}
