import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";

export async function GET(
    req: Request,
    { params }: { params: Promise<{ documentId: string }> }
) {
    try {
        const session = await auth();
        const { documentId } = await params;

        if (!documentId) {
            return NextResponse.json(
                { message: "Document ID is required" },
                { status: 400 }
            );
        }

        const userId = session?.user?.id;

        // Allow access to public documents, owners, and collaborators.
        const document = await prisma.document.findFirst({
            where: {
                id: documentId,
                OR: [
                    { isPublic: true },
                    ...(userId
                        ? [
                            { ownerId: userId },
                            {
                                collaborators: {
                                    some: { userId },
                                },
                            },
                        ]
                        : []),
                ],
            },
            include: {
                owner: true,
                collaborators: {
                    include: {
                        user: true,
                    },
                },
            },
        });

        if (!document) {
            return NextResponse.json(
                { message: "Document not found or access denied" },
                { status: 404 }
            );
        }

        return NextResponse.json(document);

    } catch (error) {
        console.error("[DOCUMENT_GET]", error);

        return NextResponse.json(
            { message: "Failed to fetch document" },
            { status: 500 }
        );
    }
}
