import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { auth } from "@/auth";

// POST: Reply to an existing thread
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
        const { threadId, content } = body;

        if (
            typeof threadId !== "string" ||
            !threadId.trim() ||
            typeof content !== "string" ||
            !content.trim()
        ) {
            return NextResponse.json(
                { message: "Valid thread ID and comment content are required" },
                { status: 400 }
            );
        }

        // Verify that the thread exists and the user can access
        // its document as an owner or collaborator.
        const thread = await prisma.thread.findFirst({
            where: {
                id: threadId,
                document: {
                    OR: [
                        { ownerId: userId },
                        {
                            collaborators: {
                                some: { userId },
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
                { message: "Thread not found or access denied" },
                { status: 404 }
            );
        }

        const comment = await prisma.comment.create({
            data: {
                threadId,
                content: content.trim(),
                userId,
            },
            include: {
                user: {
                    select: {
                        name: true,
                        image: true,
                        email: true,
                    },
                },
            },
        });

        return NextResponse.json(comment, { status: 201 });

    } catch (error) {
        console.error("[COMMENTS_POST]", error);

        return NextResponse.json(
            { message: "Failed to create comment" },
            { status: 500 }
        );
    }
}
