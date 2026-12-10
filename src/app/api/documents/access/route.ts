import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { auth } from "@/auth";

export async function PATCH(req: Request) {
    try {
        const session = await auth();

        if (!session?.user?.id) {
            return NextResponse.json(
                { message: "Unauthorized" },
                { status: 401 }
            );
        }

        const body = await req.json();
        const { documentId, isPublic } = body;

        if (typeof documentId !== "string" || !documentId.trim()) {
            return NextResponse.json(
                { message: "Valid document ID is required" },
                { status: 400 }
            );
        }

        if (typeof isPublic !== "boolean") {
            return NextResponse.json(
                { message: "isPublic must be a boolean" },
                { status: 400 }
            );
        }

        // Only the document owner can change its visibility.
        const existingDoc = await prisma.document.findUnique({
            where: { id: documentId },
            select: { ownerId: true },
        });

        if (!existingDoc) {
            return NextResponse.json(
                { message: "Document not found" },
                { status: 404 }
            );
        }

        if (existingDoc.ownerId !== session.user.id) {
            return NextResponse.json(
                { message: "Only the owner can change access settings" },
                { status: 403 }
            );
        }

        const updatedDocument = await prisma.document.update({
            where: { id: documentId },
            data: { isPublic },
        });

        return NextResponse.json(updatedDocument);

    } catch (error) {
        console.error("[DOCUMENT_ACCESS_PATCH]", error);

        return NextResponse.json(
            { message: "Failed to update document access settings" },
            { status: 500 }
        );
    }
}
