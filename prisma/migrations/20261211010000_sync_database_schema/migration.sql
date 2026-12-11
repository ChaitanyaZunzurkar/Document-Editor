-- Correct the Auth.js Account column name
ALTER TABLE "Account"
RENAME COLUMN "expires_type" TO "expires_at";

-- Add missing User field
ALTER TABLE "User"
ADD COLUMN "emailVerified" TIMESTAMP(3);

-- Add missing Document field
ALTER TABLE "Document"
ADD COLUMN "isPublic" BOOLEAN NOT NULL DEFAULT false;

-- Add collaboration threads
CREATE TABLE "Thread" (
    "id" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "resolved" BOOLEAN NOT NULL DEFAULT false,
    "quote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Thread_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Thread_documentId_fkey"
        FOREIGN KEY ("documentId")
        REFERENCES "Document"("id")
        ON DELETE CASCADE
        ON UPDATE CASCADE
);

-- Add collaboration comments
CREATE TABLE "Comment" (
    "id" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Comment_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Comment_threadId_fkey"
        FOREIGN KEY ("threadId")
        REFERENCES "Thread"("id")
        ON DELETE CASCADE
        ON UPDATE CASCADE,
    CONSTRAINT "Comment_userId_fkey"
        FOREIGN KEY ("userId")
        REFERENCES "User"("id")
        ON DELETE CASCADE
        ON UPDATE CASCADE
);