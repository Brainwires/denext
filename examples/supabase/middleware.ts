import { createSupabaseMiddleware } from "@denext/supabase/server";

const refreshSupabase = createSupabaseMiddleware({
  protectedPaths: ["/dashboard"],
  loginPath: "/login",
});

export async function middleware(request: Request): Promise<Response | undefined> {
  if (!Deno.env.get("SUPABASE_URL") || !Deno.env.get("SUPABASE_PUBLISHABLE_KEY")) {
    return undefined;
  }
  const { redirectResponse } = await refreshSupabase(request);
  return redirectResponse ?? undefined;
}
