export type DocumentRole = "OWNER" | "EDITOR" | "VIEWER" | "PUBLIC" | "NONE";

export interface DocumentAccess {
  ownerId: string;
  isPublic: boolean;
  collaborators?: {
    userId: string;
    role: "EDITOR" | "VIEWER";
  }[];
}

export function getDocumentRole(
  userId: string | null | undefined,
  document: DocumentAccess
): DocumentRole {
  // Unauthenticated visitors can only access public documents.
  if (!userId) {
    return document.isPublic ? "PUBLIC" : "NONE";
  }

  // Document owner has complete permissions.
  if (document.ownerId === userId) {
    return "OWNER";
  }

  // Check whether the user is a collaborator.
  const collaborator = document.collaborators?.find(
    (item) => item.userId === userId
  );

  if (collaborator) {
    return collaborator.role;
  }

  // Public documents are accessible in read-only mode.
  if (document.isPublic) {
    return "PUBLIC";
  }

  return "NONE";
}

export function canViewDocument(
  userId: string | null | undefined,
  document: DocumentAccess
): boolean {
  return getDocumentRole(userId, document) !== "NONE";
}

export function canEditDocument(
  userId: string | null | undefined,
  document: DocumentAccess
): boolean {
  const role = getDocumentRole(userId, document);

  return role === "OWNER" || role === "EDITOR";
}

export function canManageDocument(
  userId: string | null | undefined,
  document: DocumentAccess
): boolean {
  return getDocumentRole(userId, document) === "OWNER";
}
