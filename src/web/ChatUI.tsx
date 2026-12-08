import { useEffect, useRef, type ReactNode } from "react";

const paths = {
  newChat: "M13 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-7 M11 14l1-4 7-7 3 3-7 7-4 1z",
  panel: "M4 4h16v16H4z M9 4v16",
  paperclip: "M7 13l7-7a3 3 0 0 1 4 4l-9 9a5 5 0 0 1-7-7l10-10 M6 14l8-8",
  folder: "M3 7V5h6l2 2h10v12H3z",
  arrow: "M12 19V5 M6 11l6-6 6 6",
  chart: "M4 4v16h16 M8 16v-4m5 4V7m5 9v-6",
  settings: "M3 7h8m4 0h6 M3 17h3m4 0h11 M13 4v6 M8 14v6",
  close: "M6 6l12 12 M18 6L6 18",
  down: "m7 10 5 5 5-5",
  code: "m8 7-5 5 5 5m8-10 5 5-5 5m-3-13-2 16",
  play: "m8 5 11 7-11 7z",
  chat: "M20 14a3 3 0 0 1-3 3H9l-5 4V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2z",
  search: "M16 16l5 5 M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0z",
  terminal: "m4 7 5 5-5 5m8 0h7",
  trash: "M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13 M10 11v6 M14 11v6",
  download: "M12 4v11 M7 10l5 5 5-5 M5 20h14",
  upload: "M12 15V4 M7 9l5-5 5 5 M5 20h14",
} as const;

export function Icon({ name }: { name: keyof typeof paths }) {
  return <svg className="icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}

const monogramUrl = new URL("./assets/ajs-monogram.webp", import.meta.url).href;

export function Mark({ label = "" }: { label?: string }) {
  return <img className="ajs-mark" src={monogramUrl} alt={label} width="36" height="36" />;
}

/** Keep provider text escaped while making code in a reply readable. */
export function ChatAnswer({ text }: { text: string }) {
  return <>{text.split(/(^```[^\n]*\n[\s\S]*?(?:^```[ \t]*(?=\n|$)|(?![\s\S])))/gm).map((part, i) => {
    if (part.startsWith("```")) {
      const code = part.slice(part.indexOf("\n") + 1).replace(/\n```[ \t]*$/, "");
      return <pre key={i}><code>{code}</code></pre>;
    }
    return <span key={i}>{part.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/g).map((s, n) => {
      if (s.startsWith("`") && s.endsWith("`")) return <code key={n}>{s.slice(1, -1)}</code>;
      if (s.startsWith("**") && s.endsWith("**")) return <strong key={n}>{s.slice(2, -2)}</strong>;
      return s;
    })}</span>;
  })}</>;
}

export function Composer({ value, onChange, send, disabled, children, followUp = false, placeholder, onStop }: {
  value: string; onChange: (s: string) => void; send: () => void; disabled: boolean; children?: ReactNode; followUp?: boolean; placeholder?: string;
  /** While a reply is being worked on: the X button stops that whole reply. */
  onStop?: () => void;
}) {
  const label = followUp ? "Ask a follow-up" : "Message AJS";
  return <form className="composer" onSubmit={e => { e.preventDefault(); if (!disabled) send(); }}>
    <textarea aria-label={label} placeholder={placeholder ?? (followUp ? "Ask a follow-up…" : "Ask about your code, or describe a change…")} rows={2}
      value={value} onChange={e => onChange(e.target.value)} onKeyDown={e => {
        if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
          e.preventDefault();
          if (!disabled && !e.repeat) send();
        }
      }} />
    <div className="composer-tools">{children}{onStop && <button type="button" className="stop" aria-label="Stop the current reply" title="Stop the current reply" onClick={onStop}><Icon name="close" /></button>}<button type="submit" aria-label="Send message" title="Send message" className="send" disabled={disabled}><Icon name="arrow" /></button></div>
  </form>;
}

import { restricted } from "./hostedAccount";

export type SettingsTab = "Project & model" | "Models & routing" | "Memory" | "Permissions" | "Connections & billing";
export function SettingsDialog({ tab, onTab, close, children }: { tab: SettingsTab; onTab: (t: SettingsTab) => void; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog className="settings-dialog" aria-labelledby="settings-title" ref={ref} onCancel={close} onClick={e => { if (e.target === ref.current) close(); }}>
    <div className="dialog-inner"><div className="dialog-head"><h2 id="settings-title">Settings</h2><button className="icon-button" aria-label="Close settings" onClick={close}><Icon name="close" /></button></div>
    <nav className="tabs" aria-label="Settings sections">{(["Project & model", "Models & routing", "Memory", "Permissions", "Connections & billing"] as const).filter(t => !restricted || (t !== "Connections & billing" && t !== "Models & routing")).map(t => <button key={t} aria-pressed={tab === t} onClick={() => onTab(t)}>{t}</button>)}</nav>
    <div className="settings-content" key={tab}>{children}</div></div>
  </dialog>;
}
