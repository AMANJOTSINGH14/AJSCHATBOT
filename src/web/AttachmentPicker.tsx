import { useRef } from "react";
import { attachmentTypes, MAX_ATTACHMENT_BYTES, supportsAttachments, type AttachmentType } from "../core/attachments";
import { Icon } from "./ChatUI";

export type DraftAttachment = File | { fromTurn: string; name: string; type: string };

export function attachmentPrompt(text: string, file: DraftAttachment | null): string {
  return text.trim() || (file ? (file.type === "application/pdf" ? "Summarize this PDF." : "Describe this image.") : "");
}

export async function encodeAttachment(file: DraftAttachment | null) {
  if (!file) return undefined;
  if ("fromTurn" in file) return { fromTurn: file.fromTurn };
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(new Error("Could not read this file. Choose it again."));
    reader.readAsDataURL(file);
  });
  return { name: file.name, mimeType: file.type, data };
}

export function AttachmentPicker({ file, provider, anyModel, sending, onChange, onError }: {
  /** anyModel: Auto will pick a model that accepts the file. */
  file: DraftAttachment | null; provider?: string; anyModel?: boolean; sending: boolean; onChange: (file: File | null) => void; onError: (message: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const supported = anyModel || supportsAttachments(provider);
  return <>
    <input ref={input} type="file" hidden accept={attachmentTypes.join(",")} aria-label="Choose an image or PDF" onChange={e => {
      const selected = e.target.files?.[0];
      e.target.value = "";
      if (!selected) return;
      if (!attachmentTypes.includes(selected.type as AttachmentType) || !selected.size || selected.size > MAX_ATTACHMENT_BYTES) {
        onError("Choose a PNG, JPEG, WebP, or PDF up to 4 MiB.");
        return;
      }
      onError("");
      onChange(selected);
    }} />
    {file ? <button type="button" className="tool-chip attachment-chip" disabled={sending} onClick={() => onChange(null)} title={`Remove ${file.name}`} aria-label={`Remove ${file.name}`}>
      <span>{file.name}</span><Icon name="close" />
    </button> : <button type="button" className="tool-chip" disabled={sending} onClick={() => supported ? input.current?.click() : onError("Choose an image/PDF-capable model to attach a file. The current model accepts text only.")} title="Attach a PNG, JPEG, WebP, or PDF up to 4 MiB">
      <Icon name="paperclip" /><span>Attach file</span>
    </button>}
    {file && !supported && <small role="status">Choose an image/PDF-capable model or remove the file.</small>}
  </>;
}
