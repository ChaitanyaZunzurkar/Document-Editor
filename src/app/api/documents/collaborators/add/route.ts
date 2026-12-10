import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { NextResponse } from "next/server";
import { sendInviteEmails } from "@/lib/services/email";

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

        // Validate document ID.
        if (typeof documentId !== "string" || !documentId.trim()) {
            return NextResponse.json(
                { message: "Valid document ID is required" },
                { status: 400 }
            );
        }

        // Only EDITOR and VIEWER roles are permitted.
        if (role !== "EDITOR" && role !== "VIEWER") {
            return NextResponse.json(
                { message: "Invalid collaborator role" },
                { status: 400 }
            );
        }

        // Validate and normalize email addresses.
        if (
            !Array.isArray(emails) ||
            emails.length === 0 ||
            !emails.every(
                (email) => typeof email === "string" && email.trim().length > 0
            )
        ) {
            return NextResponse.json(
                { message: "Valid email addresses are required" },
                { status: 400 }
            );
        }

        const normalizedEmails = [
            ...new Set(emails.map((email: string) => email.trim().toLowerCase()))
        ];

        // Verify document existence and ownership.
        const document = await prisma.document.findUnique({
            where: { id: documentId },
            select: { ownerId: true },
        });

        if (!document) {
            return NextResponse.json(
                { message: "Document not found" },
                { status: 404 }
            );
        }

        if (document.ownerId !== session.user.id) {
            return NextResponse.json(
                { message: "Only the document owner can add collaborators" },
                { status: 403 }
            );
        }

        // Find registered users.
        const users = await prisma.user.findMany({
            where: {
                email: { in: normalizedEmails },
                // Prevent the owner from adding themselves.
                id: { not: session.user.id },
            },
            select: {
                id: true,
                email: true,
            },
        });

        if (users.length === 0) {
            return NextResponse.json(
                { message: "No eligible registered users found" },
                { status: 404 }
            );
        }

        // Create or update collaborator roles.
        const updatedDocument = await prisma.document.update({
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
            include: {
                collaborators: {
                    include: {
                        user: {
                            select: {
                                name: true,
                                email: true,
                                image: true,
                            },
                        },
                    },
                },
            },
        });

        // Derive inviter details from the authenticated session.
        const inviterName = session.user.name || "A collaborator";
        const inviterEmail = session.user.email || "";
        const documentTitle = updatedDocument.title || "Shared Document";

        const validEmailsToNotify = users
            .map((user) => user.email)
            .filter((email): email is string => Boolean(email));

        // Email failure should not undo successful database changes.
        try {
            await sendInviteEmails(
                documentId,
                validEmailsToNotify,
                role,
                inviterName,
                inviterEmail,
                documentTitle
            );
        } catch (emailError) {
            console.error("Failed to send invitation emails:", emailError);
        }

        return NextResponse.json(updatedDocument);

    } catch (error) {
        console.error("Failed to update collaborators:", error);

        return NextResponse.json(
            { message: "Failed to update collaborators" },
            { status: 500 }
        );
    }
}
