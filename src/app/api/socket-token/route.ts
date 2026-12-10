import { auth } from "@/auth";
import { encode } from "next-auth/jwt";
import { NextResponse } from "next/server";

export const runtime = "nodejs";

export async function POST() {
    try {
        // Verify the user's Auth.js session.
        const session = await auth();

        if (!session?.user?.id) {
            return NextResponse.json(
                { error: "Unauthorized" },
                { status: 401 }
            );
        }

        const secret = process.env.SOCKET_TOKEN_SECRET;

        if (!secret) {
            console.error("SOCKET_TOKEN_SECRET is not configured.");

            return NextResponse.json(
                { error: "Server configuration error" },
                { status: 500 }
            );
        }

        // Issue a short-lived encrypted token for Socket.IO.
        const token = await encode({
            token: {
                sub: session.user.id,
                name: session.user.name ?? null,
                email: session.user.email ?? null,
                purpose: "socket",
                iss: "document-editor-web",
                aud: "document-editor-socket",
            },
            secret,
            salt: "document-editor-socket",
            maxAge: 60,
        });

        return NextResponse.json(
            { token, expiresIn: 60 },
            {
                headers: {
                    "Cache-Control": "no-store, no-cache, must-revalidate",
                },
            }
        );
    } catch (error) {
        console.error("Socket token generation failed:", error);

        return NextResponse.json(
            { error: "Failed to authenticate socket connection" },
            { status: 500 }
        );
    }
}
