"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";

export default function UnderReviewPage() {
  const [email, setEmail] = useState("");
  const router = useRouter();
  const supabase = createClient();

  useEffect(() => {
    async function check() {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) {
        router.push("/login");
        return;
      }
      setEmail(user.email || "");

      const { data: profile } = await supabase
        .from("profiles")
        .select("status")
        .eq("id", user.id)
        .single();

      if (profile?.status === "approved") {
        router.push("/chat");
      }
    }
    check();
  }, [router, supabase]);

  async function handleLogout() {
    await supabase.auth.signOut();
    router.push("/login");
  }

  return (
    <main className="min-h-screen flex items-center justify-center p-6">
      <div className="glass-strong rounded-3xl p-10 max-w-md w-full text-center space-y-6">
        <div className="w-16 h-16 rounded-full bg-amber-100 flex items-center justify-center mx-auto">
          <svg className="w-8 h-8 text-amber-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
        </div>

        <h1 className="text-2xl font-semibold text-gray-900">Under Review</h1>

        <p className="text-gray-600 leading-relaxed">
          Your account <span className="font-medium text-gray-900">{email}</span> is currently under review.
          <br /><br />
          An admin will approve your access soon. You will be able to use Sarah AI once approved.
        </p>

        <button
          onClick={handleLogout}
          className="w-full py-3 rounded-2xl glass text-gray-700 font-medium hover:bg-white/70 transition"
        >
          Logout
        </button>
      </div>
    </main>
  );
}
