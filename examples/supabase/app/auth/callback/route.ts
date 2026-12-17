import { createPkceCallbackHandler } from "@denext/supabase/server";

export const GET = createPkceCallbackHandler({
  defaultNext: "/",
  errorPath: "/login?error=auth_callback",
});
