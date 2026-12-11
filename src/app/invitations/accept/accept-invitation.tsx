"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export default function AcceptInvitation({ token }: { token: string }) {
    const router = useRouter();
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState("");

    const acceptInvitation = async () => {
        setLoading(true);
        setError("");

        try {
            const response = await fetch("/api/invitations/accept", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                },
                credentials: "same-origin",
                body: JSON.stringify({ token }),
            });

            const data = await response.json();

            if (!response.ok) {
                setError(data.message || "Unable to accept invitation.");
                return;
            }

            router.replace(`/documents/${data.documentId}`);
        } catch {
            setError("Something went wrong. Please try again.");
        } finally {
            setLoading(false);
        }
    };

    return (
        <main className="min-h-screen flex items-center justify-center bg-[#FAFBFD] p-6">
            <div className="w-full max-w-md rounded-xl border bg-white p-8 shadow-sm text-center">
                <h1 className="text-2xl font-bold text-gray-900">
                    Document Invitation
                </h1>

                <p className="mt-3 text-gray-600">
                    You've been invited to collaborate on a document.
                    Accept the invitation to access it.
                </p>

                {error && (
                    <p className="mt-4 text-sm text-red-600">
                        {error}
                    </p>
                )}

                <button
                    onClick={acceptInvitation}
                    disabled={loading}
                    className="mt-6 w-full rounded-lg bg-blue-600 px-4 py-3 font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                >
                    {loading ? "Accepting..." : "Accept Invitation"}
                </button>
            </div>
        </main>
    );
}
