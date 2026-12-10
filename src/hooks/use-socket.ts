import { useEffect, useState } from "react";
import { io, Socket } from "socket.io-client";

export const useSocket = (
    documentId: string,
    _userName: string,
    _userId: string
) => {
    const [socket, setSocket] = useState<Socket | null>(null);

    useEffect(() => {
        const SOCKET_URL =
            process.env.NEXT_PUBLIC_SOCKET_URL ||
            "https://document-editor-collaborative-backend.onrender.com";

        const newSocket: Socket = io(SOCKET_URL, {
            autoConnect: false,
            transports: ["websocket", "polling"],
            reconnection: true,
            reconnectionAttempts: Infinity,
            reconnectionDelay: 1000,
            reconnectionDelayMax: 5000,

            // Fetch a fresh authentication token on every connection.
            auth: (callback) => {
                fetch("/api/socket-token", {
                    method: "POST",
                    credentials: "same-origin",
                    cache: "no-store",
                })
                    .then(async (response) => {
                        if (!response.ok) {
                            throw new Error(
                                "Socket authentication failed"
                            );
                        }

                        const { token } = await response.json();

                        if (typeof token !== "string") {
                            throw new Error("Invalid socket token");
                        }

                        callback({ token });
                    })
                    .catch((error) => {
                        console.error(
                            "Socket token error:",
                            error
                        );

                        callback({});
                    });
            },
        });

        newSocket.on("connect", () => {
            console.log(
                "Socket connected:",
                newSocket.id,
                "Document:",
                documentId
            );
        });

        newSocket.on("disconnect", (reason) => {
            console.log("Socket disconnected:", reason);
        });

        newSocket.on("connect_error", (error) => {
            console.error(
                "Socket connection error:",
                error.message
            );
        });

        newSocket.on("access-denied", (message) => {
            console.error(
                "Document access denied:",
                message
            );
        });

        setSocket(newSocket);
        newSocket.connect();

        return () => {
            newSocket.removeAllListeners();
            newSocket.disconnect();
            setSocket(null);
        };
    }, [documentId]);

    return socket;
};
