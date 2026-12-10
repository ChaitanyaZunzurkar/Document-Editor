
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { NextResponse } from "next/server";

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
        const { title, content } = body;

        if (
            title !== undefined &&
            typeof title !== "string"
        ) {
            return NextResponse.json(
                { message: "Title must be a string" },
                { status: 400 }
            );
        }

        if (
            content !== undefined &&
            typeof content !== "string"
        ) {
            return NextResponse.json(
                { message: "Content must be a string" },
                { status: 400 }
            );
        }

        const documentTitle = title?.trim() || "Untitled Document";
        const initialData = Buffer.from(content || "", "utf-8");

        const document = await prisma.document.create({
            data: {
                title: documentTitle,
                ownerId: session.user.id,
                content: initialData,
                isPublic: false,
            },
        });

        return NextResponse.json(document, { status: 201 });

    } catch (error) {
        console.error("Failed to create document:", error);

        return NextResponse.json(
            { message: "Failed to create document" },
            { status: 500 }
        );
    }
}
