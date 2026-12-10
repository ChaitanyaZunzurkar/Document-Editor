import { Server, Socket } from "socket.io";
import { Server as HttpServer } from "http";
import { decode } from "next-auth/jwt";
import * as Y from "yjs";

// @ts-ignore - Bypassing strict rootDir check for shared Prisma client
import { prisma } from "../../src/lib/prisma";

type DocumentRole = "OWNER" | "EDITOR" | "VIEWER" | "PUBLIC";

interface PresenceUser {
    id: string;
    dbUserId: string;
    color: string;
    name: string;
    role: DocumentRole;
}

interface DocumentMargins {
    left: number;
    right: number;
}

const generateRandomColor = (): string => {
    const hue = Math.floor(Math.random() * 360);
    return `hsl(${hue}, 80%, 45%)`;
};

export const setupSocket = (httpServer: HttpServer) => {
    // In-memory collaboration state.
    const documentVersions = new Map<string, number>();
    const roomUser = new Map<string, PresenceUser[]>();
    const documentSteps = new Map<string, any[]>();
    const documentMargins = new Map<string, DocumentMargins>();

    // Yjs document instances, one per document.
    const yDocuments = new Map<string, Y.Doc>();

    // Prevent multiple simultaneous database loads for the same document.
    const yDocumentLoading = new Map<string, Promise<Y.Doc>>();

    // Debounced database persistence timers.
    const yPersistenceTimers = new Map<
        string,
        ReturnType<typeof setTimeout>
    >();

    const legacyDocumentContent = new Map<string, string | null>();

    // Ensures only one client initializes a legacy document.
    interface YjsInitializationClaim {
        socketId: string;
        timeout: ReturnType<typeof setTimeout>;
    }

    const yjsInitializationClaims = new Map<
        string,
        YjsInitializationClaim
    >();

    const getYDocument = async (
        documentId: string
    ): Promise<Y.Doc> => {
        const existing = yDocuments.get(documentId);

        if (existing) {
            return existing;
        }

        const loading = yDocumentLoading.get(documentId);

        if (loading) {
            return loading;
        }

        const loadPromise = (async () => {
            const document = await prisma.document.findUnique({
                where: { id: documentId },
                select: {
                    yjsState: true,
                    content: true,
                },
            });

            if (!document) {
                throw new Error("Document not found");
            }

            const ydoc = new Y.Doc();

            // Preserve legacy HTML for one-time Yjs initialization.
            if (!document.yjsState) {
                legacyDocumentContent.set(
                    documentId,
                    document.content
                        ? Buffer.from(document.content).toString("utf-8")
                        : null
                );
            }

            // Restore the persisted Yjs state.
            if (document.yjsState) {
                Y.applyUpdate(
                    ydoc,
                    new Uint8Array(document.yjsState)
                );
            }

            ydoc.on("update", () => {
                scheduleYjsPersistence(documentId, ydoc);
            });

            yDocuments.set(documentId, ydoc);

            return ydoc;
        })();

        yDocumentLoading.set(documentId, loadPromise);

        try {
            return await loadPromise;
        } finally {
            yDocumentLoading.delete(documentId);
        }
    };

    const scheduleYjsPersistence = (
        documentId: string,
        ydoc: Y.Doc
    ) => {
        const existingTimer =
            yPersistenceTimers.get(documentId);

        if (existingTimer) {
            clearTimeout(existingTimer);
        }

        const timer = setTimeout(async () => {
            yPersistenceTimers.delete(documentId);

            try {
                const state = Buffer.from(
                    Y.encodeStateAsUpdate(ydoc)
                );

                await prisma.document.update({
                    where: { id: documentId },
                    data: {
                        yjsState: state,
                    },
                });

                console.log(
                    `Yjs state persisted: ${documentId}`
                );
            } catch (error) {
                console.error(
                    `Yjs persistence failed: ${documentId}`,
                    error
                );
            }
        }, 500);

        yPersistenceTimers.set(documentId, timer);
    };

    const toYjsUpdate = (
        data: unknown
    ): Uint8Array | null => {
        if (data instanceof Uint8Array) {
            return new Uint8Array(data);
        }

        if (data instanceof ArrayBuffer) {
            return new Uint8Array(data);
        }

        return null;
    };

    const io = new Server(httpServer, {
        cors: {
            origin:
                process.env.FRONTEND_URL ||
                "https://document-editor-nine.vercel.app",
            methods: ["GET", "POST"],
            credentials: true,
        },
        pingTimeout: 60000,
        pingInterval: 25000,
        maxHttpBufferSize: 12 * 1024 * 1024,
    });

    const releaseYjsInitializationClaim = (
        documentId: string,
        socketId: string,
        notify = true
    ) => {
        const claim = yjsInitializationClaims.get(documentId);

        if (!claim || claim.socketId !== socketId) {
            return;
        }

        clearTimeout(claim.timeout);
        yjsInitializationClaims.delete(documentId);

        if (notify) {
            io.to(documentId).emit(
                "yjs-initialization-released",
                documentId
            );
        }
    };

    // --------------------------------------------------
    // 1. SOCKET AUTHENTICATION
    // --------------------------------------------------

    io.use(async (socket, next) => {
        try {
            const token = socket.handshake.auth?.token;
            const secret = process.env.SOCKET_TOKEN_SECRET;

            if (typeof token !== "string" || !secret) {
                return next(new Error("Authentication required"));
            }

            const payload = await decode({
                token,
                secret,
                salt: "document-editor-socket",
            });

            if (
                !payload ||
                typeof payload.sub !== "string" ||
                payload.purpose !== "socket" ||
                payload.iss !== "document-editor-web" ||
                payload.aud !== "document-editor-socket"
            ) {
                return next(new Error("Invalid authentication token"));
            }

            // Identity is taken exclusively from the verified token.
            socket.data.userId = payload.sub;
            socket.data.userName =
                typeof payload.name === "string"
                    ? payload.name
                    : "Anonymous";

            next();
        } catch (error) {
            console.error("Socket authentication failed:", error);
            next(new Error("Authentication failed"));
        }
    });

    // --------------------------------------------------
    // 2. DATABASE-BACKED DOCUMENT AUTHORIZATION
    // --------------------------------------------------

    const getDocumentRole = async (
        documentId: string,
        userId: string
    ): Promise<DocumentRole | null> => {
        const document = await prisma.document.findUnique({
            where: { id: documentId },
            select: {
                ownerId: true,
                isPublic: true,
                collaborators: {
                    where: { userId },
                    select: { role: true },
                },
            },
        });

        if (!document) {
            return null;
        }

        if (document.ownerId === userId) {
            return "OWNER";
        }

        const collaborator = document.collaborators[0];

        if (collaborator) {
            return collaborator.role === "EDITOR"
                ? "EDITOR"
                : "VIEWER";
        }

        if (document.isPublic) {
            return "PUBLIC";
        }

        return null;
    };

    const canEdit = (role: DocumentRole): boolean => {
        return role === "OWNER" || role === "EDITOR";
    };

    // --------------------------------------------------
    // 3. PRESENCE CLEANUP
    // --------------------------------------------------

    const removePresence = (
        socket: Socket,
        documentId: string
    ) => {
        const users = roomUser.get(documentId) || [];

        const updatedUsers = users.filter(
            (user) => user.id !== socket.id
        );

        if (updatedUsers.length === 0) {
            roomUser.delete(documentId);
        } else {
            roomUser.set(documentId, updatedUsers);
        }

        io.to(documentId).emit(
            "presence-update",
            updatedUsers
        );
    };

    const removeFromDocument = async (
        socket: Socket,
        documentId: string
    ) => {
        await socket.leave(documentId);

        const joinedDocuments: Set<string> =
            socket.data.joinedDocuments || new Set();

        joinedDocuments.delete(documentId);
        socket.data.joinedDocuments = joinedDocuments;

        removePresence(socket, documentId);
    };

    // --------------------------------------------------
    // 4. RECHECK ACCESS BEFORE EVERY DOCUMENT OPERATION
    // --------------------------------------------------

    const authorizeDocument = async (
        socket: Socket,
        documentId: string,
        requireEdit = false
    ): Promise<DocumentRole | null> => {
        if (
            typeof documentId !== "string" ||
            !documentId.trim() ||
            !socket.rooms.has(documentId)
        ) {
            return null;
        }

        const userId = socket.data.userId;

        if (typeof userId !== "string") {
            return null;
        }

        const role = await getDocumentRole(documentId, userId);

        if (!role) {
            socket.emit(
                "access-denied",
                "Your access to this document has been revoked."
            );

            await removeFromDocument(socket, documentId);
            return null;
        }

        if (requireEdit && !canEdit(role)) {
            socket.emit(
                "access-denied",
                "You do not have editing permission."
            );

            return null;
        }

        return role;
    };

    // --------------------------------------------------
    // 5. CONNECTION
    // --------------------------------------------------

    io.on("connection", (socket) => {
        console.log(
            `Authenticated connection: ${socket.id}`
        );

        socket.data.joinedDocuments = new Set<string>();

        // --------------------------------------------------
        // JOIN DOCUMENT
        // --------------------------------------------------

        socket.on(
            "join-document",
            async (
                documentId: string,
                callback?: (result: { ok: boolean; message?: string }) => void
            ) => {
                try {
                    const userId = socket.data.userId;
                    const userName =
                        socket.data.userName || "Anonymous";

                    if (
                        typeof documentId !== "string" ||
                        !documentId.trim() ||
                        typeof userId !== "string"
                    ) {
                        socket.emit(
                            "access-denied",
                            "Invalid document access."
                        );

                        callback?.({
                            ok: false,
                            message: "Invalid document access."
                        });
                        
                        return;
                    }

                    const role = await getDocumentRole(
                        documentId,
                        userId
                    );

                    if (!role) {
                        socket.emit(
                            "access-denied",
                            "You do not have permission to view this document."
                        );

                        callback?.({
                            ok: false,
                            message: "You do not have permission."
                        });
                        return;
                    }

                    // Avoid duplicate presence entries.
                    const joinedDocuments: Set<string> =
                        socket.data.joinedDocuments;

                    if (joinedDocuments.has(documentId)) {
                        callback?.({ ok: true });
                        return;
                    }

                    await socket.join(documentId);
                    joinedDocuments.add(documentId);

                    const user: PresenceUser = {
                        id: socket.id,
                        dbUserId: userId,
                        color: generateRandomColor(),
                        name: userName,
                        role,
                    };

                    const users = roomUser.get(documentId) || [];

                    users.push(user);
                    roomUser.set(documentId, users);

                    io.to(documentId).emit("presence-update", users);
                    console.log(`${userName} joined ${documentId} as ${role}`);

                    socket.emit("document-joined", documentId);

                    callback?.({ ok: true });
                } catch (error) {
                    console.error(
                        "Error joining document:",
                        error
                    );

                    socket.emit(
                        "access-denied",
                        "Server error verifying document access."
                    );

                    callback?.({
                        ok: false,
                        message: "Server error verifying document access."
                    });
                }
            });

        // --------------------------------------------------
        // SEND DOCUMENT CHANGES
        // OWNER / EDITOR ONLY
        // --------------------------------------------------

        socket.on(
            "send-changes",
            async (documentId: string, data: unknown) => {
                try {
                    const role = await authorizeDocument(
                        socket,
                        documentId,
                        true
                    );

                    if (!role) {
                        return;
                    }

                    if (
                        !Array.isArray(data) ||
                        data.length === 0 ||
                        data.length > 100
                    ) {
                        return;
                    }

                    // Only accept JSON-like ProseMirror step objects.
                    if (
                        data.some(
                            (step) =>
                                !step ||
                                typeof step !== "object" ||
                                Array.isArray(step)
                        )
                    ) {
                        return;
                    }

                    const serialized = JSON.stringify(data);

                    if (serialized.length > 500_000) {
                        return;
                    }

                    let version =
                        documentVersions.get(documentId) || 0;

                    version++;

                    documentVersions.set(documentId, version);

                    const history =
                        documentSteps.get(documentId) || [];

                    history.push(...data);
                    documentSteps.set(documentId, history);

                    socket.to(documentId).emit(
                        "receive-changes",
                        data,
                        version
                    );

                    console.log(
                        `Room: ${documentId} | Version: ${version}`
                    );
                } catch (error) {
                    console.error(
                        "Error processing document changes:",
                        error
                    );
                }
            }
        );

        // --------------------------------------------------
        // REQUEST DOCUMENT HISTORY
        // ALL AUTHORIZED USERS
        // --------------------------------------------------

        socket.on(
            "request-document",
            async (documentId: string) => {
                try {
                    const role = await authorizeDocument(
                        socket,
                        documentId
                    );

                    if (!role) {
                        return;
                    }

                    const history =
                        documentSteps.get(documentId) || [];

                    socket.emit("load-document", history);

                    const currentMargins =
                        documentMargins.get(documentId);

                    if (currentMargins) {
                        socket.emit(
                            "receive-ruler",
                            currentMargins
                        );
                    }
                } catch (error) {
                    console.error(
                        "Error loading document history:",
                        error
                    );
                }
            }
        );

        // --------------------------------------------------
        // LIVE CURSOR MOVEMENT
        // ALL AUTHORIZED USERS
        // --------------------------------------------------

        socket.on(
            "cursor-move",
            async (
                documentId: string,
                cursorData: unknown
            ) => {
                try {
                    const role = await authorizeDocument(
                        socket,
                        documentId
                    );

                    if (
                        !role ||
                        !cursorData ||
                        typeof cursorData !== "object" ||
                        Array.isArray(cursorData)
                    ) {
                        return;
                    }

                    const user = (
                        roomUser.get(documentId) || []
                    ).find((item) => item.id === socket.id);

                    if (!user) {
                        return;
                    }

                    // Override identity fields to prevent impersonation.
                    const safeCursorData = {
                        ...(cursorData as Record<string, unknown>),
                        userId: socket.data.userId,
                        userName: socket.data.userName,
                        name: socket.data.userName,
                        color: user.color,
                        socketId: socket.id,
                    };

                    socket.to(documentId).emit(
                        "receive-cursor",
                        safeCursorData
                    );
                } catch (error) {
                    console.error(
                        "Error relaying cursor:",
                        error
                    );
                }
            }
        );

        // --------------------------------------------------
        // RULER MOVEMENT
        // OWNER / EDITOR ONLY
        // --------------------------------------------------

        socket.on(
            "ruler-move",
            async (
                documentId: string,
                margins: DocumentMargins
            ) => {
                try {
                    const role = await authorizeDocument(
                        socket,
                        documentId,
                        true
                    );

                    if (
                        !role ||
                        !margins ||
                        !Number.isFinite(margins.left) ||
                        !Number.isFinite(margins.right) ||
                        margins.left < 0 ||
                        margins.right < 0 ||
                        margins.left > 10000 ||
                        margins.right > 10000
                    ) {
                        return;
                    }

                    documentMargins.set(documentId, margins);

                    socket.to(documentId).emit(
                        "receive-ruler",
                        margins
                    );
                } catch (error) {
                    console.error(
                        "Error updating ruler:",
                        error
                    );
                }
            }
        );

        // --------------------------------------------------
        // SAVE DOCUMENT SNAPSHOT
        // OWNER / EDITOR ONLY
        // --------------------------------------------------

        socket.on(
            "save-document",
            async (
                documentId: string,
                content: string
            ) => {
                try {
                    const role = await authorizeDocument(
                        socket,
                        documentId,
                        true
                    );

                    if (
                        !role ||
                        typeof content !== "string" ||
                        Buffer.byteLength(content, "utf-8") >
                            10 * 1024 * 1024
                    ) {
                        return;
                    }

                    await prisma.document.update({
                        where: {
                            id: documentId,
                        },
                        data: {
                            content: Buffer.from(
                                content,
                                "utf-8"
                            ),
                        },
                    });

                    console.log(
                        `Successfully saved snapshot for ${documentId}`
                    );
                } catch (error) {
                    console.error(
                        "Failed to save document:",
                        error
                    );
                }
            }
        );

        // --------------------------------------------------
        // DISCONNECT
        // --------------------------------------------------

        socket.on("disconnect", () => {
            console.log(
                `Disconnected: ${socket.id}`
            );

            const joinedDocuments: Set<string> =
                socket.data.joinedDocuments || new Set();

            for (const documentId of joinedDocuments) {
                removePresence(socket, documentId);

                releaseYjsInitializationClaim(
                    documentId,
                    socket.id
                );
            }

            joinedDocuments.clear();
        });

        // --------------------------------------------------
        // REQUEST INITIAL YJS STATE
        // ALL AUTHORIZED USERS
        // --------------------------------------------------

        socket.on(
            "request-yjs-state",
            async (documentId: string) => {
                try {
                    const role = await authorizeDocument(
                        socket,
                        documentId
                    );

                    if (!role) return;

                    const ydoc = await getYDocument(documentId);

                    const legacyContent =
                        legacyDocumentContent.get(documentId);

                    const hasLegacyContent =
                        typeof legacyContent === "string" &&
                        legacyContent.length > 0;

                    // If this document needs migration, coordinate clients.
                    if (hasLegacyContent) {
                        const existingClaim =
                            yjsInitializationClaims.get(documentId);

                        // Another socket is already initializing it.
                        if (
                            existingClaim &&
                            existingClaim.socketId !== socket.id
                        ) {
                            socket.emit("yjs-sync", {
                                documentId,
                                status: "initializing",
                            });
                            return;
                        }

                        // Only an editor or owner can initialize.
                        if (!canEdit(role)) {
                            socket.emit("yjs-sync", {
                                documentId,
                                status: "initializing",
                            });
                            return;
                        }

                        // Give this socket a time-limited claim.
                        if (!existingClaim) {
                            const timeout = setTimeout(() => {
                                releaseYjsInitializationClaim(
                                    documentId,
                                    socket.id
                                );
                            }, 30000);

                            yjsInitializationClaims.set(documentId, {
                                socketId: socket.id,
                                timeout,
                            });
                        }

                        socket.emit("yjs-sync", {
                            documentId,
                            status: "ready",
                            state: Y.encodeStateAsUpdate(ydoc),
                            shouldInitialize: true,
                            legacyContent,
                        });

                        return;
                    }

                    // No legacy migration is required.
                    socket.emit("yjs-sync", {
                        documentId,
                        status: "ready",
                        state: Y.encodeStateAsUpdate(ydoc),
                        shouldInitialize: false,
                        legacyContent: null,
                    });

                } catch (error) {
                    console.error(
                        "Error sending Yjs state:",
                        error
                    );

                    socket.emit(
                        "yjs-error",
                        "Unable to synchronize document."
                    );
                }
            }
        );

        socket.on(
            "yjs-initialize",
            async (
                documentId: string,
                updateData: unknown
            ) => {
                let candidate: Y.Doc | null = null;

                try {
                    const role = await authorizeDocument(
                        socket,
                        documentId,
                        true
                    );

                    if (!role) return;

                    // Verify that this socket owns the initialization claim.
                    const claim =
                        yjsInitializationClaims.get(documentId);

                    if (!claim || claim.socketId !== socket.id) {
                        socket.emit(
                            "yjs-error",
                            "You do not own the initialization claim."
                        );
                        return;
                    }

                    const update = toYjsUpdate(updateData);

                    if (
                        !update ||
                        update.byteLength === 0 ||
                        update.byteLength > 10 * 1024 * 1024
                    ) {
                        socket.emit(
                            "yjs-error",
                            "Invalid initialization data."
                        );
                        return;
                    }

                    const ydoc = await getYDocument(documentId);

                    // Build the new state separately before modifying live state.
                    candidate = new Y.Doc();

                    Y.applyUpdate(
                        candidate,
                        Y.encodeStateAsUpdate(ydoc)
                    );

                    Y.applyUpdate(candidate, update);

                    const state = Buffer.from(
                        Y.encodeStateAsUpdate(candidate)
                    );

                    // Persist before publishing the initialized state.
                    await prisma.document.update({
                        where: { id: documentId },
                        data: { yjsState: state },
                    });

                    // Apply the same update to the live server document.
                    Y.applyUpdate(ydoc, update, socket.id);

                    legacyDocumentContent.delete(documentId);

                    releaseYjsInitializationClaim(
                        documentId,
                        socket.id,
                        false
                    );

                    // Inform other collaborators of the new document state.
                    socket.to(documentId).emit(
                        "yjs-update",
                        documentId,
                        update
                    );

                    io.to(documentId).emit(
                        "yjs-initialized",
                        documentId
                    );

                    console.log(
                        `Yjs initialization completed: ${documentId}`
                    );

                } catch (error) {
                    console.error(
                        "Yjs initialization failed:",
                        error
                    );

                    releaseYjsInitializationClaim(
                        documentId,
                        socket.id
                    );

                    socket.emit(
                        "yjs-error",
                        "Unable to initialize collaborative document."
                    );
                } finally {
                    candidate?.destroy();
                }
            }
        );

        // --------------------------------------------------
        // RECEIVE YJS UPDATE
        // OWNER / EDITOR ONLY
        // --------------------------------------------------

        socket.on(
            "yjs-update",
            async (
                documentId: string,
                updateData: unknown
            ) => {
                try {
                    const role = await authorizeDocument(
                        socket,
                        documentId,
                        true
                    );

                    if (!role) return;

                    if (yjsInitializationClaims.has(documentId)) {
                        socket.emit(
                            "yjs-error",
                            "Document initialization is in progress."
                        );
                        return;
                    }

                    const update = toYjsUpdate(updateData);

                    if (
                        !update ||
                        update.byteLength === 0 ||
                        update.byteLength > 5 * 1024 * 1024
                    ) {
                        return;
                    }

                    const ydoc = await getYDocument(documentId);

                    // Apply the incoming CRDT update.
                    Y.applyUpdate(ydoc, update, socket.id);

                    // Broadcast to other collaborators.
                    socket.to(documentId).emit(
                        "yjs-update",
                        documentId,
                        update
                    );
                } catch (error) {
                    console.error(
                        "Error processing Yjs update:",
                        error
                    );

                    socket.emit(
                        "yjs-error",
                        "Unable to apply document update."
                    );
                }
            }
        );
    });

    return io;
};
