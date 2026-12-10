import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { NextRequest, NextResponse } from "next/server";

export async function GET(req: NextRequest) {
    try {
        const session = await auth();

        if (!session?.user?.id) {
            return NextResponse.json(
                { message: "Unauthorized" },
                { status: 401 }
            );
        }

        const { searchParams } = new URL(req.url);

        const rawSkip = Number(searchParams.get("skip") ?? 0);
        const rawTake = Number(searchParams.get("take") ?? 10);

        if (
            !Number.isInteger(rawSkip) ||
            rawSkip < 0 ||
            !Number.isInteger(rawTake) ||
            rawTake < 1
        ) {
            return NextResponse.json(
                { message: "Invalid pagination parameters" },
                { status: 400 }
            );
        }

        // Prevent unnecessarily large database queries.
        const skip = rawSkip;
        const take = Math.min(rawTake, 50);

        const documents = await prisma.document.findMany({
            where: {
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
            orderBy: {
                updatedAt: "desc",
            },
            include: {
                owner: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                        image: true,
                    },
                },
                collaborators: {
                    include: {
                        user: {
                            select: {
                                id: true,
                                name: true,
                                email: true,
                                image: true,
                            },
                        },
                    },
                },
            },
            take,
            skip,
        });

        return NextResponse.json(documents);

    } catch (error) {
        console.error("[DOCUMENTS_GET_ERROR]", error);

        return NextResponse.json(
            { message: "Failed to fetch documents" },
            { status: 500 }
        );
    }
}
