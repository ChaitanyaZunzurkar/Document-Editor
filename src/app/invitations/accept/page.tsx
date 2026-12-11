import { auth, signIn } from "@/auth";
import { redirect } from "next/navigation";
import AcceptInvitation from "./accept-invitation";

interface PageProps {
  searchParams: Promise<{ token?: string }>;
}

export default async function InvitationPage({ searchParams }: PageProps) {
  const { token } = await searchParams;

  if (!token) {
    return <div className="p-8 text-center">Invalid invitation link.</div>;
  }

  const session = await auth();

  if (!session?.user?.id) {
    const callbackUrl = `/invitations/accept?token=${encodeURIComponent(token)}`;

    async function continueWithGoogle() {
      "use server";
      await signIn("google", { redirectTo: callbackUrl });
    }

    return (
      <div className="flex min-h-screen items-center justify-center">
        <form action={continueWithGoogle}>
          <button
            type="submit"
            className="rounded-lg bg-blue-600 px-6 py-3 text-white"
          >
            Continue with Google to accept invitation
          </button>
        </form>
      </div>
    );
  }

  return <AcceptInvitation token={token} />;
}
