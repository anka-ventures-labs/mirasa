/** Which leads this browser has opened. Ids only, kept on the device, never sent. */
const KEY = "mirasa.leads.seen";

export function readSeenLeads(): string[] {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

export function markLeadSeen(id: string): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify([id, ...readSeenLeads().filter((v) => v !== id)].slice(0, 200)));
  } catch {
    /* storage blocked: the lead simply stays in the task list */
  }
}
