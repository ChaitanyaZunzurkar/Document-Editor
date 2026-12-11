import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { NextResponse } from "next/server";
import { createHash } from "crypto";

export async function POST(req: Request) {
    try {
        const session = await auth();

        if (!session?.user?.id || !session.user.email) {
            return NextResponse.json(
                { message: "Please sign in before accepting the invitation." },
                { status: 401 }
            );
        }

        const body = await req.json();
        const token = body?.token;

        if (typeof token !== "string" || !token.trim()) {
            return NextResponse.json(
                { message: "A valid invitation token is required." },
                { status: 400 }
            );
        }

        // Hash the raw token before looking it up.
        const hashedToken = createHash("sha256")
            .update(token)
            .digest("hex");

        const userEmail = session.user.email.trim().toLowerCase();
        const now = new Date();

        const result = await prisma.$transaction(async (tx) => {
            const invitation = await tx.documentInvitation.findFirst({
                where: {
                    token: hashedToken,
                    acceptedAt: null,
                    expiresAt: { gt: now },
                },
                select: {
                    id: true,
                    documentId: true,
                    email: true,
                    role: true,
                },
            });

            if (!invitation) {
                throw new Error("INVITATION_INVALID");
            }

            // Only the invited email address can accept.
            if (invitation.email.toLowerCase() !== userEmail) {
                throw new Error("INVITATION_EMAIL_MISMATCH");
            }

            // Atomically consume the invitation to prevent reuse.
            const consumed = await tx.documentInvitation.updateMany({
                where: {
                    id: invitation.id,
                    acceptedAt: null,
                    expiresAt: { gt: now },
                },
                data: {
                    acceptedAt: now,
                },
            });

            if (consumed.count !== 1) {
                throw new Error("INVITATION_ALREADY_USED");
            }

            await tx.collaborator.upsert({
                where: {
                    documentId_userId: {
                        documentId: invitation.documentId,
                        userId: session.user.id,
                    },
                },
                update: {
                    role: invitation.role,
                },
                create: {
                    documentId: invitation.documentId,
                    userId: session.user.id,
                    role: invitation.role,
                },
            });

            return { documentId: invitation.documentId };
        });

        return NextResponse.json({
            message: "Invitation accepted successfully.",
            documentId: result.documentId,
        });

    } catch (error) {
        if (error instanceof Error) {
            if (error.message === "INVITATION_INVALID") {
                return NextResponse.json(
                    { message: "This invitation is invalid, expired, or already accepted." },
                    { status: 404 }
                );
            }

            if (error.message === "INVITATION_EMAIL_MISMATCH") {
                return NextResponse.json(
                    { message: "Sign in using the email address that received the invitation." },
                    { status: 403 }
                );
            }

            if (error.message === "INVITATION_ALREADY_USED") {
                return NextResponse.json(
                    { message: "This invitation has already been accepted." },
                    { status: 409 }
                );
            }
        }

        console.error("Invitation acceptance failed:", error);

        return NextResponse.json(
            { message: "Failed to accept invitation." },
            { status: 500 }
        );
    }
}
