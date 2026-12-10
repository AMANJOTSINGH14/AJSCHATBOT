// Milestone 22: the Code space's pure parts (addresses, the status shape, the list's grouping),
// kept apart from the React components so they can be tested without a browser.

export type Space = "chat" | "code";

export function spaceFromPath(pathname = location.pathname): Space {
  return /^\/code(\/|$)/.test(pathname) ? "code" : "chat";
}

/** The address of a space (a chat's id stays in the #hash, as before). */
export function spacePath(space: Space): string {
  return space === "code" ? "/code" : "/";
}

export interface CodeFolder {
  folder: string;
  name: string;
  chats: number;
  latestAt: string | null;
  vscode: { open: boolean; lastSeenMsAgo: number | null };
}
export interface CodeStatus {
  runback: { online: boolean; lastSeenMsAgo: number | null };
  folders: CodeFolder[];
}

interface ListedChat { id: string; title: string; status: string; branch_label?: string; editor_folder?: string | null }

/** The Code list: projects first, then VS Code chats grouped by folder (open folders first). */
export function groupCodeChats<T extends ListedChat>(chats: T[], status: CodeStatus | null): Array<{ key: string; label: string; folder?: CodeFolder; chats: T[] }> {
  const projects = chats.filter((c) => !c.editor_folder);
  const byFolder = new Map<string, T[]>();
  for (const c of chats) {
    if (!c.editor_folder) continue;
    const k = c.editor_folder.toLowerCase();
    byFolder.set(k, [...(byFolder.get(k) ?? []), c]);
  }
  const folders = status?.folders ?? [];
  const order = [...folders.map((f) => f.folder.toLowerCase()), ...[...byFolder.keys()].filter((k) => !folders.some((f) => f.folder.toLowerCase() === k))];
  const groups: Array<{ key: string; label: string; folder?: CodeFolder; chats: T[] }> = [];
  if (projects.length) groups.push({ key: "projects", label: "Projects", chats: projects });
  for (const k of order) {
    const list = byFolder.get(k) ?? [];
    const folder = folders.find((f) => f.folder.toLowerCase() === k);
    if (!list.length && !folder?.vscode.open) continue;
    const name = folder?.name ?? list[0]?.editor_folder?.split(/[\\/]/).filter(Boolean).pop() ?? k;
    groups.push({ key: k, label: name, folder, chats: list });
  }
  return groups;
}
