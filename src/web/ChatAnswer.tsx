// Shared by the web app and the VS Code panel (Milestone 17): no other imports, so the panel bundle stays small.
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
