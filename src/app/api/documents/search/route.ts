
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { NextResponse } from "next/server";

export async function GET(req: Request) {
    try {
        const session = await auth();

        if (!session?.user?.id) {
            return NextResponse.json(
                { message: "Unauthorized" },
                { status: 401 }
            );
        }

        const { searchParams } = new URL(req.url);
        const title = (searchParams.get("title") || "").trim();

        if (!title) {
            return NextResponse.json([]);
        }

        const documents = await prisma.document.findMany({
            where: {
                AND: [
                    {
                        OR: [
                            { ownerId: session.user.id },
                            {
                                collaborators: {
                                    some: {
                                        userId: session.user.id,
                                    },
                                },
                            },
                        ],
                    },
                    {
                        title: {
                            contains: title,
                            mode: "insensitive",
                        },
                    },
                ],
            },
            take: 5,
            orderBy: {
                updatedAt: "desc",
            },
            select: {
                id: true,
                title: true,
                owner: {
                    select: {
                        name: true,
                    },
                },
            },
        });

        return NextResponse.json(documents);

    } catch (error) {
        console.error("Failed to search documents:", error);

        return NextResponse.json(
            { message: "Failed to search documents" },
            { status: 500 }
        );
    }
}
