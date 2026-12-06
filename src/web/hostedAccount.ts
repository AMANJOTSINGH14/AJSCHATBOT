declare global {
  interface Window { runbackAccount?: { id: string; email: string; role?: "admin" | "user"; preferences: Record<string, unknown> } }
}
export const account = typeof window === "undefined" ? undefined : window.runbackAccount;

export function signedOut() {
  // Drop the whole React tree and all pending UI state immediately, including in back/forward cache.
  document.getElementById("root")?.replaceChildren();
  location.replace("/");
}

if (account) {
  window.addEventListener("pageshow", event => { if (event.persisted) signedOut(); });
  const owner = account.id;
  window.addEventListener("storage", event => {
    if (event.key === "runback.logout") {
      sessionStorage.removeItem("ajs.pendingImport." + owner);
      signedOut();
    }
  });
}

export async function logout() {
  if (!account) return;
  const response = await fetch("/account/logout", { method: "POST", headers: { "X-Runback-Account": account.id } });
  if (!response.ok && response.status !== 401 && response.status !== 409) throw new Error("Sign out failed. Please retry.");
  sessionStorage.removeItem("ajs.pendingImport." + account.id);
  try { localStorage.setItem("runback.logout", String(Date.now())); } finally { signedOut(); }
}

/** Signed-in people other than the admin. For now they see the SAME screens as the admin (the server enforces what they may do). */
export const restricted = false;
