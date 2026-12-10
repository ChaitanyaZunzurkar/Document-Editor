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

interface YjsInitializationClaim {
    socketId: string;
    timeout: ReturnType<typeof setTimeout> | null;
    initializing: boolean;
}

const generateRandomColor = (): string => {
    const hue = Math.floor(Math.random() * 360);
    return `hsl(${hue}, 80%, 45%)`;
};

export const setupSocket = (httpServer: HttpServer) => {
    // Existing in-memory collaboration state.
    const documentVersions = new Map<string, number>();
    const roomUser = new Map<string, PresenceUser[]>();
    const documentSteps = new Map<string, any[]>();
    const documentMargins = new Map<string, DocumentMargins>();

    // One Yjs document per document ID.
    const yDocuments = new Map<string, Y.Doc>();
    const yDocumentLoading = new Map<string, Promise<Y.Doc>>();

    // Debounced persistence.
    const yPersistenceTimers = new Map<
        string,
        ReturnType<typeof setTimeout>
    >();

    // Serializes database writes for each document.
    const yPersistenceQueues = new Map<string, Promise<void>>();

    // Serializes Yjs mutations and initialization for each document.
    const documentOperationQueues = new Map<string, Promise<void>>();

    const legacyDocumentContent = new Map<string, string | null>();

    const yjsInitializationClaims = new Map<
        string,
        YjsInitializationClaim
    >();

    const documentIdleSince = new Map<string, number>();
    const documentCleanupInProgress = new Set<string>();

    const DOCUMENT_IDLE_TIMEOUT = 5 * 60 * 1000;
    const DOCUMENT_CLEANUP_INTERVAL = 60 * 1000;

    // --------------------------------------------------
    // PER-DOCUMENT OPERATION LOCK
    // --------------------------------------------------
    let isShuttingDown = false;

    const runDocumentOperation = async <T>(
        documentId: string,
        operation: () => Promise<T>
    ): Promise<T> => {
        if (isShuttingDown) {
            throw new Error("Server is shutting down.");
        }

        const previous = documentOperationQueues.get(documentId) ?? Promise.resolve();

        let release!: () => void;

        const current = new Promise<void>((resolve) => {
            release = resolve;
        });

        documentOperationQueues.set(documentId, current);

        await previous.catch(() => undefined);

        try {
            return await operation();
        } finally {
            release();

            if (documentOperationQueues.get(documentId) === current) {
                documentOperationQueues.delete(documentId);
            }
        }
    };

    // --------------------------------------------------
    // YJS DOCUMENT LOADING
    // --------------------------------------------------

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

            if (!document.yjsState) {
                legacyDocumentContent.set(
                    documentId,
                    document.content
                        ? Buffer.from(document.content).toString("utf-8")
                        : null
                );
            }

            if (document.yjsState) {
                const persistedState = new Uint8Array(
                    document.yjsState
                );

                if (persistedState.byteLength > 0) {
                    Y.applyUpdate(ydoc, persistedState);
                }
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

    // --------------------------------------------------
    // YJS PERSISTENCE
    // --------------------------------------------------

    // Accepts a snapshot, not a live Y.Doc.
    // This prevents queued writes from encoding a changing document later.
    const persistYjsState = (
        documentId: string,
        state: Uint8Array
    ): Promise<void> => {
        const snapshot = Buffer.from(state);

        const previous =
            yPersistenceQueues.get(documentId) ?? Promise.resolve();

        const current = previous.catch(() => undefined).then(async () => {
            await prisma.document.update({
                where: { id: documentId },
                data: {
                    yjsState: snapshot,
                },
            });

            console.log(`Yjs state persisted: ${documentId}`);
        });

        yPersistenceQueues.set(documentId, current);

        return current.finally(() => {
            if (yPersistenceQueues.get(documentId) === current) {
                yPersistenceQueues.delete(documentId);
            }
        });
    };

    const persistCurrentYjsState = async (
        documentId: string,
        ydoc: Y.Doc
    ): Promise<void> => {
        const snapshot = Y.encodeStateAsUpdate(ydoc);
        await persistYjsState(documentId, snapshot);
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

        const timer = setTimeout(() => {
            yPersistenceTimers.delete(documentId);

            // Capture the current state when the timer fires.
            void persistCurrentYjsState(documentId, ydoc).catch(
                (error) => {
                    console.error(
                        `Yjs persistence failed: ${documentId}`,
                        error
                    );
                }
            );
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

    // --------------------------------------------------
    // SOCKET.IO SERVER
    // --------------------------------------------------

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

    // --------------------------------------------------
    // IDLE DOCUMENT LIFECYCLE MANAGEMENT
    // --------------------------------------------------

    const hasConnectedUsers = (documentId: string): boolean => {
        return (io.sockets.adapter.rooms.get(documentId)?.size ?? 0) > 0;
    };

    const markDocumentIdle = (documentId: string) => {
        if (!hasConnectedUsers(documentId)) {
            documentIdleSince.set(documentId, Date.now());
        }
    };

    const cleanupIdleDocument = async (
        documentId: string,
        idleTimestamp: number
    ): Promise<void> => {
        if (documentCleanupInProgress.has(documentId)) {
            return;
        }

        documentCleanupInProgress.add(documentId);

        try {
            await runDocumentOperation(documentId, async () => {
                // Another user may have joined while cleanup was queued.
                if (
                    hasConnectedUsers(documentId) ||
                    documentIdleSince.get(documentId) !== idleTimestamp
                ) {
                    return;
                }

                // Do not interfere with an active initialization.
                if (yjsInitializationClaims.has(documentId)) {
                    return;
                }

                // Wait for an unfinished document load, if one exists.
                const loading = yDocumentLoading.get(documentId);

                if (loading) {
                    await loading;
                }

                // A user may have joined while the document was loading.
                if (
                    hasConnectedUsers(documentId) ||
                    documentIdleSince.get(documentId) !== idleTimestamp
                ) {
                    return;
                }

                const ydoc = yDocuments.get(documentId);

                // Cancel pending debounced persistence.
                const timer = yPersistenceTimers.get(documentId);

                if (timer) {
                    clearTimeout(timer);
                    yPersistenceTimers.delete(documentId);
                }

                // Persist the latest complete state before eviction.
                if (ydoc) {
                    await persistCurrentYjsState(documentId, ydoc);
                }

                // Wait for any outstanding database write.
                const pendingPersistence =
                    yPersistenceQueues.get(documentId);

                if (pendingPersistence) {
                    await pendingPersistence;
                }

                // Final safety check immediately before destroying state.
                if (
                    hasConnectedUsers(documentId) ||
                    documentIdleSince.get(documentId) !== idleTimestamp ||
                    yjsInitializationClaims.has(documentId)
                ) {
                    return;
                }

                if (ydoc) {
                    yDocuments.delete(documentId);
                    ydoc.destroy();
                }

                // Remove document-specific in-memory state.
                documentVersions.delete(documentId);
                documentSteps.delete(documentId);
                documentMargins.delete(documentId);
                roomUser.delete(documentId);
                legacyDocumentContent.delete(documentId);
                documentIdleSince.delete(documentId);

                console.log(`Evicted inactive document: ${documentId}`);
            });
        } catch (error) {
            console.error(
                `Failed to clean up inactive document ${documentId}:`,
                error
            );
        } finally {
            documentCleanupInProgress.delete(documentId);
        }
    };

    // Periodically identify inactive documents.
    const idleCleanupInterval = setInterval(() => {
        const now = Date.now();

        for (const [documentId, idleTimestamp] of documentIdleSince) {
            if (
                now - idleTimestamp >= DOCUMENT_IDLE_TIMEOUT &&
                !hasConnectedUsers(documentId)
            ) {
                void cleanupIdleDocument(documentId, idleTimestamp);
            }
        }
    }, DOCUMENT_CLEANUP_INTERVAL);

    // Do not keep the Node.js process alive solely for this interval.
    idleCleanupInterval.unref?.();

    // Release the cleanup interval when the HTTP server closes.
    httpServer.once("close", () => {
        clearInterval(idleCleanupInterval);
    });

    // --------------------------------------------------
    // INITIALIZATION CLAIM MANAGEMENT
    // --------------------------------------------------

    const releaseYjsInitializationClaim = (
        documentId: string,
        socketId: string,
        notify = true,
        force = false
    ) => {
        const claim = yjsInitializationClaims.get(documentId);

        if (!claim || claim.socketId !== socketId) {
            return;
        }

        // Do not release an active initialization operation accidentally.
        if (claim.initializing && !force) {
            return;
        }

        if (claim.timeout) {
            clearTimeout(claim.timeout);
        }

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

        io.to(documentId).emit("presence-update", updatedUsers);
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
        markDocumentIdle(documentId);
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
        console.log(`Authenticated connection: ${socket.id}`);

        socket.data.joinedDocuments = new Set<string>();

        // --------------------------------------------------
        // JOIN DOCUMENT
        // --------------------------------------------------

        socket.on(
            "join-document",
            async (
                documentId: string,
                callback?: (
                    result: { ok: boolean; message?: string }
                ) => void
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
                            message: "Invalid document access.",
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
                            message: "You do not have permission.",
                        });

                        return;
                    }

                    const joinedDocuments: Set<string> =
                        socket.data.joinedDocuments;

                    if (joinedDocuments.has(documentId)) {
                        callback?.({ ok: true });
                        return;
                    }

                    documentIdleSince.delete(documentId);

                    // Mark as joining before awaiting socket.join().
                    // This prevents duplicate concurrent join requests.
                    joinedDocuments.add(documentId);

                    try {
                        await socket.join(documentId);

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

                        io.to(documentId).emit(
                            "presence-update",
                            users
                        );

                        console.log(
                            `${userName} joined ${documentId} as ${role}`
                        );

                        socket.emit("document-joined", documentId);
                        callback?.({ ok: true });
                    } catch (error) {
                        joinedDocuments.delete(documentId);
                        throw error;
                    }
                } catch (error) {
                    console.error("Error joining document:", error);

                    socket.emit(
                        "access-denied",
                        "Server error verifying document access."
                    );

                    callback?.({
                        ok: false,
                        message: "Server error verifying document access.",
                    });
                }
            }
        );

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

                    if (!role) return;

                    if (
                        !Array.isArray(data) ||
                        data.length === 0 ||
                        data.length > 100
                    ) {
                        return;
                    }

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

                    if (!role) return;

                    const history =
                        documentSteps.get(documentId) || [];

                    socket.emit("load-document", history);

                    const currentMargins =
                        documentMargins.get(documentId);

                    if (currentMargins) {
                        socket.emit("receive-ruler", currentMargins);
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

                    if (!user) return;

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
                    console.error("Error relaying cursor:", error);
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
                    console.error("Error updating ruler:", error);
                }
            }
        );

        // --------------------------------------------------
        // SAVE LEGACY DOCUMENT SNAPSHOT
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
                        where: { id: documentId },
                        data: {
                            content: Buffer.from(content, "utf-8"),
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
            console.log(`Disconnected: ${socket.id}`);

            const joinedDocuments: Set<string> =
                socket.data.joinedDocuments || new Set();

            for (const documentId of joinedDocuments) {
                removePresence(socket, documentId);

                // An active initialization is allowed to finish.
                // Its handler releases the claim when it completes.
                releaseYjsInitializationClaim(
                    documentId,
                    socket.id
                );
                markDocumentIdle(documentId);
            }

            joinedDocuments.clear();
        });

        // --------------------------------------------------
        // REQUEST INITIAL YJS STATE
        // ALL AUTHORIZED USERS
        // --------------------------------------------------

        socket.on(
            "request-yjs-state",
            async (
                documentId: string,
                stateVectorData?: unknown
            ) => {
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

                    // One-time migration of legacy HTML.
                    if (hasLegacyContent) {
                        const existingClaim =
                            yjsInitializationClaims.get(documentId);

                        if (
                            existingClaim &&
                            (
                                existingClaim.socketId !== socket.id ||
                                existingClaim.initializing
                            )
                        ) {
                            socket.emit("yjs-sync", {
                                documentId,
                                status: "initializing",
                            });

                            return;
                        }

                        if (!canEdit(role)) {
                            socket.emit("yjs-sync", {
                                documentId,
                                status: "initializing",
                            });

                            return;
                        }

                        if (!existingClaim) {
                            const claim: YjsInitializationClaim = {
                                socketId: socket.id,
                                timeout: null,
                                initializing: false,
                            };

                            claim.timeout = setTimeout(() => {
                                releaseYjsInitializationClaim(
                                    documentId,
                                    socket.id
                                );
                            }, 30000);

                            yjsInitializationClaims.set(
                                documentId,
                                claim
                            );
                        }

                        socket.emit("yjs-sync", {
                            documentId,
                            status: "ready",
                            state: Y.encodeStateAsUpdate(ydoc),
                            serverStateVector:
                                Y.encodeStateVector(ydoc),
                            shouldInitialize: true,
                            legacyContent,
                        });

                        return;
                    }

                    // Validate the client's state vector.
                    const clientStateVector =
                        toYjsUpdate(stateVectorData);

                    const validStateVector =
                        clientStateVector &&
                        clientStateVector.byteLength > 0 &&
                        clientStateVector.byteLength <= 1024 * 1024
                            ? clientStateVector
                            : null;

                    const missingUpdate = validStateVector
                        ? Y.encodeStateAsUpdate(
                            ydoc,
                            validStateVector
                        )
                        : Y.encodeStateAsUpdate(ydoc);

                    socket.emit("yjs-sync", {
                        documentId,
                        status: "ready",
                        state: missingUpdate,
                        serverStateVector:
                            Y.encodeStateVector(ydoc),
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

        // --------------------------------------------------
        // INITIALIZE LEGACY DOCUMENT INTO YJS
        // OWNER / EDITOR ONLY
        // --------------------------------------------------

        socket.on(
            "yjs-initialize",
            async (
                documentId: string,
                updateData: unknown
            ) => {
                const update = toYjsUpdate(updateData);

                try {
                    const role = await authorizeDocument(
                        socket,
                        documentId,
                        true
                    );

                    if (!role) return;

                    const claim =
                        yjsInitializationClaims.get(documentId);

                    if (
                        !claim ||
                        claim.socketId !== socket.id ||
                        claim.initializing
                    ) {
                        socket.emit(
                            "yjs-error",
                            "You do not own the initialization claim."
                        );

                        return;
                    }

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

                    // Mark initialization active before entering the queue.
                    // This prevents new updates and claim expiration.
                    claim.initializing = true;

                    if (claim.timeout) {
                        clearTimeout(claim.timeout);
                        claim.timeout = null;
                    }

                    await runDocumentOperation(
                        documentId,
                        async () => {
                            const currentClaim =
                                yjsInitializationClaims.get(documentId);

                            if (
                                !currentClaim ||
                                currentClaim.socketId !== socket.id
                            ) {
                                throw new Error(
                                    "Initialization claim is no longer valid."
                                );
                            }

                            const ydoc =
                                await getYDocument(documentId);

                            // Build the candidate state without modifying
                            // the live document.
                            const candidate = new Y.Doc();

                            try {
                                Y.applyUpdate(
                                    candidate,
                                    Y.encodeStateAsUpdate(ydoc)
                                );

                                Y.applyUpdate(candidate, update);

                                // Persist the complete candidate snapshot.
                                await persistYjsState(
                                    documentId,
                                    Y.encodeStateAsUpdate(candidate)
                                );

                                // Only update the live document after persistence.
                                Y.applyUpdate(
                                    ydoc,
                                    update,
                                    socket.id
                                );

                                legacyDocumentContent.delete(documentId);
                            } finally {
                                candidate.destroy();
                            }
                        }
                    );

                    releaseYjsInitializationClaim(
                        documentId,
                        socket.id,
                        false,
                        true
                    );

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
                        socket.id,
                        true,
                        true
                    );

                    socket.emit(
                        "yjs-error",
                        "Unable to initialize collaborative document."
                    );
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

                    const update = toYjsUpdate(updateData);

                    if (
                        !update ||
                        update.byteLength === 0 ||
                        update.byteLength > 5 * 1024 * 1024
                    ) {
                        return;
                    }

                    // Serialize the mutation and persistence operation.
                    await runDocumentOperation(
                        documentId,
                        async () => {
                            // Recheck the initialization claim inside
                            // the serialized operation.
                            if (
                                yjsInitializationClaims.has(documentId)
                            ) {
                                socket.emit(
                                    "yjs-error",
                                    "Document initialization is in progress."
                                );

                                return;
                            }

                            const ydoc =
                                await getYDocument(documentId);

                            // Apply the CRDT update.
                            Y.applyUpdate(
                                ydoc,
                                update,
                                socket.id
                            );

                            // Broadcast the accepted update so connected
                            // collaborators remain synchronized.
                            socket.to(documentId).emit(
                                "yjs-update",
                                documentId,
                                update
                            );

                            // Persist a snapshot of the updated state.
                            // The update listener also schedules a retry
                            // through the debounced persistence mechanism.
                            await persistCurrentYjsState(
                                documentId,
                                ydoc
                            );
                        }
                    );
                } catch (error) {
                    console.error(
                        "Error processing Yjs update:",
                        error
                    );

                    socket.emit(
                        "yjs-error",
                        "Unable to apply or persist document update."
                    );
                }
            }
        );
    });

    const shutdown = async (): Promise<void> => {
        console.log("Starting Socket.IO graceful shutdown...");

        // Stop periodic idle-document cleanup.
        clearInterval(idleCleanupInterval);

        // Close Socket.IO and disconnect connected clients.
        await new Promise<void>((resolve) => {
            io.close(() => resolve());
        });

        // Cancel pending debounce timers.
        for (const timer of yPersistenceTimers.values()) {
            clearTimeout(timer);
        }

        yPersistenceTimers.clear();

        // Persist the latest state of every loaded Yjs document.
        const persistenceResults = await Promise.allSettled(
            Array.from(yDocuments.entries()).map(
                async ([documentId, ydoc]) => {
                    await persistCurrentYjsState(documentId, ydoc);
                }
            )
        );

        // Wait for any remaining queued persistence operations.
        const pendingQueues = Array.from(yPersistenceQueues.values());

        const queueResults = await Promise.allSettled(pendingQueues);

        const failures = [...persistenceResults, ...queueResults]
            .filter((result) => result.status === "rejected");

        if (failures.length > 0) {
            console.error(
                `${failures.length} Yjs persistence operation(s) failed during shutdown.`
            );

            failures.forEach((failure) => {
                if (failure.status === "rejected") {
                    console.error(failure.reason);
                }
            });
        }

        // Release in-memory Yjs documents.
        for (const ydoc of yDocuments.values()) {
            ydoc.destroy();
        }

        yDocuments.clear();

        console.log("Socket.IO graceful shutdown completed.");
    };

    return { io, shutdown };
};
