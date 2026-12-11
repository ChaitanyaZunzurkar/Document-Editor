import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { NextResponse } from "next/server";
import {
    sendInviteEmails,
    sendRegistrationInviteEmail,
} from "@/lib/services/email";
import { createHash, randomBytes } from "crypto";

export async function POST(req: Request) {
    try {
        const session = await auth();

        if (!session?.user?.id) {
            return NextResponse.json(
                { message: "Unauthorized" },
                { status: 401 }
            );
        }

        const body = await req.json();
        const { documentId, emails, role } = body;

        if (typeof documentId !== "string" || !documentId.trim()) {
            return NextResponse.json(
                { message: "Valid document ID is required" },
                { status: 400 }
            );
        }

        if (role !== "EDITOR" && role !== "VIEWER") {
            return NextResponse.json(
                { message: "Invalid collaborator role" },
                { status: 400 }
            );
        }

        if (
            !Array.isArray(emails) ||
            emails.length === 0 ||
            emails.length > 20 ||
            !emails.every(
                (email) =>
                    typeof email === "string" &&
                    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())
            )
        ) {
            return NextResponse.json(
                { message: "Provide between 1 and 20 valid email addresses." },
                { status: 400 }
            );
        }

        const normalizedEmails = [
            ...new Set(
                emails.map((email: string) => email.trim().toLowerCase())
            ),
        ];

        const document = await prisma.document.findUnique({
            where: { id: documentId },
            select: {
                id: true,
                title: true,
                ownerId: true,
            },
        });

        if (!document) {
            return NextResponse.json(
                { message: "Document not found" },
                { status: 404 }
            );
        }

        if (document.ownerId !== session.user.id) {
            return NextResponse.json(
                { message: "Only the document owner can add collaborators." },
                { status: 403 }
            );
        }

        const inviterEmail = session.user.email?.trim().toLowerCase() ?? "";

        // Do not allow the owner to invite themselves.
        const inviteEmails = normalizedEmails.filter(
            (email) => email !== inviterEmail
        );

        if (inviteEmails.length === 0) {
            return NextResponse.json(
                { message: "You cannot invite yourself." },
                { status: 400 }
            );
        }

        // Separate registered users from users who need to register.
        const users = await prisma.user.findMany({
            where: {
                email: { in: inviteEmails },
                id: { not: session.user.id },
            },
            select: {
                id: true,
                email: true,
            },
        });

        const registeredEmails = users
            .map((user) => user.email.toLowerCase());

        const unregisteredEmails = inviteEmails.filter(
            (email) => !registeredEmails.includes(email)
        );

        // Add or update registered collaborators.
        if (users.length > 0) {
            await prisma.document.update({
                where: {
                    id: documentId,
                    ownerId: session.user.id,
                },
                data: {
                    collaborators: {
                        upsert: users.map((user) => ({
                            where: {
                                documentId_userId: {
                                    documentId,
                                    userId: user.id,
                                },
                            },
                            update: { role },
                            create: {
                                userId: user.id,
                                role,
                            },
                        })),
                    },
                },
            });

            // Remove any stale pending invitation for these registered users.
            await prisma.documentInvitation.deleteMany({
                where: {
                    documentId,
                    email: { in: registeredEmails },
                    acceptedAt: null,
                },
            });
        }

        // Create or refresh pending invitations for unregistered users.
        const pendingInvitations = await Promise.all(
            unregisteredEmails.map(async (email) => {
                const rawToken = randomBytes(32).toString("hex");

                const hashedToken = createHash("sha256")
                    .update(rawToken)
                    .digest("hex");

                await prisma.documentInvitation.upsert({
                    where: {
                        documentId_email: {
                            documentId,
                            email,
                        },
                    },
                    update: {
                        role,
                        token: hashedToken,
                        expiresAt: new Date(
                            Date.now() + 7 * 24 * 60 * 60 * 1000
                        ),
                        acceptedAt: null,
                    },
                    create: {
                        documentId,
                        email,
                        role,
                        token: hashedToken,
                        expiresAt: new Date(
                            Date.now() + 7 * 24 * 60 * 60 * 1000
                        ),
                    },
                });

                return { email, rawToken };
            })
        );

        const inviterName = session.user.name || "A collaborator";
        const documentTitle = document.title || "Shared Document";
        const appUrl =
            process.env.NEXT_PUBLIC_APP_URL ||
            "https://document-editor-nine.vercel.app";

        // Send notifications to registered users.
        let registeredEmailSent = true;

        if (users.length > 0) {
            const emailResult = await sendInviteEmails(
                documentId,
                users.map((user) => user.email),
                role,
                inviterName,
                session.user.email || "",
                documentTitle
            );

            registeredEmailSent = emailResult.success;
        }

        // Send registration invitations to unregistered users.
        const registrationEmailResults = await Promise.all(
            pendingInvitations.map(async ({ email, rawToken }) => {
                const invitationLink =
                    `${appUrl}/invitations/accept?token=${encodeURIComponent(rawToken)}`;

                const result = await sendRegistrationInviteEmail(
                    email,
                    invitationLink,
                    role,
                    inviterName,
                    session.user.email || "",
                    documentTitle
                );

                return {
                    email,
                    sent: result.success,
                };
            })
        );

        return NextResponse.json({
            message: "Collaborator invitations processed.",
            registeredUsersAdded: users.length,
            pendingInvitationsCreated: pendingInvitations.length,
            emailsSent: registeredEmailSent &&
                registrationEmailResults.every((result) => result.sent),
            registrationEmailResults,
        });

    } catch (error) {
        console.error("Failed to process collaborator invitations:", error);

        return NextResponse.json(
            { message: "Failed to process collaborator invitations." },
            { status: 500 }
        );
    }
}
