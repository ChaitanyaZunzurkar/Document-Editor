import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { auth } from "@/auth";

// GET: Fetch active threads for a document.
export async function GET(req: Request) {
    try {
        const session = await auth();
        const userId = session?.user?.id;

        const { searchParams } = new URL(req.url);
        const documentId = searchParams.get("documentId");

        if (!documentId) {
            return NextResponse.json(
                { message: "Missing documentId" },
                { status: 400 }
            );
        }

        const threads = await prisma.thread.findMany({
            where: {
                documentId,
                resolved: false,
                document: {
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
            },
            include: {
                comments: {
                    include: {
                        user: {
                            select: {
                                name: true,
                                image: true,
                                email: true,
                            },
                        },
                    },
                    orderBy: {
                        createdAt: "asc",
                    },
                },
            },
            orderBy: {
                createdAt: "desc",
            },
        });

        return NextResponse.json(threads);

    } catch (error) {
        console.error("[THREADS_GET]", error);

        return NextResponse.json(
            { message: "Failed to fetch threads" },
            { status: 500 }
        );
    }
}

// POST: Create a new thread with its first comment.
export async function POST(req: Request) {
    try {
        const session = await auth();
        const userId = session?.user?.id;

        if (!userId) {
            return NextResponse.json(
                { message: "Unauthorized" },
                { status: 401 }
            );
        }

        const body = await req.json();
        const { documentId, quote, initialComment } = body;

        if (
            typeof documentId !== "string" ||
            !documentId.trim() ||
            typeof initialComment !== "string" ||
            !initialComment.trim()
        ) {
            return NextResponse.json(
                { message: "Valid document ID and initial comment are required" },
                { status: 400 }
            );
        }

        if (quote !== undefined && quote !== null && typeof quote !== "string") {
            return NextResponse.json(
                { message: "Invalid quote" },
                { status: 400 }
            );
        }

        // Public access permits reading, not creating threads.
        const document = await prisma.document.findFirst({
            where: {
                id: documentId,
                OR: [
                    { ownerId: userId },
                    {
                        collaborators: {
                            some: { userId },
                        },
                    },
                ],
            },
            select: {
                id: true,
            },
        });

        if (!document) {
            return NextResponse.json(
                { message: "Document not found or access denied" },
                { status: 404 }
            );
        }

        const thread = await prisma.thread.create({
            data: {
                documentId,
                quote: quote ?? null,
                comments: {
                    create: {
                        content: initialComment.trim(),
                        userId,
                    },
                },
            },
            include: {
                comments: {
                    include: {
                        user: {
                            select: {
                                name: true,
                                image: true,
                                email: true,
                            },
                        },
                    },
                },
            },
        });

        return NextResponse.json(thread, { status: 201 });

    } catch (error) {
        console.error("[THREADS_POST]", error);

        return NextResponse.json(
            { message: "Failed to create thread" },
            { status: 500 }
        );
    }
}

// PATCH: Resolve or reopen a thread.
// Only the owner and EDITOR collaborators can do this.
export async function PATCH(req: Request) {
    try {
        const session = await auth();
        const userId = session?.user?.id;

        if (!userId) {
            return NextResponse.json(
                { message: "Unauthorized" },
                { status: 401 }
            );
        }

        const body = await req.json();
        const { threadId, resolved } = body;

        if (
            typeof threadId !== "string" ||
            !threadId.trim() ||
            typeof resolved !== "boolean"
        ) {
            return NextResponse.json(
                { message: "Valid threadId and resolved boolean are required" },
                { status: 400 }
            );
        }

        // Verify the requester is the owner or an EDITOR.
        const thread = await prisma.thread.findFirst({
            where: {
                id: threadId,
                document: {
                    OR: [
                        { ownerId: userId },
                        {
                            collaborators: {
                                some: {
                                    userId,
                                    role: "EDITOR",
                                },
                            },
                        },
                    ],
                },
            },
            select: {
                id: true,
            },
        });

        if (!thread) {
            return NextResponse.json(
                { message: "Thread not found or you do not have permission to resolve it" },
                { status: 404 }
            );
        }

        const updatedThread = await prisma.thread.update({
            where: {
                id: threadId,
            },
            data: {
                resolved,
            },
        });

        return NextResponse.json(updatedThread);

    } catch (error) {
        console.error("[THREADS_PATCH]", error);

        return NextResponse.json(
            { message: "Failed to update thread" },
            { status: 500 }
        );
    }
}
