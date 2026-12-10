import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { NextResponse } from "next/server";

export async function PATCH(
    req: Request,
    { params }: { params: Promise<{ documentId: string }> }
) {
    try {
        const session = await auth();

        if (!session?.user?.id) {
            return NextResponse.json(
                { message: "Unauthorized" },
                { status: 401 }
            );
        }

        const { documentId } = await params;
        const body = await req.json();
        const title = body?.title;

        if (typeof title !== "string" || title.trim().length === 0) {
            return NextResponse.json(
                { message: "A valid title is required" },
                { status: 400 }
            );
        }

        // Verify ownership. Editors and viewers cannot rename documents.
        const document = await prisma.document.findFirst({
            where: {
                id: documentId,
                ownerId: session.user.id,
            },
        });

        if (!document) {
            return NextResponse.json(
                { message: "Document not found or you do not have permission to rename it" },
                { status: 404 }
            );
        }

        const updatedDocument = await prisma.document.update({
            where: {
                id: documentId,
            },
            data: {
                title: title.trim(),
            },
        });

        return NextResponse.json(updatedDocument);

    } catch (error) {
        console.error("Document title update failed:", error);

        return NextResponse.json(
            { message: "Failed to update document" },
            { status: 500 }
        );
    }
}
