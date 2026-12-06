// The drag payload of a row dragged out of the Attachments view: the note id and the attachment name as JSON under a
// custom type. The editor drop reads it; nothing outside the app does (a drag of a file out of the browser is a
// different thing and carries "Files").
export const ATTACHMENT_MIME = "application/x-postapad-attachment";

export interface AttachmentRef {
  readonly noteId: string;
  readonly name: string;
}

/** The drag carries a stored attachment. */
export const hasAttachmentDrag = (e: DragEvent): boolean =>
  !!e.dataTransfer?.types.includes(ATTACHMENT_MIME);

export const encodeAttachmentRef = (ref: AttachmentRef): string => JSON.stringify(ref);

/** The attachment a drag payload names, or null when it is not one. */
export function decodeAttachmentRef(raw: string | undefined): AttachmentRef | null {
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (typeof v !== "object" || v === null) return null;
    const { noteId, name } = v as Record<string, unknown>;
    return typeof noteId === "string" && typeof name === "string" ? { noteId, name } : null;
  } catch {
    return null;
  }
}
