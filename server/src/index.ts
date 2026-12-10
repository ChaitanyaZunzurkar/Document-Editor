import express from "express";
import { createServer } from "http";
import dotenv from "dotenv";
import cors from "cors";
import { setupSocket } from "./socket";

dotenv.config();

const app = express();

app.use(
    cors({
        origin:
            process.env.FRONTEND_URL ||
            "https://document-editor-nine.vercel.app",
        methods: ["GET", "POST"],
    })
);

// Health check for Docker and monitoring.
app.get("/health", (_req, res) => {
    res.status(200).json({
        status: "ok",
        service: "document-editor-backend",
    });
});

app.get("/", (_req, res) => {
    res.send(
        "Document Editor Socket Server is Live and Routing Traffic!"
    );
});

const httpServer = createServer(app);

const { shutdown: shutdownSocket } = setupSocket(httpServer);

const PORT = Number(process.env.PORT) || 3001;

httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`Server is running on PORT: ${PORT}`);
});

let isShuttingDown = false;

const gracefulShutdown = async (signal: string) => {
    if (isShuttingDown) {
        return;
    }

    isShuttingDown = true;

    console.log(`${signal} received. Starting graceful shutdown...`);

    try {
        await shutdownSocket();

        console.log("Disconnecting Prisma...");
        const { prisma } = await import("../../src/lib/prisma.js");
        await prisma.$disconnect();

        console.log("Graceful shutdown completed.");
        process.exitCode = 0;
    } catch (error) {
        console.error("Error during graceful shutdown:", error);
        process.exitCode = 1;
    }
};

process.on("SIGTERM", () => {
    void gracefulShutdown("SIGTERM");
});

process.on("SIGINT", () => {
    void gracefulShutdown("SIGINT");
});