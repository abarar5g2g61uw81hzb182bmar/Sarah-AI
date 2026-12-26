import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

export async function GET(request: Request) {
  const { searchParams, origin } = new URL(request.url);
  const code = searchParams.get("code");
  const next = searchParams.get("next") ?? "/chat";

  if (code) {
    const supabase = await createClient();
    const { data, error } = await supabase.auth.exchangeCodeForSession(code);

    if (!error && data.user) {
      // Ensure profile exists
      const { data: profile } = await supabase
        .from("profiles")
        .select("status")
        .eq("id", data.user.id)
        .single();

      if (!profile) {
        await supabase.from("profiles").insert({
          id: data.user.id,
          email: data.user.email,
          full_name: data.user.user_metadata?.full_name || data.user.user_metadata?.name || "",
          avatar_url: data.user.user_metadata?.avatar_url || "",
          status: "under_review",
          role: "user",
        });
        return NextResponse.redirect(`${origin}/under-review`);
      }

      if (profile.status === "under_review") {
        return NextResponse.redirect(`${origin}/under-review`);
      }
      if (profile.status === "rejected") {
        await supabase.auth.signOut();
        return NextResponse.redirect(`${origin}/login?error=rejected`);
      }

      return NextResponse.redirect(`${origin}${next}`);
    }
  }

  return NextResponse.redirect(`${origin}/login?error=auth`);
}
