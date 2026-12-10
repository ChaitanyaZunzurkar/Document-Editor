import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { NextResponse } from "next/server";

export async function DELETE(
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

        // Verify that the requester owns this document.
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
                { message: "Only the document owner can delete this document" },
                { status: 403 }
            );
        }

        await prisma.document.delete({
            where: { id: documentId },
        });

        return new NextResponse(null, { status: 204 });

    } catch (error) {
        console.error("Delete failed:", error);

        return NextResponse.json(
            { message: "Failed to delete document" },
            { status: 500 }
        );
    }
}
