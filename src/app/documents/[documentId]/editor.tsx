
'use client'

import { useEditor, EditorContent } from '@tiptap/react'
import TaskList from '@tiptap/extension-task-list'
import TaskItem from '@tiptap/extension-task-item'
import Heading from '@tiptap/extension-heading'
import Table from '@tiptap/extension-table'
import TableRow from '@tiptap/extension-table-row'
import TableCell from '@tiptap/extension-table-cell'
import TableHeader from '@tiptap/extension-table-header'
import Underline from '@tiptap/extension-underline'
import FontFamily from '@tiptap/extension-font-family'
import TextStyle from '@tiptap/extension-text-style'
import TextAlign from '@tiptap/extension-text-align'
import Link from '@tiptap/extension-link'
import { Color } from '@tiptap/extension-color'
import Highlight from '@tiptap/extension-highlight'
import Image from '@tiptap/extension-image'
import ImageResize from 'tiptap-extension-resize-image'
import StarterKit from '@tiptap/starter-kit'

import { useEditorStore } from '@/store/use-editor-store'
import { LineHeightExtension } from '@/extensions/list-height'
import { Ruler } from './ruler'
import { LiveCursors } from '@/extensions/live-cursors'
import { FontSizeExtension } from '@/extensions/font-size'
import { useSocket } from '@/hooks/use-socket'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { ThreadExtension } from '@/extensions/threads'
import { FloatingThreads } from './floating-threads'
import throttle from 'lodash.throttle'
import {
    LEFT_MARGIN_DEFAULT,
    RIGHT_MARGIN_DEFAULT,
} from '@/constants/margins'

import Collaboration from '@tiptap/extension-collaboration'
import * as Y from 'yjs'

interface EditorProps {
    documentId: string
    userName: string
    userId: string
    initialContent?: string
    isEditable: boolean
    userRole: "OWNER" | "EDITOR" | "VIEWER" | "PUBLIC"
}

interface YjsSyncData {
    documentId: string
    status: "ready" | "initializing"
    state?: Uint8Array
    serverStateVector?: Uint8Array
    shouldInitialize?: boolean
    legacyContent?: string | null
}

export const Editor = ({
    documentId,
    userName,
    userId,
    isEditable,
    userRole,
}: EditorProps) => {
    const { setEditor } = useEditorStore()
    const router = useRouter()

    const doc = useMemo(() => new Y.Doc(), [documentId])

    useEffect(() => {
        return () => {
            doc.destroy()
        }
    }, [doc])

    const socket = useSocket(documentId, userName, userId)

    const [collaborators, setCollaborators] = useState<any[]>([])
    const [isYjsSynced, setIsYjsSynced] = useState(false)

    const isYjsSyncedRef = useRef(false)
    const isInitializingRef = useRef(false)

    const updateSyncStatus = (synced: boolean) => {
        isYjsSyncedRef.current = synced
        setIsYjsSynced(synced)
    }

    const [leftMargin, setLeftMargin] = useState(LEFT_MARGIN_DEFAULT)
    const [rightMargin, setRightMargin] = useState(RIGHT_MARGIN_DEFAULT)
    const isDraggingRulerRef = useRef(false)

    const emitRulerChange = useMemo(
        () =>
            throttle((left: number, right: number) => {
                socket?.emit("ruler-move", documentId, {
                    left,
                    right,
                })
            }, 50),
        [socket, documentId]
    )

    useEffect(() => {
        return () => {
            emitRulerChange.cancel()
        }
    }, [emitRulerChange])

    const handleLeftMarginChange = (newMargin: number) => {
        setLeftMargin(newMargin)
        emitRulerChange(newMargin, rightMargin)
    }

    const handleRightMarginChange = (newMargin: number) => {
        setRightMargin(newMargin)
        emitRulerChange(leftMargin, newMargin)
    }

    const editor = useEditor({
        immediatelyRender: false,
        editable: false,

        onUpdate: ({ editor }) => {
            setEditor(editor)
        },

        onSelectionUpdate: ({ editor }) => {
            setEditor(editor)

            if (!isEditable || !isYjsSyncedRef.current || !socket?.connected) {
                return
            }

            const { from } = editor.state.selection

            socket.emit("cursor-move", documentId, {
                id: socket.id,
                position: from,
            })
        },

        onCreate: ({ editor }) => {
            setEditor(editor)
        },

        onDestroy: () => {
            setEditor(null)
        },

        onTransaction: ({ editor }) => {
            setEditor(editor)
        },

        onFocus: ({ editor }) => {
            setEditor(editor)
        },

        onBlur: ({ editor }) => {
            setEditor(editor)
        },

        onContentError: ({ editor }) => {
            setEditor(editor)
        },

        editorProps: {
            attributes: {
                style: 'padding-left: 56px; padding-right: 56px;',
                class: 'focus:outline-none print:border-0 bg-white border border-[#C7C7C7] flex flex-col min-h-[1054px] w-[816px] pt-10 pr-14 cursor-text',
            },
        },

        extensions: [
            StarterKit.configure({
                history: false,
            }),

            LiveCursors,
            ThreadExtension,
            FontSizeExtension,

            LineHeightExtension.configure({
                types: ["heading", "paragraph"],
                defaultLineHeight: "normal",
            }),

            TextAlign.configure({
                types: ["heading", "paragraph"],
            }),

            TaskList,
            TaskItem.configure({
                nested: true,
            }),

            Heading.configure({
                levels: [1, 2, 3, 4, 5, 6],
            }),

            Table.configure({
                resizable: true,
            }),

            TableRow,
            TableCell,
            TableHeader,
            Underline,
            FontFamily,
            TextStyle,
            Color,

            Highlight.configure({
                multicolor: true,
            }),

            Link.configure({
                openOnClick: true,
                autolink: true,
                defaultProtocol: "https",
            }),

            Image,
            ImageResize.configure({
                inline: true,
            }),

            Collaboration.configure({
                document: doc,
            }),
        ],
    })

    useEffect(() => {
        if (!editor) return

        editor.setEditable(isEditable && isYjsSynced)
    }, [editor, isEditable, isYjsSynced])

    const collaboratorsRef = useRef(collaborators)

    useEffect(() => {
        collaboratorsRef.current = collaborators
    }, [collaborators])

    
    // Collaborative Yjs + Socket.IO synchronization.
    useEffect(() => {
        if (!socket || !editor) return

        let disposed = false

        updateSyncStatus(false)
        isInitializingRef.current = false

        const requestYjsState = () => {
            if (disposed || !socket.connected) return

            const stateVector = Y.encodeStateVector(doc)

            socket.emit(
                "request-yjs-state",
                documentId,
                stateVector
            )
        }

        const joinDocument = () => {
            if (disposed) return

            updateSyncStatus(false)
            isInitializingRef.current = false

            socket.emit(
                "join-document",
                documentId,
                (response: {
                    ok: boolean
                    message?: string
                }) => {
                    if (disposed) return

                    if (!response?.ok) {
                        console.error(
                            "Failed to join document:",
                            response?.message
                        )

                        updateSyncStatus(false)
                        return
                    }

                    console.log(
                        "Successfully joined document:",
                        documentId
                    )

                    requestYjsState()
                }
            )
        }

        // Handle socket disconnection.
        const disconnectHandler = (reason: string) => {
            console.warn(
                "Socket disconnected. Editor is now read-only:",
                reason
            )

            updateSyncStatus(false)
            isInitializingRef.current = false
        }

        // Send local Yjs updates only after synchronization.
        const updateHandler = (
            update: Uint8Array,
            origin: unknown
        ) => {
            if (disposed) return

            if (origin === "server" || origin === "remote") {
                return
            }

            if (!isYjsSyncedRef.current) return
            if (!socket.connected) return

            socket.emit("yjs-update", documentId, update)
        }

        // Initial synchronization response from the backend.
        const syncHandler = (data: YjsSyncData) => {
            if (disposed || data.documentId !== documentId) {
                return
            }

            if (data.status === "initializing") {
                updateSyncStatus(false)
                isInitializingRef.current = true

                console.log(
                    "Another collaborator is initializing this document."
                )

                return
            }

            try {
                if (data.state) {
                    Y.applyUpdate(
                        doc,
                        new Uint8Array(data.state),
                        "server"
                    )
                }

                if (data.shouldInitialize) {
                    updateSyncStatus(false)
                    isInitializingRef.current = true

                    editor.commands.setContent(
                        data.legacyContent || "<p></p>"
                    )

                    const initialUpdate = Y.encodeStateAsUpdate(doc)

                    socket.emit(
                        "yjs-initialize",
                        documentId,
                        initialUpdate
                    )

                    console.log(
                        "Submitted legacy document initialization."
                    )

                    return
                }

                // Calculate updates that exist locally but are missing
                // from the server's state vector.
                if (data.serverStateVector) {
                    const missingLocalUpdate = Y.encodeStateAsUpdate(
                        doc,
                        new Uint8Array(data.serverStateVector)
                    )

                    // Send the missing local updates to the backend.
                    // The existing yjs-update handler processes them.
                    socket.emit(
                        "yjs-update",
                        documentId,
                        missingLocalUpdate
                    )
                }

                isInitializingRef.current = false
                updateSyncStatus(true)

                console.log("Yjs document synchronized.")
            } catch (error) {
                console.error(
                    "Yjs synchronization failed:",
                    error
                )

                updateSyncStatus(false)
            }
        }

        // Apply updates from other collaborators.
        const remoteUpdateHandler = (
            incomingDocumentId: string,
            update: Uint8Array
        ) => {
            if (
                disposed ||
                incomingDocumentId !== documentId
            ) {
                return
            }

            try {
                Y.applyUpdate(
                    doc,
                    new Uint8Array(update),
                    "remote"
                )
            } catch (error) {
                console.error(
                    "Failed to apply remote Yjs update:",
                    error
                )
            }
        }

        // Re-fetch state after successful initialization.
        const initializedHandler = (payload?: any) => {
            const incomingDocumentId =
                typeof payload === "string"
                    ? payload
                    : payload?.documentId

            if (
                incomingDocumentId &&
                incomingDocumentId !== documentId
            ) {
                return
            }

            if (disposed) return

            isInitializingRef.current = false
            updateSyncStatus(false)

            requestYjsState()
        }

        // Retry after an initialization claim is released.
        const initializationReleasedHandler = () => {
            if (disposed) return

            isInitializingRef.current = false
            updateSyncStatus(false)

            requestYjsState()
        }

        const accessDeniedHandler = (message: string) => {
            console.error("Access denied:", message)
            updateSyncStatus(false)
            router.push("/")
        }

        const yjsErrorHandler = (message: string) => {
            console.error("Yjs error:", message)
            updateSyncStatus(false)
        }

        const rulerHandler = (margins: {
            left: number
            right: number
        }) => {
            setLeftMargin(margins.left)
            setRightMargin(margins.right)
        }

        const presenceHandler = (users: any[]) => {
            const others = users.filter(
                (user) => user.id !== socket.id
            )

            setCollaborators(others)
        }

        // Register listeners before joining.
        doc.on("update", updateHandler)

        socket.on("connect", joinDocument)
        socket.on("disconnect", disconnectHandler)

        socket.on("yjs-sync", syncHandler)
        socket.on("yjs-update", remoteUpdateHandler)
        socket.on("yjs-initialized", initializedHandler)

        socket.on(
            "yjs-initialization-released",
            initializationReleasedHandler
        )

        socket.on("access-denied", accessDeniedHandler)
        socket.on("yjs-error", yjsErrorHandler)

        socket.on("receive-ruler", rulerHandler)
        socket.on("presence-update", presenceHandler)

        // Handle a socket that connected before this effect ran.
        if (socket.connected) {
            joinDocument()
        }

        return () => {
            disposed = true

            doc.off("update", updateHandler)

            socket.off("connect", joinDocument)
            socket.off("disconnect", disconnectHandler)

            socket.off("yjs-sync", syncHandler)
            socket.off("yjs-update", remoteUpdateHandler)
            socket.off("yjs-initialized", initializedHandler)

            socket.off(
                "yjs-initialization-released",
                initializationReleasedHandler
            )

            socket.off("access-denied", accessDeniedHandler)
            socket.off("yjs-error", yjsErrorHandler)

            socket.off("receive-ruler", rulerHandler)
            socket.off("presence-update", presenceHandler)

            updateSyncStatus(false)
        }
    }, [socket, editor, documentId, doc, router])


    const activeCursorsRef = useRef<Record<string, any>>({})

    useEffect(() => {
        if (!socket || !editor) return

        const cursorHandler = (cursorData: any) => {
            const user = collaboratorsRef.current.find(
                (u) => u.id === cursorData.id
            )

            if (!user) return

            activeCursorsRef.current[cursorData.id] = {
                position: cursorData.position,
                color: user.color,
                name: user.name,
                lastSeen: Date.now(),
            }

            const allActiveCursors = Object.values(
                activeCursorsRef.current
            )

            editor.view.dispatch(
                editor.state.tr.setMeta(
                    "updateCursors",
                    allActiveCursors
                )
            )
        }

        socket.on("receive-cursor", cursorHandler)

        const cleanupInterval = setInterval(() => {
            const now = Date.now()
            let cursorsChanged = false

            for (const id in activeCursorsRef.current) {
                if (
                    now - activeCursorsRef.current[id].lastSeen >
                    2500
                ) {
                    delete activeCursorsRef.current[id]
                    cursorsChanged = true
                }
            }

            if (cursorsChanged && editor.view) {
                const remainingCursors = Object.values(
                    activeCursorsRef.current
                )

                editor.view.dispatch(
                    editor.state.tr.setMeta(
                        "updateCursors",
                        remainingCursors
                    )
                )
            }
        }, 1000)

        return () => {
            socket.off("receive-cursor", cursorHandler)
            clearInterval(cleanupInterval)
        }
    }, [socket, editor])

    return (
        <div className="relative w-full h-full bg-[#F9FBFD] overflow-hidden print:overflow-visible">
            <div className="w-full h-full overflow-y-auto">
                <div className="w-[816px] mx-auto py-4 print:p-0 print:bg-white">
                    <div className="flex justify-end gap-2 pb-2 w-full">
                        {collaborators.map((user) => (
                            <div
                                key={user.id}
                                className="flex items-center justify-center w-8 h-8 rounded-full text-white font-bold text-sm"
                                style={{
                                    backgroundColor: user.color,
                                }}
                                title={user.name}
                            >
                                {user.name.charAt(0).toUpperCase()}
                            </div>
                        ))}
                    </div>

                    <div
                        onMouseDown={() => {
                            if (isEditable) {
                                isDraggingRulerRef.current = true
                            }
                        }}
                        onMouseUp={() => {
                            isDraggingRulerRef.current = false
                        }}
                        onMouseLeave={() => {
                            isDraggingRulerRef.current = false
                        }}
                    >
                        <Ruler
                            leftMargin={leftMargin}
                            rightMargin={rightMargin}
                            setLeftMargin={
                                isEditable
                                    ? handleLeftMarginChange
                                    : () => {}
                            }
                            setRightMargin={
                                isEditable
                                    ? handleRightMarginChange
                                    : () => {}
                            }
                        />
                    </div>

                    <EditorContent editor={editor} />
                </div>
            </div>

            <div className="absolute top-4 bottom-4 left-[calc(50%+408px+24px)] w-[280px] print:hidden">
                <FloatingThreads
                    editor={editor}
                    documentId={documentId}
                />
            </div>
        </div>
    )
}
