import 'server-only';
import { prisma } from '@/lib/prisma';
import { auth } from '@/auth';

export const getDocumentByIdServer = async (id: string) => {
    const session = await auth();
    const userId = session?.user?.id;

    const document = await prisma.document.findFirst({
        where: {
            id,
            OR: [
                { isPublic: true },
                ...(userId ? [
                    { ownerId: userId },
                    {
                        collaborators: {
                            some: { userId }
                        }
                    }
                ] : [])
            ]
        },
        include: {
            owner: true,
            collaborators: {
                include: {
                    user: true
                }
            }
        }
    });

    return document;
};
