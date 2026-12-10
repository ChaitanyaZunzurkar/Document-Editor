
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { NextResponse } from "next/server";

export async function DELETE(req: Request) {
    try {
        const session = await auth();

        if (!session?.user?.id) {
            return NextResponse.json(
                { message: "Unauthorized" },
                { status: 401 }
            );
        }

        const body = await req.json();
        const { documentId, userIdToRemove } = body;

        if (
            typeof documentId !== "string" ||
            !documentId.trim() ||
            typeof userIdToRemove !== "string" ||
            !userIdToRemove.trim()
        ) {
            return NextResponse.json(
                { message: "Valid document ID and user ID are required" },
                { status: 400 }
            );
        }

        // Verify document existence.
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

        // Only the owner can remove collaborators.
        if (document.ownerId !== session.user.id) {
            return NextResponse.json(
                { message: "Only the document owner can remove collaborators" },
                { status: 403 }
            );
        }

        // The owner cannot be removed as a collaborator.
        if (userIdToRemove === document.ownerId) {
            return NextResponse.json(
                { message: "Cannot remove the document owner" },
                { status: 400 }
            );
        }

        // Check that the target is actually a collaborator.
        const collaborator = await prisma.collaborator.findUnique({
            where: {
                documentId_userId: {
                    documentId,
                    userId: userIdToRemove,
                },
            },
        });

        if (!collaborator) {
            return NextResponse.json(
                { message: "Collaborator not found" },
                { status: 404 }
            );
        }

        await prisma.collaborator.delete({
            where: {
                documentId_userId: {
                    documentId,
                    userId: userIdToRemove,
                },
            },
        });

        const updatedDocument = await prisma.document.findUnique({
            where: { id: documentId },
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

        return NextResponse.json(updatedDocument);

    } catch (error) {
        console.error("Failed to remove collaborator:", error);

        return NextResponse.json(
            { message: "Failed to remove collaborator" },
            { status: 500 }
        );
    }
}
